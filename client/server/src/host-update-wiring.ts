/**
 * T157 · 把 `HostUpdater` 的注入缝接到真实世界（租户机）：S3（aws CLI）、build-release.sh、
 * 备份层的一次性快照、软链切换 + root 助手。状态机本身在 host-update.ts，冒烟只喂假依赖。
 */
import { spawn } from "node:child_process";
import { confirmKillIntent, noteKillIntent } from "./kill-intent.js";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readlink, rename, rm, symlink, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isReleaseVersion } from "@genkiai-studio/shared/agent-protocol";
import type { HostUpdateInfo } from "@genkiai-studio/shared/types";
import type { BackupService } from "./backup.js";
import type { HostLayoutConfig } from "./config.js";
import { HostUpdater, type TargetMarker } from "./host-update.js";
import { createLogger } from "./log.js";

const log = createLogger("host-update");
const BUILD_TIMEOUT_MS = 40 * 60_000;
/** 从产物里抽构建脚本（列一遍成员 + 解两个成员）的上限：只是把一个源码 tgz 解压两遍 */
const EXTRACT_TIMEOUT_MS = 5 * 60_000;

/**
 * 2026-09-29 pluto01 · **构建配方属于产物，不属于正在跑的 release。**
 * 从前用当前 release 自带的 build-release.sh 构建新产物（理由是「脚本接口稳定」）—— 接口稳定，配方不稳定：
 * RealTenant 的产物多了一个 workspace 包 client/agent，旧脚本不认识它 ⇒ 新 release 没有 client/agent/dist，
 * 按形状扫的 `rm -rf src` 又把接入端源码删了 ⇒ 本机接入端起不来（`ENOENT lstat …/client/agent/dist`，30s 一轮 respawn）。
 * 现在：从新产物里**只**抽出构建脚本（+ 它按 dirname 调的兄弟）到 releases 目录下的临时目录跑；产物里没有（更老的产物）
 * 才退回当前 release 那份。**build-release.sh 里每个 `$(dirname "${BASH_SOURCE[0]}")/X` 都必须列在这里**（冒烟对拍）。
 */
export const ARTIFACT_BUILD_SCRIPT_DIR = "client/scripts/host";
export const ARTIFACT_BUILD_SCRIPTS = ["build-release.sh", "verify-sqlite-addon.sh"] as const;

/**
 * 可切换 release 的必备件：Studio 本体 + 本机接入端 + unit-helper。缺任何一件都不许切（状态机 `verifyRelease` 在切换前问它）。
 * 与 build-release.sh 末尾的断言是同一张表（跨语言两份，冒烟对拍两份相等）。
 */
export const RELEASE_REQUIRED_FILES = ["client/server/dist/main.js", "client/agent/dist/genkiai-agent.js", "client/agent/bin/unit-helper.mjs"] as const;

export function verifyReleaseTree(releaseDir: string): { ok: boolean; detail: string } {
  const missing = RELEASE_REQUIRED_FILES.filter((f) => !existsSync(resolve(releaseDir, f)));
  return missing.length === 0 ? { ok: true, detail: "complete" } : { ok: false, detail: `missing ${missing.join(", ")}` };
}

/**
 * 用**新产物自带的** build-release.sh 把 `tgz` 构建成 `releaseDir`（参数与从前一致：`<tgz> <release 目录>`）。
 * 脚本抽到 `<releasesDir>/.build-script-XXXXXX/client/scripts/host/`（点开头：pruneReleases 不碰；**绝不**解进正在跑的
 * release），跑完即删。`source` = 实际用的是哪一份（日志 / 冒烟）。
 */
