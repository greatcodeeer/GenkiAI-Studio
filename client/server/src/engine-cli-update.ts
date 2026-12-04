/**
 * 母舰的引擎 CLI 自更新（2026-09-21 Ethan：「母舰也要自动更新 codex 和 claude，Space 正常执行、母舰反而没有」）。
 *
 * 租户机那一份住在 root 助手 `client/scripts/host/root/genkiai-engine-cli-update`：classic 机由 genkiai-apply-release ④ 调（并入 Studio 自更新），
 * 拆分形态的工作机由接入端在每次推送装好之后调（`client/agent/src/update.ts` `updateEngineClis`）。母舰不走 release 自更新，
 * 对应的时机是 owner 触发的 Restart services（`MainProjectRestarter` full 形态）：新 Studio 进程一起来就拿新 CLI 跑版本体检 /
 * 工具面对账。两边同一套语义 —— 每步限时、**不致命**（失败只降成 warn，绝不拖垮重启）、**不致命 ≠ 不可见**（前后版本 +
 * 每步真实结果进日志，状态行与 root 助手同形）。不同的一处：租户机装上游的 latest，母舰只装钉死的确切版本（下一段）。
 *
 * R8-SC-2（第 8 轮安全检测，2026-10-08）· **只装钉死的确切版本：没有 `curl | sh`、没有 `@latest`**。从前每次 Restart services 以 Studio 身份跑
 * `claude update` 与 `curl -fsSL https://chatgpt.com/codex/install.sh | sh` —— 上游一投毒，母舰（发版源头 + relay 管理面）就跟着执行。现在 claude 与 codex：
 *   ① `npm view <包> time versions dist-tags --json` 取发布时间表；② `pickCooldownVersion` 选「发布满 72 小时、不高于 latest 标签的最新正式版」
 *   （冷静期，与 client/pnpm-workspace.yaml 的 minimumReleaseAge 同一思路：恶意版本通常几小时内被报告、撤包）；③ 只有比**引擎实际解析到的那个
 *   二进制**的 `--version` 新才装，装确切版本号；④ 装完核验引擎解析到的就是这个版本（不是 ⇒ warn，终局行带取证，见 updateEngineClis）。
 *
 * 安装形态（母舰 2026-10-08 实测）：
 *   · claude 是**原生安装**（`~/.local/bin/claude` → `~/.local/share/claude/versions/<ver>`）⇒ `claude install <ver>`（原生安装器按版本装、翻软链，
 *     与从前 `claude update` 同一条下载 / 校验通道，只是版本由这里定）。
 *   · codex 从前是官方脚本装的 standalone（`~/.local/bin/codex` → `~/.codex/packages/standalone/current`）—— 这种形态只有 `curl | sh` 一条升级路
 *     （`codex update` 内部跑的也是那条脚本，且只认 latest）⇒ 改装 npm 上同一份发布：`npm install -g --ignore-scripts @openai/codex@<ver>`
 *     （主包与各平台子包都没有 install 脚本，`npm view … scripts` 实测为空 ⇒ --ignore-scripts 不缺东西）。落点是 npm 全局 bin（`npm prefix -g` + /bin，
 *     母舰 /opt/homebrew/bin）。引擎按 Studio 进程的 PATH 解析裸名，而那个 PATH 是起 pm2 app 的 shell 烤进去的（ecosystem 不设 PATH），顺序不归这里管：
 *     PATH 上排在 npm bin 前面的另一份（如 standalone 的 ~/.local/bin/codex）会压住新装的这份 ⇒ ④ 报 warn，终局行带 verdict:"shadowed" 与两条路径。
 *   · agy（Antigravity CLI，provider `gemini` 的引擎）不在 npm 上：发布清单 `<AGY_MANIFEST_BASE>/<平台>.json` = `{version, url, sha512}`，url 是只含一个文件
 *     `antigravity` 的 tar.gz。这里自己装（`updateAgy`）：tarball 下载到目标目录里的临时目录、核 sha512（不符 ⇒ 拒装，旧的留着）、解出 `antigravity`、
 *     0755、原子 rename 成 `<bin 目录>/agy`。bin 目录 = claude 原生安装的那一个（`~/.local/bin`）。从不跑 `agy install`（它改 shell rc 文件）。
 *     没有 agy ⇒ 装清单上那一版；有 ⇒ 清单版本与 `agy --version` 不同、且 tarball 的 HTTP Last-Modified 满冷静期才换（读不出发布时间 ⇒ 不换）。
 *   · npm 全局还装着退役的 Gemini CLI 包（`RETIRED_NPM_PACKAGE`）⇒ 卸掉，记一行；卸不掉也只记一行，不影响状态。
 * 三种安装都不改正在跑的那个文件（claude / codex 并排落新版本 + 换软链，agy 是 rename 换目录项）⇒ 正在跑的席位继续用旧二进制，下一次 spawn 才换（`tool-contract.ts` 的 cliBinIdentity 已覆盖翻版）。
 */
