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
 * `claude update` 与 `curl -fsSL https://chatgpt.com/codex/install.sh | sh` —— 上游一投毒，母舰（发版源头 + relay 管理面）就跟着执行。现在每个 CLI：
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
 *   · gemini 是 npm 全局装（`npm install -g --ignore-scripts @google/gemini-cli@<ver>`，落点同 codex：`npm prefix -g` + /bin/gemini）。
 *     它是可选的第三个引擎：PATH 上**没有** gemini ⇒ 装冷静期选出的那一版（claude / codex 缺了只报 warn、不盲装）；有 ⇒ 与 codex 同一条更新规则。没有底线版本。
 * 两种安装都是「并排落新版本 + 换软链」⇒ 正在跑的席位继续用旧二进制，下一次 spawn 才换（`tool-contract.ts` 的 cliBinIdentity 已覆盖翻版）。
 */
// 4-4：这个模块只管母舰，在 Studio 本机跑（exec-seam 守卫白名单）。协议里只有 `agent.update`（接入端包），没有搬引擎 CLI 的帧：拆分形态的工作机
// 不经 Studio，接入端装好推来的包之后在本机调 root 助手 genkiai-engine-cli-update；自节点（Docker）里引擎 CLI 跟镜像走，不在这里更新
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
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
export const GEMINI_NPM_PACKAGE = "@google/gemini-cli";

/** 母舰自更新管的引擎 CLI，按这个顺序逐个跑（每个 CLI 的失败只影响它自己）。 */
export type EngineCli = "claude" | "codex" | "gemini";
export const ENGINE_CLIS: readonly EngineCli[] = ["claude", "codex", "gemini"];
/** 引擎 spawn 的二进制（裸名按 PATH 解析）。冒烟换成假路径。 */
export type EngineCliBins = Record<EngineCli, string>;
const DEFAULT_BINS: EngineCliBins = { claude: "claude", codex: "codex", gemini: "gemini" };
const NPM_PACKAGE: Record<EngineCli, string> = { claude: CLAUDE_NPM_PACKAGE, codex: CODEX_NPM_PACKAGE, gemini: GEMINI_NPM_PACKAGE };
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
 * gemini：同 codex。@google/gemini-cli 的 package.json 没有任何 scripts，CLI 是自带的 bundle/，没有必需依赖；只有 optionalDependencies 里的
 * 原生模块（@lydell/node-pty 各平台预编译包、node-pty、@github/keytar）。--ignore-scripts 下需要 install 脚本才能编出来的那几个（node-pty 的
 * node-gyp、keytar 的预编译下载）装不全：CLI 动态 import 失败就退回 —— shell 工具改用 child_process（core `getPty` 返回 null），
 * 凭据改存文件（席位本来就设 GEMINI_FORCE_FILE_STORAGE=true）。
 */
export function installCommand(cli: EngineCli, version: string, bins: Pick<EngineCliBins, "claude">): [string, string[]] {
  if (!STABLE_RE.test(version)) throw new Error(`refusing to install non-exact version '${version}'`);
  return cli === "claude" ? [bins.claude, ["install", version]] : ["npm", ["install", "-g", "--ignore-scripts", `${NPM_PACKAGE[cli]}@${version}`]];
}

export interface EngineCliUpdateResult {
  status: "ok" | "warn";
  /**
   * `engine CLIs status=ok|warn claude 'a' -> 'b', codex 'c' -> 'd', gemini 'e' -> 'f'` —— 与 root 助手的状态行同形。
   * 读它的地方（接入端 update.ts、host-update-wiring.ts）只认 `engine CLIs status=ok|warn` 这个前缀，两个 CLI 的旧行照样认得。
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
  /** 这次安装落到的 bin（codex = `npm prefix -g`/bin/codex，claude = 原生安装器的 ~/.local/bin/claude）；算不出 = null */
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
      if (cli === "claude") return join(homedir(), ".local", "bin", "claude");
      const r = await run("npm", ["prefix", "-g"], VERSION_TIMEOUT_MS).catch(() => null);
      const prefix = r?.ok ? (r.stdout.trim().split("\n")[0] ?? "") : "";
      return prefix.startsWith("/") ? join(prefix, "bin", cli) : null;
    },
  };
}

/**
 * 更新命令的环境：剥掉席位级的配置目录（账号家）。安装器不该读写某个席位的配置（从前 codex 安装脚本还把 `CODEX_HOME` 当**包目录**的根 ——
 * 带着某个席位的 CODEX_HOME 跑会把新版本装进那个席位的配置目录；`GEMINI_CLI_HOME` 换掉的是 gemini 眼里的整个家目录）。
 * pm2 起的 Studio 本来就没有这三个变量，这里只是钉死。
 */
function updateEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: "/tmp" };
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["CODEX_HOME"];
  delete env["GEMINI_CLI_HOME"];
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

/**
 * 跑一次。**永不抛**：任何一步失败都折成 `status: "warn"`。每个 CLI 各自收尾：一个 CLI 的步骤抛错只记成它自己的事实，后面的 CLI 照跑。
 * `bins` 缺省 = 引擎 spawn 的那三个二进制（裸名，按 PATH 解析 —— 与接入端解析的是同一份）——
 * 前后版本量的必须是席位真正会起的那个，装到了别处（PATH 上另有一份压在前面）就会如实显示成「版本没变」并报 warn。
 * 每段一条终局行：ok ⇒ `engine CLI self-update ok {line, changed}`（字段不变）；降级 ⇒ `engine CLI self-update degraded {line, clis}` 一条 WARN，
 * 按 CLI 的诊断（元数据取不到、选不出版本、安装失败、装了但引擎量到的不是它）都是 `clis.<cli>` 里的事实（CliFacts），不再各打一条。
 * 装过的 CLI 在降级时才补取证（resolved / installedTo / pathHits / verdict）：ok 路径不多跑任何命令。
 * `now` 只为冒烟能拿假时钟测冷静期；`probe` 只为冒烟能换假 PATH / 假安装落点。
 */
export async function updateEngineClis(
  run: CliStepRunner = runStep,
  bins: EngineCliBins = DEFAULT_BINS,
  now: () => number = Date.now,
  probe: CliProbe = cliProbe(run),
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
    const to = await probe.installTarget(cli).catch(() => null);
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
    const before: Record<EngineCli, string> = { claude: await version(bins.claude), codex: await version(bins.codex), gemini: await version(bins.gemini) };
    const after = { ...before };
    const clis: Partial<Record<EngineCli, CliFacts>> = {};

    for (const cli of ENGINE_CLIS) {
      const t0 = Date.now();
      const stepMs = (): number => Date.now() - t0;
      let target: string | undefined;
      try {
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
        // ② 冷静期选版；③ 不比装着的新就不动。gemini 是可选的：PATH 上一份都没有 ⇒ 按「装着 0.0.0」选，即装冷静期里最新的那一版
        const missing = cli === "gemini" && !before.gemini && probe.pathHits(bins.gemini).length === 0;
        const pick = pickCooldownVersion(meta, missing ? "0.0.0" : before[cli], now());
        if (missing && pick.version) pick.why = `${bins.gemini} not on PATH ⇒ installing ${pick.version} (${pick.why.replace(/ > installed 0\.0\.0$/, "")})`;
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

    if (!after.claude || !after.codex || !after.gemini) status = "warn";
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