export async function buildReleaseFromArtifact(o: {
  tgz: string;
  releaseDir: string;
  releasesDir: string;
  /** 回退用：当前 release 的 client/scripts/host */
  runningScriptsDir: string;
}): Promise<{ ok: boolean; tail: string; source: "artifact" | "running" | null }> {
  const listed = await run("tar", ["-tzf", o.tgz], EXTRACT_TIMEOUT_MS);
  if (listed.code !== 0) {
    return { ok: false, source: null, tail: `cannot list artifact ${o.tgz}: ${listed.stderr.trim().slice(-600) || `tar exit ${listed.code}`}` };
  }
  // 成员名是 git archive 形态（client/…）；也容目录源 `tar -C dir .` 打出的 `./client/…`。只收精确命中的成员名 —— 不做任何通配
  const members = new Map<string, string>();
  for (const name of listed.stdout.split("\n")) {
    const norm = name.replace(/^(\.\/)+/, "");
    for (const s of ARTIFACT_BUILD_SCRIPTS) if (norm === `${ARTIFACT_BUILD_SCRIPT_DIR}/${s}`) members.set(s, name);
  }
  let tmp: string | null = null;
  try {
    let script: string;
    let source: "artifact" | "running";
    if (members.has("build-release.sh")) {
      await mkdir(o.releasesDir, { recursive: true });
      tmp = await mkdtemp(resolve(o.releasesDir, ".build-script-"));
      const ex = await run("tar", ["-xzf", o.tgz, "-C", tmp, ...members.values()], EXTRACT_TIMEOUT_MS);
      script = resolve(tmp, ARTIFACT_BUILD_SCRIPT_DIR, "build-release.sh");
      if (ex.code !== 0 || !existsSync(script)) {
        return { ok: false, source: "artifact", tail: `cannot extract build script from artifact: ${ex.stderr.trim().slice(-600) || `tar exit ${ex.code}`}` };
      }
      source = "artifact";
    } else {
      script = resolve(o.runningScriptsDir, "build-release.sh");
      source = "running";
      log.warn("artifact carries no build-release.sh — building with the running release's (older artifact)", { script });
    }
    log.info("building release", { source, script, release: o.releaseDir });
    const out = await run("bash", [script, o.tgz, o.releaseDir], BUILD_TIMEOUT_MS);
    const head = `[build script: ${source === "artifact" ? "from artifact" : "running release's (artifact has none)"}]`;
    const body = `${out.stdout}\n${out.stderr}`.trim();
    return { ok: out.code === 0, source, tail: `${head} ${body.slice(-(1500 - head.length - 1))}` };
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}
/** root 助手 genkiai-apply-release 的上限：cron 渲染 + migrate 几秒，引擎 CLI 自更新（genkiai-engine-cli-update）最坏约 1130 秒（18.8 分钟：
 *  claude / npm 兜底 / codex / uv 各 240 秒 + agy 一段封顶 60 秒 + 探测，见助手里的 AGY_STEP_CAP）。
 *  AUDIT 0f0fbe17 #5：15 分钟对最坏情形只剩一分多钟，而 wrapper 超时 = 回滚整次更新 ⇒ 20 分钟。 */
const APPLY_TIMEOUT_MS = 20 * 60_000;

/** 解析 root 助手 stdout 里 ④ 打的状态行 `genkiai-apply-release: engine CLIs status=ok|warn …`（AUDIT 0f0fbe17 #2：
 *  从前成功分支把 tail 直接扔了，「摘要进日志 / 失败记 WARN」只写在文档里）。取最后一条；没有 = 机器上的 root 助手还没有 ④。 */
export function engineCliUpdateStatus(stdout: string): { status: "ok" | "warn"; line: string } | null {
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .reverse()
    .find((l) => /^genkiai-apply-release: engine CLIs status=(ok|warn)\b/.test(l));
  if (!line) return null;
  return { status: /status=warn\b/.test(line) ? "warn" : "ok", line };
}

export interface HostUpdaterWiringDeps {
  layout: HostLayoutConfig;
  localVersion: string;
  backup: BackupService;
  busy(): { autoRuns: number; chats: number };
  restart(): Promise<boolean>;
  report(info: HostUpdateInfo): void;
  /** 直改㉞ · 切换期准入闸（studio.ts 的 `HostDrainGate`，四席共用同一把） */
  drain?: { close(reason: string): void; open(): void };
}

/** `s3://bucket/prefix/current.tar.gz` → `{ bucket, prefix }`。 */
export function artifactLocation(sourceArtifact: string): { bucket: string; prefix: string } | null {
  const m = /^s3:\/\/([^/]+)\/(.+)\/[^/]+$/.exec(sourceArtifact.trim());
  return m ? { bucket: m[1]!, prefix: m[2]! } : null;
}

/**
 * review#1 F2 · 版本号会被直接 `resolve(releasesDir, version)` 当目录名用，而 build-release.sh 的
 * 收尾是 `rm -rf "$OUT"` —— 一个 `"version":"../data"` 的 target.json 就能让一次**成功**的构建
 * 把现网 data 目录删掉重建。所以版本号在进任何路径拼接之前先按发布者的形状收口：
 * 首字符是字母数字，其余只许字母数字 . _ -，**没有分隔符、没有点段**。判据 4-4 起在共享包（`RELEASE_VERSION_RE` /
 * `isReleaseVersion`：接入端推送的 offer、控制机的 release-switch.sh 用同一条）；这里只是它的旧名字。
 * （`artifact` 同理：它拼进 s3 URL，`..` 段与前导 `/` 一律拒。）
 */
export const isSafeVersion: (v: string) => boolean = isReleaseVersion;

/**
 * 4-4 · 自更新开不开 —— 判据只此一处（studio.ts 按它起 `HostUpdater`、日志里说为什么关）：
 * 租户机自己拉产物、构建、切软链、重启（同机形态：`hostLayout` + `GENKIAI_SOURCE_ARTIFACT` + 是发布产物）；**拆分形态一律关** ——
 * 控制机上的槽位不自己取产物：换发布目录与逐槽位滚动重启由控制机上的 `client/scripts/host/control/release-switch.sh` 做（E15 / D21），
 * 接入端包由 Studio 经链路推给工作机（agent-update.ts）。从前拆分形态下的 `selfUpdate:false` 只是「槽位的 studio.env 没写 GENKIAI_SOURCE_ARTIFACT」
 * 的巧合；现在写了也不开。
 */
export function selfUpdateDecision(o: { hostLayout: HostLayoutConfig | null; fromArtifact: boolean; splitForm: boolean }): { on: true } | { on: false; why: string } {
  if (o.splitForm) return { on: false, why: "split form: control-machine slots are switched by release-switch.sh; the work machine's agent package is pushed over the link" };
  if (!o.hostLayout) return { on: false, why: "no host layout (GENKIAI_RELEASES_DIR unset: mothership / dev)" };
  if (!o.hostLayout.sourceArtifact) return { on: false, why: "GENKIAI_SOURCE_ARTIFACT unset" };
  if (!o.fromArtifact) return { on: false, why: "host layout present but no version.json — not a published artifact" };
  return { on: true };
}
function isSafeArtifactKey(k: string): boolean {
  return !!k && !k.startsWith("/") && !k.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

export function parseTargetMarker(raw: string): TargetMarker | null {
  try {
    const v = JSON.parse(raw) as Partial<TargetMarker>;
    if (typeof v.version !== "string" || !isSafeVersion(v.version)) return null;
    if (typeof v.artifact !== "string" || !isSafeArtifactKey(v.artifact)) return null;
    return {
      version: v.version,
      sha: typeof v.sha === "string" ? v.sha : "",
      publishedAt: typeof v.publishedAt === "string" ? v.publishedAt : "",
      force: v.force === true,
      ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
      artifact: v.artifact,
    };
  } catch {
    return null;
  }
}

export function createHostUpdater(d: HostUpdaterWiringDeps): HostUpdater {
  const loc = d.layout.sourceArtifact ? artifactLocation(d.layout.sourceArtifact) : null;
  if (!loc) throw new Error(`GENKIAI_SOURCE_ARTIFACT is not an s3://bucket/prefix/file URL: ${d.layout.sourceArtifact}`);
  const aws = d.layout.awsBin;
  const hostScripts = resolve(d.layout.currentDir, "client/scripts/host");
  return new HostUpdater({
    localVersion: d.localVersion,
    releasesDir: d.layout.releasesDir,
    currentDir: d.layout.currentDir,
    fetchTarget: async () => {
      const out = await run(aws, ["s3", "cp", `s3://${loc.bucket}/${loc.prefix}/target.json`, "-"], 60_000);
      if (out.code !== 0) {
        // 还没发布过 target.json（首发之前）= 没有目标，不是错误
        if (/NoSuchKey|404|Not Found/i.test(out.stderr)) return null;
        throw new Error(out.stderr.trim().slice(-300) || `aws exit ${out.code}`);
      }
      const t = parseTargetMarker(out.stdout);
      if (!t) throw new Error("target.json unparsable");
      return t;
    },
    fetchArtifact: async (target, dest) => {
      await mkdir(dirname(dest), { recursive: true });
      const out = await run(aws, ["s3", "cp", `s3://${loc.bucket}/${target.artifact}`, dest], 10 * 60_000);
      if (out.code !== 0) throw new Error(out.stderr.trim().slice(-300) || `aws exit ${out.code}`);
    },
    // 新产物自带的 build-release.sh（配方跟产物走）；产物里没有才用当前 release 那份 —— 见 buildReleaseFromArtifact
    build: (tgz, releaseDir) => buildReleaseFromArtifact({ tgz, releaseDir, releasesDir: d.layout.releasesDir, runningScriptsDir: hostScripts }),
    // 切换前核验（构建完、或已有 release 跳过构建时都问）：缺 server/agent dist 或 unit-helper ⇒ update_failed，不切
    verifyRelease: verifyReleaseTree,
    busy: d.busy,
    snapshot: async () => {
      const r = await d.backup.run("pre-update");
      return { ok: r.ok, detail: r.detail };
    },
    applyRelease: async (releaseDir) => {
      // ① 软链原子切换（genkiai-svc 自己能做：本地根属主是它）
      const tmpLink = `${d.layout.currentDir}.next`;
      try {
        await unlink(tmpLink).catch(() => undefined);
        await symlink(releaseDir, tmpLink);
        await rename(tmpLink, d.layout.currentDir);
      } catch (err) {
        return { ok: false, tail: `symlink switch failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      const now = await readlink(d.layout.currentDir).catch(() => "?");
      log.info("current switched", { to: now });
      // ② root 助手：装产物里的 cron 模板 + 幂等迁移（sudoers 只放行这一条）
      // 2026-09-10 · apply 里多了引擎 CLI 自更新（claude update + codex 安装脚本，各限时 240s、不致命）——
      // 上限 5 → 20 分钟：wrapper 超时会把 root 侧判失败并回滚软链，不能让一次慢下载把整次切换退回去。
      const out = await run("sudo", ["-n", "/usr/local/sbin/genkiai-apply-release", releaseDir], APPLY_TIMEOUT_MS);
      if (out.code !== 0) {
        // 切回去：软链已换但 root 侧没跟上，不能带着半套状态重启。
        // review#1 F4 相邻 · 回滚目标**必须真存在**：指过去一个不存在的目录 = current 变成悬空软链，
        // pm2 下次拉起时连 dist 都找不到，机器直接砖掉。宁可停在"已切换但 root 侧失败"，也不要悬空。
        const previous = resolve(d.layout.releasesDir, d.localVersion);
        const tail = out.stderr.trim().slice(-600) || out.stdout.trim().slice(-300);
        if (!existsSync(resolve(previous, "client/server/dist/main.js"))) {
          log.error("apply failed and previous release is gone — leaving current where it is", { previous });
          return { ok: false, tail: `genkiai-apply-release failed; previous release ${d.localVersion} missing so current was NOT rolled back: ${tail}` };
        }
        await unlink(tmpLink).catch(() => undefined);
        await symlink(previous, tmpLink).catch(() => undefined);
        await rename(tmpLink, d.layout.currentDir).catch(() => undefined);
        return { ok: false, tail: `genkiai-apply-release failed (current rolled back): ${tail}` };
      }
      // ④ 的结果**必须落日志**（AUDIT 0f0fbe17 #2）：状态机成功分支不看 tail，这里就是唯一的出口。warn ⇒ log.warn，release 仍算成功。
      const cli = engineCliUpdateStatus(out.stdout);
      if (!cli) log.info("apply-release done (no engine CLI status line — root helper predates ④)", { tail: out.stdout.trim().slice(-300) });
      else if (cli.status === "ok") log.info("engine CLI self-update ok", { line: cli.line });
      else log.warn("engine CLI self-update degraded (release still applied; see /var/log/genkiai-cli-update.log)", { line: cli.line });
      return { ok: true, tail: out.stdout.trim().slice(-300) };
    },
    restart: d.restart,
    report: d.report,
    ...(d.drain ? { drain: d.drain } : {}),
  });
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveP) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TMPDIR: "/tmp" } });
    } catch (err) {
      return resolveP({ code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    const timer = setTimeout(() => {
      // T191 · 发信号前留痕：自更新的子进程被超时杀掉，从前与真外杀在日志里同形
      const h = noteKillIntent({ source: "host_update", reason: `host update step timed out after ${timeoutMs}ms`, pids: child.pid ? [child.pid] : [] }, "SIGKILL");
      confirmKillIntent(h, child.kill("SIGKILL")); // 送达了才算数（review#1 major）
    }, timeoutMs);
    timer.unref();
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveP({ code: -1, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveP({ code: code ?? -1, stdout, stderr });
    });
  });
}