// 4-4：这个模块只管母舰，在 Studio 本机跑（exec-seam 守卫白名单）。协议里只有 `agent.update`（接入端包），没有搬引擎 CLI 的帧：拆分形态的工作机
// 不经 Studio，接入端装好推来的包之后在本机调 root 助手 genkiai-engine-cli-update；自节点（Docker）里引擎 CLI 跟镜像走，不在这里更新
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants as fsConstants, createWriteStream, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { confirmKillIntent, noteKillIntent } from "./kill-intent.js";
import { createLogger } from "./log.js";

const log = createLogger("engine-cli-update");

/** 与 root 助手的 CLI_STEP_TIMEOUT 同值：三个 CLI 最坏 3 × (30s 元数据 + 240s 安装)，封在一次 Restart services 之内。 */
const STEP_TIMEOUT_MS = 240_000;
const VERSION_TIMEOUT_MS = 10_000;
/** `npm view` 取发布时间表（codex 的表约 0.5 MB）。 */
const META_TIMEOUT_MS = 30_000;
const TAIL_CAP = 600;
/**
 * 冷静期：只装发布满 72 小时的版本。依赖那边（pnpm-workspace.yaml minimumReleaseAge）是 14 天；引擎 CLI 跟着模型目录走（sol 档换代要新 codex），
 * 取 72 小时 —— 足够让被投毒的版本被报告、撤包或被 latest 标签撤回，又不让母舰落后上游太久。
 */
export const CLI_MIN_RELEASE_AGE_MS = 72 * 3_600_000;
export const CLAUDE_NPM_PACKAGE = "@anthropic-ai/claude-code";
export const CODEX_NPM_PACKAGE = "@openai/codex";
/** 退役的 Gemini CLI 的 npm 包：全局还装着就卸掉（`removeRetiredNpmPackage`）。 */
export const RETIRED_NPM_PACKAGE = "@google/gemini-cli";
/** Antigravity CLI 的发布清单根（`<根>/<平台>.json`）。 */
export const AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

/** 母舰自更新管的引擎 CLI，按这个顺序逐个跑（每个 CLI 的失败只影响它自己）。 */
export type EngineCli = "claude" | "codex" | "agy";
export const ENGINE_CLIS: readonly EngineCli[] = ["claude", "codex", "agy"];
/** 引擎 spawn 的二进制（裸名按 PATH 解析）。冒烟换成假路径。 */
export type EngineCliBins = Record<EngineCli, string>;
const DEFAULT_BINS: EngineCliBins = { claude: "claude", codex: "codex", agy: "agy" };
type NpmCli = Exclude<EngineCli, "agy">;
const NPM_PACKAGE: Record<NpmCli, string> = { claude: CLAUDE_NPM_PACKAGE, codex: CODEX_NPM_PACKAGE };
/**
 * Codex CLI 的底线：低于 0.159.1 时 Codex sol 档每轮 400，报错文本还像账号问题（`gpt-6.1-sol` 那一代实测）。
 * 现行两档 `gpt-6.2-sol` / `gpt-6.2-astra` 在 0.169.0 上实跑通过。0.159.1 到 0.168.x 没有测过，所以底线没有抬。
 * 只报不拦：自更新后仍低于它 ⇒ 状态行降 warn 并点名底线。Codex 档换代时跟着 `shared/src/model-catalog.json` 一起核对。
 */
export const CODEX_MIN_VERSION = "0.159.1";

function semverBelow(raw: string, floor: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!m) return false;
  const a = m.slice(1, 4).map(Number);
  const b = floor.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

const STABLE_RE = /^\d+\.\d+\.\d+$/;
/** 从 `--version` 输出 / 版本号里取 x.y.z（`2.1.292 (Claude Code)`、`codex-cli 0.161.0` 都认）。 */
function triple(raw: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  return m ? m.slice(1, 4).map(Number) : null;
}
function cmpTriple(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** `npm view <包> time versions dist-tags --json` 的形状（只有一个版本时 npm 把 versions 打成字符串）。 */
export interface NpmReleaseMeta {
  time?: Record<string, string>;
  versions?: string[] | string;
  "dist-tags"?: Record<string, string>;
}

export interface CooldownPick {
  /** 要装的确切版本；null = 这次不装 */
  version: string | null;
  /** newer = 装；up_to_date = 已不旧于可装的最新版；none_eligible / installed_unknown = 不装且报 warn（看不清就不动） */
  reason: "newer" | "up_to_date" | "none_eligible" | "installed_unknown";
  why: string;
}

/**
 * 冷静期选版（纯函数，冒烟拿假时间表直测）。候选 = 确实还在发布列表里（time 表会留着已撤包版本的时间）、正式版（预发布 / 平台子版本
 * `0.161.0-darwin-arm64` / 带 build 元数据的一律不要）、发布满 `minAgeMs`、不高于 latest 标签（next 通道、被 latest 撤回的版本不要）；取其中最新。
 * 只有它比 `installedRaw` 新才返回版本；装着的版本读不出 ⇒ 不装（不盲装：可能把更新的现役版本降级）。
 */
export function pickCooldownVersion(meta: NpmReleaseMeta, installedRaw: string, nowMs: number, minAgeMs = CLI_MIN_RELEASE_AGE_MS): CooldownPick {
  const time = meta.time ?? {};
  const published = Array.isArray(meta.versions) ? meta.versions : typeof meta.versions === "string" ? [meta.versions] : [];
  const latestRaw = meta["dist-tags"]?.["latest"] ?? "";
  const latest = STABLE_RE.test(latestRaw) ? triple(latestRaw) : null;
  const hours = Math.round(minAgeMs / 3_600_000);
  let best: { v: string; t: number[]; at: number } | null = null;
  for (const v of published) {
    if (typeof v !== "string" || !STABLE_RE.test(v)) continue;
    const at = Date.parse(time[v] ?? "");
    if (!Number.isFinite(at) || nowMs - at < minAgeMs) continue;
    const t = triple(v)!;
    if (latest && cmpTriple(t, latest) > 0) continue;
    if (!best || cmpTriple(t, best.t) > 0) best = { v, t, at };
  }
  if (!best) return { version: null, reason: "none_eligible", why: `no stable release published ≥${hours}h ago${latest ? ` at or below latest ${latestRaw}` : ""}` };
  const installed = triple(installedRaw);
  if (!installed) return { version: null, reason: "installed_unknown", why: `installed version unreadable ('${installedRaw}') — not installing blind (eligible: ${best.v})` };
  if (cmpTriple(installed, best.t) >= 0) return { version: null, reason: "up_to_date", why: `installed ${installed.join(".")} ≥ newest release ≥${hours}h old (${best.v})` };
  return { version: best.v, reason: "newer", why: `${best.v} published ${new Date(best.at).toISOString()} (≥${hours}h ago) > installed ${installed.join(".")}` };
}

/**
 * 装确切版本的命令（冒烟钉死形状：没有 shell、没有 `curl | sh`、没有 `@latest` / 范围 / tag）。`version` 只会是 pickCooldownVersion 选出的 x.y.z。
 * claude：原生安装器按版本装（母舰是原生安装）；codex：npm 全局装确切版本，--ignore-scripts（包没有 install 脚本，见文件头）。
 * agy 不走命令，见 `updateAgy`。
 */
export function installCommand(cli: NpmCli, version: string, bins: Pick<EngineCliBins, "claude">): [string, string[]] {
  if (!STABLE_RE.test(version)) throw new Error(`refusing to install non-exact version '${version}'`);
  return cli === "claude" ? [bins.claude, ["install", version]] : ["npm", ["install", "-g", "--ignore-scripts", `${NPM_PACKAGE[cli]}@${version}`]];
}

export interface EngineCliUpdateResult {
  status: "ok" | "warn";
  /**
   * `engine CLIs status=ok|warn claude 'a' -> 'b', codex 'c' -> 'd', agy 'e' -> 'f'` —— 与 root 助手的状态行同形。agy 的 'f' 是跑完之后盘上那份的版本。
   * 读它的地方（接入端 update.ts、host-update-wiring.ts）只认 `engine CLIs status=ok|warn` 这个前缀，旧助手两个 CLI 的行、带 gemini 段的三个 CLI 的行照样认得。
   */
  line: string;
  /** T311 ① · 任一 CLI 的版本变了（读不出前后版本的崩溃路径不带）；重启的 kill intent 行经 `prep.cliChanged` 带出 */
  changed?: boolean;
}

export type EngineCliUpdater = () => Promise<EngineCliUpdateResult>;

export interface CliStepResult {
  ok: boolean;
  stdout: string;
  tail: string;
}

export type CliStepRunner = (command: string, args: string[], timeoutMs: number) => Promise<CliStepResult>;

/** ④ 取证里的一份二进制：路径、realpath（断链 / 读不到 = null）、`--version` 第一行（跑不起来 = ""）。 */
export interface CliBinFact {
  path: string;
  realpath: string | null;
  version: string;
}

/**
 * `engine CLI self-update degraded` 上每个 CLI 的事实（ok 行不带，字段不变）。按 CLI 的诊断不再各打一条 WARN，都折在这里：同一事件只有终局行一条 WARN。
 * 装过（installed / install_failed）的才带 target / verdict / resolved / installedTo / pathHits。
 */
export interface CliFacts {
  outcome: "up_to_date" | "not_updated" | "metadata_unavailable" | "installed" | "install_failed";
  /** 这个 CLI 从取发布表到装完核验的耗时（不含降级后补的取证） */
  stepMs: number;
  reason?: CooldownPick["reason"];
  why?: string;
  tail?: string;
  target?: string;
  /**
   * shadowed = 装好的那份（版本 = target）在 PATH 上、但排在 resolved 后面；missing = PATH 上找不到；
   * broken = resolved 跑不起来或版本不对、而装好的那份不在它后面（含装到了 PATH 之外）；ok = resolved 就是 target。
   */
  verdict?: "ok" | "shadowed" | "missing" | "broken";
  /** 引擎按 PATH 解析裸名命中的那份（= pathHits[0]） */
  resolved?: CliBinFact | null;
  /** 这次安装落到的 bin（codex = `npm prefix -g`/bin/codex，claude = 原生安装器的 ~/.local/bin/claude，agy = 发布通道的 bin 目录/agy）；算不出 = null */
  installedTo?: { path: string; version: string } | null;
  /** PATH 上全部同名可执行文件，按 PATH 顺序 */
  pathHits?: CliBinFact[];
}

/** ④ 的取证 seam。生产按 Studio 进程自己的 PATH 解析（与引擎 spawn 裸名同序）；冒烟拿假 PATH / 假安装落点换掉。 */
export interface CliProbe {
  /** PATH 上全部同名可执行文件，按 PATH 顺序、去重；`bin` 带 `/` ⇒ 只看它自己 */
  pathHits(bin: string): string[];
  realpath(path: string): string | null;
  installTarget(cli: EngineCli): Promise<string | null>;
}

/** 普通文件且可执行。断链 / 目录 / 没有 x 位都不算 —— execvp 也会跳过它们找下一段。 */
function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function cliProbe(run: CliStepRunner, pathEnv: () => string = () => process.env["PATH"] ?? ""): CliProbe {
  return {
    pathHits(bin) {
      if (bin.includes("/")) return isExecutable(bin) ? [bin] : [];
      const out: string[] = [];
      for (const dir of pathEnv().split(delimiter)) {
        const p = join(dir || ".", bin);
        if (!out.includes(p) && isExecutable(p)) out.push(p);
      }
      return out;
    },
    realpath(path) {
      try {
        return realpathSync(path);
      } catch {
        return null;
      }
    },
    async installTarget(cli) {
      if (cli === "claude" || cli === "agy") return join(nativeBinDir(), cli);
      const r = await run("npm", ["prefix", "-g"], VERSION_TIMEOUT_MS).catch(() => null);
      const prefix = r?.ok ? (r.stdout.trim().split("\n")[0] ?? "") : "";
      return prefix.startsWith("/") ? join(prefix, "bin", cli) : null;
    },
  };
}

/**
 * 更新命令的环境：剥掉席位级的配置目录（账号家）。安装器不该读写某个席位的配置（从前 codex 安装脚本还把 `CODEX_HOME` 当**包目录**的根 ——
 * 带着某个席位的 CODEX_HOME 跑会把新版本装进那个席位的配置目录）。
 * pm2 起的 Studio 本来就没有这两个变量，这里只是钉死。
 */
function updateEnv(): NodeJS.ProcessEnv {
  // AGY_CLI_DISABLE_AUTO_UPDATE：读 `agy --version` 不许顺手起 agy 的后台自更新（只认小写 true）
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: "/tmp", AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["CODEX_HOME"];
  return env;
}

/** 生产 runner（export 只为冒烟能拿真进程量超时路径）。 */
export const runStep: CliStepRunner = (command, args, timeoutMs) =>
  new Promise((resolveP) => {
    let child;
    try {
      // detached = 自己一个进程组：超时要连安装器起的子进程（npm 的下载 / 解包）一起收（GNU timeout 在租户机上做的是同一件事）
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: updateEnv(), detached: true });
    } catch (err) {
      return resolveP({ ok: false, stdout: "", tail: err instanceof Error ? err.message : String(err) });
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const pid = child.pid;
      if (!pid) return;
      const h = noteKillIntent({ source: "host_update", reason: `engine CLI update step timed out after ${timeoutMs}ms`, pids: [pid], pgids: [pid] }, "SIGKILL");
      try {
        process.kill(-pid, "SIGKILL");
        confirmKillIntent(h, true);
      } catch {
        confirmKillIntent(h, false);
      }
    }, timeoutMs);
    timer.unref();
    const tailOf = (): string => `${stdout}\n${stderr}`.trim().slice(-TAIL_CAP);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveP({ ok: false, stdout, tail: `${tailOf()}\n${err.message}`.trim() });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveP({ ok: code === 0 && !timedOut, stdout, tail: timedOut ? `timed out after ${timeoutMs}ms\n${tailOf()}`.trim() : tailOf() });
    });
  });

/** claude 原生安装的 bin 目录，agy 也装在这里。 */
function nativeBinDir(): string {
  return join(homedir(), ".local", "bin");
}

/** 发布清单里的一版 agy（`<AGY_MANIFEST_BASE>/<平台>.json` 的 body）。 */
export interface AgyRelease {
  version: string;
  url: string;
  sha512: string;
}

/** 一次打开的 tarball 下载：响应头已到，body 还没读。 */
export interface AgyDownload {
  /** HTTP Last-Modified（epoch ms）；没有 / 读不出 = null */
  lastModified: number | null;
  /** body 写进 `file`（新建，0600），返回 body 的 sha512（hex） */
  save(file: string): Promise<string>;
  /** 不要这个 body 了 */
  discard(): void;
}

/**
 * agy 的发布通道。生产 = `agyChannel()`（真清单、`~/.local/bin`）；冒烟用 `agyChannel({ manifestBase, binDir })` 指向本机 HTTP 假清单与临时目录，
 * 或整份换成桩（不碰网络、不碰盘）。
 */
export interface AgyChannel {
  /** agy 装到这里；临时目录也建在这里（同一文件系统 ⇒ rename 是原子的） */
  binDir: string;
  /** 本机平台的那一版；取不到、形状不对、平台不支持 ⇒ 抛 */
  manifest(): Promise<AgyRelease>;
  /** GET tarball；HTTP 非 2xx ⇒ 抛 */
  open(url: string): Promise<AgyDownload>;
}

/** 清单的平台名（`darwin_arm64`、`linux_amd64`、`linux_arm64_musl` …）；不支持的平台 = null。Linux 上的 Node 没有 glibc ⇒ musl 版。 */
export function agyPlatform(platform: string = process.platform, arch: string = process.arch, glibc?: boolean): string | null {
  const a = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (!a) return null;
  if (platform === "darwin") return `darwin_${a}`;
  if (platform !== "linux") return null;
  const libc = glibc ?? !!(process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime;
  return libc ? `linux_${a}` : `linux_${a}_musl`;
}

const SHA512_RE = /^[0-9a-f]{128}$/i;

export function agyChannel(opts: { manifestBase?: string; binDir?: string; platform?: string | null } = {}): AgyChannel {
  const base = (opts.manifestBase ?? AGY_MANIFEST_BASE).replace(/\/+$/, "");
  const platform = opts.platform === undefined ? agyPlatform() : opts.platform;
  return {
    binDir: opts.binDir ?? nativeBinDir(),
    async manifest() {
      if (!platform) throw new Error(`no Antigravity CLI build for ${process.platform}/${process.arch}`);
      const res = await fetch(`${base}/${platform}.json`, { signal: AbortSignal.timeout(META_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`manifest ${platform}.json: HTTP ${res.status}`);
      const m = (await res.json()) as Partial<AgyRelease> | null;
      let url: URL | null = null;
      try {
        url = typeof m?.url === "string" ? new URL(m.url) : null;
      } catch {
        url = null;
      }
      // tarball 只认 https；与清单同源的 http 也认（冒烟的本机清单）。完整性靠清单里的 sha512
      const urlOk = !!url && (url.protocol === "https:" || url.origin === new URL(base).origin);
      if (!m || typeof m.version !== "string" || !STABLE_RE.test(m.version) || !urlOk || typeof m.sha512 !== "string" || !SHA512_RE.test(m.sha512)) {
        throw new Error(`manifest ${platform}.json has an unexpected shape: ${JSON.stringify(m).slice(0, 300)}`);
      }
      return { version: m.version, url: m.url!, sha512: m.sha512.toLowerCase() };
    },
    async open(url) {
      const res = await fetch(url, { signal: AbortSignal.timeout(STEP_TIMEOUT_MS) });
      if (!res.ok || !res.body) {
        void res.body?.cancel().catch(() => {});
        throw new Error(`download ${url}: HTTP ${res.status}`);
      }
      const at = Date.parse(res.headers.get("last-modified") ?? "");
      const body = res.body;
      return {
        lastModified: Number.isFinite(at) ? at : null,
        async save(file) {
          const hash = createHash("sha512");
          const tap = new Transform({
            transform(chunk: Buffer, _enc, done) {
              hash.update(chunk);
              done(null, chunk);
            },
          });
          await pipeline(Readable.fromWeb(body as WebReadableStream<Uint8Array>), tap, createWriteStream(file, { flags: "wx", mode: 0o600 }));
          return hash.digest("hex");
        },
        discard() {
          void body.cancel().catch(() => {});
        },
      };
    },
  };
}

/** tarball 里唯一的那个文件。 */
const AGY_TAR_ENTRY = "antigravity";

/**
 * 把一次已打开的下载装成 `<binDir>/agy`：tarball 落进 binDir 里的临时目录、核 sha512、只解出 `antigravity`、0755、先跑它的 `--version`
 * （跑得起来、报的正是清单版本），再 rename 盖过 agy。
 * 任何一步不对 ⇒ 不碰装着的 agy，`ok: false` 带原因。临时目录无论成败都删掉。
 */
export async function installAgy(channel: AgyChannel, release: AgyRelease, download: AgyDownload): Promise<CliStepResult> {
  const fail = (why: string): CliStepResult => ({ ok: false, stdout: "", tail: `${why}; the installed agy is unchanged`.slice(-TAIL_CAP) });
  let tmp: string | null = null;
  let saved = false;
  try {
    mkdirSync(channel.binDir, { recursive: true });
    tmp = mkdtempSync(join(channel.binDir, ".agy-install-"));
    const tarball = join(tmp, "agy.tar.gz");
    saved = true;
    const sha = await download.save(tarball);
    if (sha !== release.sha512.toLowerCase()) return fail(`sha512 mismatch for ${release.url}: manifest ${release.sha512}, download ${sha}`);
    // 解包前先看清单：只认恰好一个条目 `antigravity`（或 `./antigravity`）
    const list = await runStep("tar", ["-tzf", tarball], STEP_TIMEOUT_MS);
    const entries = list.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    const entry = entries.length === 1 && (entries[0] === AGY_TAR_ENTRY || entries[0] === `./${AGY_TAR_ENTRY}`) ? entries[0] : null;
    if (!list.ok || !entry) return fail(`tarball does not hold the single file ${AGY_TAR_ENTRY} (${list.ok ? JSON.stringify(entries.slice(0, 5)) : list.tail})`);
    const x = await runStep("tar", ["-xzf", tarball, "-C", tmp, entry], STEP_TIMEOUT_MS);
    if (!x.ok) return fail(`tar -x failed: ${x.tail}`);
    const file = join(tmp, AGY_TAR_ENTRY);
    if (!lstatSync(file).isFile()) return fail(`${AGY_TAR_ENTRY} in the tarball is not a regular file`);
    chmodSync(file, 0o755);
    // 换上之前先跑新的那份（runStep 的环境带 AGY_CLI_DISABLE_AUTO_UPDATE=true）：跑不起来、或报的不是清单版本 ⇒ 不换，装着的那份留着
    const staged = await runStep(file, ["--version"], VERSION_TIMEOUT_MS);
    const stagedVersion = staged.stdout.trim().split("\n")[0] ?? "";
    if (!staged.ok) return fail(`the new agy ${release.version} does not run on this machine (${staged.tail.slice(-200)})`);
    if (triple(stagedVersion)?.join(".") !== release.version) return fail(`the new agy reports '${stagedVersion}', the manifest says ${release.version}`);
    const dest = join(channel.binDir, "agy");
    renameSync(file, dest);
    return { ok: true, stdout: "", tail: `installed ${release.version} as ${dest}` };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    if (!saved) download.discard();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * npm 全局还装着 `RETIRED_NPM_PACKAGE` ⇒ `npm rm -g`，记一行（卸掉 = info，卸不掉 = warn）。不影响状态行：Antigravity CLI 不依赖它。
 * 查不清（npm 不在、输出读不出）⇒ 当作没装，什么都不记。
 */
async function removeRetiredNpmPackage(run: CliStepRunner): Promise<void> {
  const ls = await run("npm", ["ls", "-g", "--depth=0", "--json", RETIRED_NPM_PACKAGE], VERSION_TIMEOUT_MS).catch(() => null);
  let installed = false;
  try {
    installed = !!(JSON.parse(ls?.stdout || "{}") as { dependencies?: Record<string, unknown> }).dependencies?.[RETIRED_NPM_PACKAGE];
  } catch {
    installed = false;
  }
  if (!installed) return;
  const rm = await run("npm", ["rm", "-g", RETIRED_NPM_PACKAGE], STEP_TIMEOUT_MS).catch((err: unknown) => ({ ok: false, stdout: "", tail: String(err) }));
  if (rm.ok) log.info(`removed the global npm package ${RETIRED_NPM_PACKAGE} (the Antigravity CLI replaces it)`);
  else log.warn(`could not remove the global npm package ${RETIRED_NPM_PACKAGE} (the engine CLI update goes on)`, { tail: rm.tail });
}

/**
 * 跑一次。**永不抛**：任何一步失败都折成 `status: "warn"`。每个 CLI 各自收尾：一个 CLI 的步骤抛错只记成它自己的事实，后面的 CLI 照跑。
 * `bins` 缺省 = 引擎 spawn 的那三个二进制（裸名，按 PATH 解析 —— 与接入端解析的是同一份）——
 * 前后版本量的必须是席位真正会起的那个，装到了别处（PATH 上另有一份压在前面）就会如实显示成「版本没变」并报 warn。
 * 每段一条终局行：ok ⇒ `engine CLI self-update ok {line, changed}`（字段不变）；降级 ⇒ `engine CLI self-update degraded {line, clis}` 一条 WARN，
 * 按 CLI 的诊断（元数据取不到、选不出版本、安装失败、装了但引擎量到的不是它）都是 `clis.<cli>` 里的事实（CliFacts），不再各打一条。
 * 装过的 CLI 在降级时才补取证（resolved / installedTo / pathHits / verdict）：ok 路径不多跑任何命令。
 * claude / codex 之后是 agy（`updateAgy` 一段，走发布通道 `agy`），最后卸掉还装着的 `RETIRED_NPM_PACKAGE`。
 * `now` 只为冒烟能拿假时钟测冷静期；`probe` 只为冒烟能换假 PATH / 假安装落点；`agy` 只为冒烟能换本机假清单 / 临时 bin 目录 / 桩。
 */
export async function updateEngineClis(
  run: CliStepRunner = runStep,
  bins: EngineCliBins = DEFAULT_BINS,
  now: () => number = Date.now,
  probe: CliProbe = cliProbe(run),
  agy: AgyChannel = agyChannel(),
): Promise<EngineCliUpdateResult> {
  const version = async (bin: string): Promise<string> => {
    const r = await run(bin, ["--version"], VERSION_TIMEOUT_MS).catch(() => null);
    return r?.ok ? (r.stdout.trim().split("\n")[0] ?? "") : "";
  };
  const exact = (raw: string): string | null => triple(raw)?.join(".") ?? null;
  /** ④ 的取证：PATH 上的每一份、引擎命中的那份、这次装到的那份，以及据此判的 verdict。 */
  const evidence = async (cli: EngineCli, target: string): Promise<Pick<CliFacts, "verdict" | "resolved" | "installedTo" | "pathHits">> => {
    const pathHits: CliBinFact[] = [];
    for (const path of probe.pathHits(bins[cli])) pathHits.push({ path, realpath: probe.realpath(path), version: await version(path) });
    const resolved = pathHits[0] ?? null;
    const to = cli === "agy" ? join(agy.binDir, "agy") : await probe.installTarget(cli).catch(() => null);
    const installedTo = to ? { path: to, version: await version(to) } : null;
    const installedReal = installedTo ? (probe.realpath(installedTo.path) ?? installedTo.path) : null;
    const behindResolved = pathHits.slice(1).some((h) => (h.realpath ?? h.path) === installedReal);
    const verdict: CliFacts["verdict"] = !resolved
      ? "missing"
      : exact(resolved.version) === target
        ? "ok"
        : installedTo && exact(installedTo.version) === target && behindResolved
          ? "shadowed"
          : "broken";
    return { verdict, resolved, installedTo, pathHits };
  };
  let status: "ok" | "warn" = "ok";
  // 一段一个 span（client/ARCHITECTURE.md「级别由 log.ts 的 span 角色给」）：过程行 stage（debug），终局行 end() 恰一次
  const span = log.span("engine CLI self-update");
  try {
    const before: Record<EngineCli, string> = { claude: await version(bins.claude), codex: await version(bins.codex), agy: await version(bins.agy) };
    const after = { ...before };
    const clis: Partial<Record<EngineCli, CliFacts>> = {};

    /**
     * agy 一段（文件头）：没有 ⇒ 装清单上那一版；有 ⇒ 清单版本与 `--version` 不同、且 tarball 的 Last-Modified 满冷静期才换
     * （没满 = 已是最新，同 npm 那两个）；发布时间读不出 ⇒ 不换、报 warn。装着的读不出（PATH 上有、`--version` 不出）⇒ 不盲装。
     */
    const updateAgy = async (): Promise<{ facts: Omit<CliFacts, "stepMs">; target?: string }> => {
      let release: AgyRelease;
      try {
        release = await agy.manifest();
      } catch (err) {
        return { facts: { outcome: "metadata_unavailable", tail: (err instanceof Error ? err.message : String(err)).slice(-TAIL_CAP) } };
      }
      const missing = !before.agy && probe.pathHits(bins.agy).length === 0;
      const installed = exact(before.agy);
      if (!missing && !installed) {
        return { facts: { outcome: "not_updated", reason: "installed_unknown", why: `installed version unreadable ('${before.agy}') — not installing blind (manifest: ${release.version})` } };
      }
      if (installed === release.version) {
        span.stage("agy up to date", { why: `installed ${installed} = manifest ${release.version}` });
        return { facts: { outcome: "up_to_date" } };
      }
      let download: AgyDownload;
      try {
        download = await agy.open(release.url);
      } catch (err) {
        return { facts: { outcome: "install_failed", target: release.version, tail: (err instanceof Error ? err.message : String(err)).slice(-TAIL_CAP) }, target: release.version };
      }
      const hours = Math.round(CLI_MIN_RELEASE_AGE_MS / 3_600_000);
      let why: string;
      if (missing) why = `${bins.agy} not on PATH ⇒ installing ${release.version} from the release manifest`;
      else {
        const at = download.lastModified;
        if (at === null) {
          download.discard();
          return { facts: { outcome: "not_updated", reason: "none_eligible", why: `manifest ${release.version} ≠ installed ${installed}, release age unknown (no Last-Modified) — not updating` } };
        }
        if (now() - at < CLI_MIN_RELEASE_AGE_MS) {
          // 与 npm 那两个同一语义：最新一版还在冷静期里 ⇒ 装着的就是能装的最新版
          download.discard();
          span.stage("agy up to date", { why: `manifest ${release.version} released ${new Date(at).toISOString()}, younger than ${hours}h — keeping ${installed}` });
          return { facts: { outcome: "up_to_date" } };
        }
        why = `${release.version} released ${new Date(at).toISOString()} (≥${hours}h ago) ≠ installed ${installed}`;
      }
      span.stage(`agy installing ${release.version}`, { why, url: release.url });
      const step = await installAgy(agy, release, download);
      after.agy = await version(bins.agy);
      if (!step.ok) return { facts: { outcome: "install_failed", target: release.version, tail: step.tail }, target: release.version };
      span.stage(`agy install ${release.version} ok`, { tail: step.tail });
      return { facts: { outcome: "installed", target: release.version }, target: release.version };
    };

    for (const cli of ENGINE_CLIS) {
      const t0 = Date.now();
      const stepMs = (): number => Date.now() - t0;
      let target: string | undefined;
      try {
        if (cli === "agy") {
          const r = await updateAgy();
          target = r.target;
          clis.agy = { ...r.facts, stepMs: stepMs() };
          if (r.facts.outcome !== "up_to_date" && r.facts.outcome !== "installed") status = "warn";
          if (r.facts.outcome === "installed" && exact(after.agy) !== r.target) status = "warn";
          continue;
        }
        // ① 发布时间表（只读查询，不执行包里任何东西）
        const metaStep = await run("npm", ["view", NPM_PACKAGE[cli], "time", "versions", "dist-tags", "--json"], META_TIMEOUT_MS);
        let meta: NpmReleaseMeta | null = null;
        if (metaStep.ok) {
          try {
            meta = JSON.parse(metaStep.stdout) as NpmReleaseMeta;
          } catch {
            meta = null;
          }
        }
        if (!meta || typeof meta !== "object") {
          status = "warn";
          clis[cli] = { outcome: "metadata_unavailable", stepMs: stepMs(), tail: metaStep.tail };
          continue;
        }
        // ② 冷静期选版；③ 不比装着的新就不动
        const pick = pickCooldownVersion(meta, before[cli], now());
        if (!pick.version) {
          // T260(3) · 「已是最新」不占默认通道；选不出 / 装着的读不出 ⇒ 降级（不动 ≠ 不可见），事实进终局行
          if (pick.reason === "up_to_date") {
            span.stage(`${cli} up to date`, { why: pick.why });
            clis[cli] = { outcome: "up_to_date", stepMs: stepMs() };
          } else {
            status = "warn";
            clis[cli] = { outcome: "not_updated", stepMs: stepMs(), reason: pick.reason, why: pick.why };
          }
          continue;
        }
        target = pick.version;
        const [command, args] = installCommand(cli, pick.version, bins);
        // T260(3) · 变了只许 `engine CLI self-update ok` 一行 info（带前后版本）；装哪一版、为什么选它走 debug，失败的全尾巴进降级终局行
        span.stage(`${cli} installing pinned ${pick.version}`, { why: pick.why, command: [command, ...args].join(" ") });
        const step = await run(command, args, STEP_TIMEOUT_MS);
        after[cli] = await version(bins[cli]);
        if (!step.ok) {
          status = "warn";
          clis[cli] = { outcome: "install_failed", stepMs: stepMs(), target: pick.version, tail: step.tail };
          continue;
        }
        span.stage(`${cli} install ${pick.version} ok`, { tail: step.tail.slice(-200) });
        clis[cli] = { outcome: "installed", stepMs: stepMs(), target: pick.version };
        // ④ 装完核验引擎解析到的就是这一版（覆盖「装成功但引擎用的那个二进制坏了 / 不见了 / 被 PATH 前面另一份压住」，哪一种由降级时的取证判）
        if (exact(after[cli]) !== pick.version) status = "warn";
      } catch (err) {
        // 这个 CLI 的某一步抛了（runner 起不来进程之类）：记成它自己的事实，下一个 CLI 照跑
        status = "warn";
        const tail = err instanceof Error ? err.message : String(err);
        clis[cli] = target ? { outcome: "install_failed", stepMs: stepMs(), target, tail } : { outcome: "metadata_unavailable", stepMs: stepMs(), tail };
      }
    }

    await removeRetiredNpmPackage(run).catch(() => undefined);
    // Studio 起的每个 agy 进程（席位、登录、评审，以及这里的 `--version`）都带 AGY_CLI_DISABLE_AUTO_UPDATE=true，后台自更新是关的：
    // 换二进制的只有这里（母舰）与 root 助手（租户机）。有人在机器上手动跑 agy 仍会触发厂商的自更新，所以 'after' 总是跑完之后
    // 重读一次盘上那份，状态行报的是盘上的事实。
    after.agy = await version(bins.agy);
    if (!after.claude || !after.codex || !after.agy) status = "warn";
    const codexBelowFloor = !!after.codex && semverBelow(after.codex, CODEX_MIN_VERSION);
    if (codexBelowFloor) status = "warn";

    const pair = (cli: EngineCli): string => `${cli} '${before[cli] || "?"}' -> '${after[cli] || "?"}'`;
    const line = `engine CLIs status=${status} ${ENGINE_CLIS.map(pair).join(", ")}${codexBelowFloor ? ` (codex < ${CODEX_MIN_VERSION}: gpt-6.2-sol turns will fail with 400)` : ""}`;
    // T260(3) · 按变化打：版本都没动 ⇒ debug（本窗 3 次重启 3 条"2.1.278 -> 2.1.278"）；任一变了 ⇒ info。degraded 仍 WARN。
    const changed = ENGINE_CLIS.some((cli) => before[cli] !== after[cli]);
    if (status === "ok") span.end("engine CLI self-update ok", { line, changed }, changed ? undefined : { fold: true });
    else {
      for (const cli of ENGINE_CLIS) {
        const f = clis[cli];
        if (f?.target && (f.outcome === "installed" || f.outcome === "install_failed")) Object.assign(f, await evidence(cli, f.target));
      }
      span.end("engine CLI self-update degraded (restart continues)", { line, clis }, { level: "warn" });
    }
    return { status, line, changed };
  } catch (err) {
    const line = `engine CLIs status=warn ${err instanceof Error ? err.message : String(err)}`;
    span.end("engine CLI self-update crashed (restart continues)", { line }, { level: "warn" });
    return { status: "warn", line };
  }
}
