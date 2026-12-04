/**
 * `agent.update` 通道（4-4，PROTOCOL §4.8，威胁模型 S13）：控制面经链路推来接入端包 —— 验签、收字节、核摘要、交给**本机已装的** install-agent.sh 装、
 * 装好在同一个进程里换成新本体（main.ts `takeOver`：会话交接，一个不死）。
 *
 * 顺序就是判据（守卫锚定 `smoke:agent-update` S1）：**验签在收字节之前，核摘要在装之前，装在 import 新本体之前** —— 包里的任何东西在这三道之前
 * 一个字节都不执行。装包跑的是机器上 `<GENKIAI_LOCAL_ROOT>/install-agent.sh`（首次开机装的那份），不是 tar 里那份：签名覆盖整个 tar，
 * 但「拿包里的脚本装包」= 先执行再核，顺序就反了。install-agent.sh 自己按清单逐文件核（exact）、切 `current-agent`（同一条规矩，不在这里复述）。
 *
 * 拒的码：`ENOTSUP` 没钉公钥（agent.env 无 GENKIAI_AGENT_SIGNING_KEY）—— 远程形态没钉就不拨号，但同机形态（unix，母舰 / 旧形态）从来不钉：
 * Studio 只在拆分形态推（agent-update.ts `enabled`），这一道是接入端自己的底线，不靠控制面不推；
 * `EAUTH` 签名不对 / 收到的字节 ≠ 签过的摘要；
 * `EEXIST` 已在跑这一份本体；`EBUSY` 一次推送还在路上（收着或装着）；`EIO` install-agent.sh 拒了（尾巴带回去）。
 *
 * **一次推送的状态机只有 `pending` 一处**：`null` = idle；`phase:"receiving"` = offer 过了、字节在落盘；`phase:"installing"` = 摘要对上、装包脚本在跑。
 *   idle ─offer─▶ receiving ─commit（摘要对上）─▶ installing ─装包脚本返回─▶ idle（成：换本体；败：EIO）
 *   receiving 时链路断 / 乱序 / 超量 / 摘要不对 ⇒ `discard`（关 fd、删文件）回 idle；installing 时 offer / commit ⇒ `EBUSY`，chunk 丢弃，**链路断了不作废**：
 *   装包脚本正读着那个文件（tar -t / -tv / -x 三次），删了它、再让重连的 offer 以同一个名字重建一个还没验过的文件 = 装的不是核过摘要的那份；装完照样换本体
 *   （回执发不出去无妨：新本体自己重新拨号、以新戳 hello，Studio 按 hello 判）。落点按 offer 唯一（`<version>.<offer>.tar.gz`），两次 offer 永不共用一个路径。
 *
 * 5-2 review · 装包脚本切 `current-agent` 之前先记下它原来指向哪（`readlink`）：新本体过不了换本体前的自检（main.ts `selfCheck`）或交接失败
 * ⇒ 把链接拨回去（`restoreLink`，同目录临时链接 + rename）—— 否则旧本体照跑着，托管方下一次重启却起在坏本体上，一路崩下去。
 *
 * root 助手随包刷新（`syncRootHelpers`：`sudo -n -- <GENKIAI_AGENT_ROOT_SYNC>`，root 助手 genkiai-agent-root-sync，无参数 —— root 自己向控制机再取一次包、只装
 * root/* 到 /usr/local/sbin，不拿 genkiai-svc 装好的树当 root 代码）**只在换本体成了之后**：由新本体在起步的每一步都过了之后调（main.ts，交接来的那一次）——
 * 新本体 import / 自检 / 交接任何一步不过 ⇒ 链接拨回、旧本体照跑，root 助手也还是旧的（5-2 复审：从前在换本体之前就刷了，换不成的包的 root 助手先装上了）。
 * **不致命**：助手不在（母舰 / 开发态）跳过、失败只记 WARN —— root 助手陈旧是推送之前就有的状态，下一次推送再同步。
 *
 * 引擎 CLI 随推送更新（`updateEngineClis`：`sudo -n -- <GENKIAI_AGENT_ENGINE_CLI_UPDATE>`，root 助手 genkiai-engine-cli-update，无参数）：main.ts 在
 * root 助手同步**返回之后**调一次 —— 第一次带着这个助手的推送里，助手本身与它的 sudoers 条目都是那一次同步装上的。工作机上没有 Studio，
 * classic 机 genkiai-apply-release ④ 的那一步在这里由接入端触发，步骤是同一个助手。**不致命**：助手不在跳过；状态行
 * `genkiai-engine-cli-update: engine CLIs status=ok|warn …` 记进接入端日志（warn、非零退出、没有状态行 ⇒ WARN），逐步的输出在工作机的 /var/log/genkiai-cli-update.log。
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FrameLink } from "@genkiai-studio/shared/agent-link";
import { AGENT_PACKAGE_MAX_BYTES, AGENT_UPDATE_CAPABILITY, agentPackageSigningInput, type AgentUpdateChunkFrame, type AgentUpdateOfferFrame } from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import { ENGINE_CLI_HELPER_DEFAULT, ROOT_SYNC_HELPER_DEFAULT, type AgentConfig } from "./config.js";
import type { Logger } from "./log.js";
import { signatureValid } from "./peer.js";

/** 收到的字节的 sha256（hex）—— 与签名消息里那一枚同一种摘要。 */
function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 收字节的落点：`<GENKIAI_AGENT_DIR>/update/<version>.<offer>.tar.gz`（目录 0700、文件 0600；装完即删）。 */
export const UPDATE_DIR = "update";
/** install-agent.sh 的上限：解一个几 MiB 的 tar、逐文件算 sha256，几秒的事；慢盘也不该过 5 分钟。root 助手同步（取一次包 + 幂等 migrate）同一上限。 */
const INSTALL_TIMEOUT_MS = 5 * 60_000;
/**
 * 引擎 CLI 更新的上限：助手最坏是 claude update、npm 兜底、codex、uv 四步各 240 秒，加 agy 一段（下载、核验、卸退役包）封顶 60 秒，
 * 再加十来次 10 秒的版本探测，约 1130 秒（18.8 分钟）。25 分钟给它留余量。
 * 只在每一步都超时的最坏情形才用得满；用满时 run() 收掉 sudo、记一条 WARN（没有状态行），助手写的日志照旧在 /var/log/genkiai-cli-update.log。
 */
const ENGINE_CLI_TIMEOUT_MS = 25 * 60_000;
/** 装包脚本与装好的本体在 `<GENKIAI_LOCAL_ROOT>` 下的位置（与 install-agent.sh / run-agent.sh 同一张表）。 */
export const INSTALLER_NAME = "install-agent.sh";
export const CURRENT_AGENT_LINK = "current-agent";
export const CURRENT_AGENT_ENTRY = `${CURRENT_AGENT_LINK}/dist/genkiai-agent.js`;

/** 链接此刻指向哪（不是链接 / 不在 ⇒ null）。 */
function readLinkOrNull(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** 把链接原子地拨回 `target`（同目录临时链接 + rename，与 install-agent.sh 的落位同一条规矩）；`target` 为 null ⇒ 装之前就没有链接，不动。 */
function restoreLink(path: string, target: string | null): void {
  if (target === null) return;
  const tmp = join(dirname(path), `.${CURRENT_AGENT_LINK}.revert.${process.pid}.${randomBytes(4).toString("hex")}`);
  symlinkSync(target, tmp);
  renameSync(tmp, path);
}

/**
 * root 助手 genkiai-engine-cli-update 的状态行（取输出里最后一条）；没有 = null。只认前缀 `engine CLIs status=ok|warn`，后面的版本段不解析：
 * 三个 CLI 的行（`…, codex 'c' -> 'd', agy 'e' -> 'f' (log: …)`）、上一代助手第三段是 gemini 的行、更早两个 CLI 的行都认得。
 */
export function engineCliStatusLine(out: string): { status: "ok" | "warn"; line: string } | null {
  const line = out
    .split("\n")
    .map((l) => l.trim())
    .reverse()
    .find((l) => /^genkiai-engine-cli-update: engine CLIs status=(ok|warn)\b/.test(l));
  if (!line) return null;
  return { status: /status=warn\b/.test(line) ? "warn" : "ok", line };
}

/** 子进程的结果：退出码（起不来 = -1）+ 输出尾巴。 */
export interface RunResult { code: number; tail: string }

export interface UpdateChannelDeps {
  config: Pick<AgentConfig, "dir" | "signingKey" | "localRoot" | "rootSyncHelper" | "engineCliHelper">;
  /** 在跑的本体的打包戳（null = 未捆的开发态：没有 sha，任何包都算「不是这一份」）。 */
  build: { sha: string; dirty: boolean } | null;
  log: Logger;
  /**
   * 装好之后换本体（main.ts `swapTo`）：`entry` = `<localRoot>/current-agent/dist/genkiai-agent.js`；`revert` = 把 current-agent 拨回装之前的那一份。
   * reject ⇒ 旧本体照跑（这里拨回链接）；交接之后才失败的由 swapTo 自己调 `revert` 再退出。
   */
  swap(entry: string, version: string, revert: () => void): Promise<void>;
  /** 冒烟换掉：跑装包脚本（缺省 `bash <localRoot>/install-agent.sh <tgz>`）。 */
  install?(tgz: string): Promise<RunResult>;
}

/** 在途的一次推送（文件头的状态机）。 */
interface Pending {
  phase: "receiving" | "installing";
  version: string;
  sha: string;
  sha256: string;
  bytes: number;
  file: string;
  fd: number | null;
  received: number;
}

export class UpdateChannel implements Channel {
  readonly prefix = "agent";
  readonly capabilities = [AGENT_UPDATE_CAPABILITY] as const;
  private pending: Pending | null = null;
  private readonly log: Logger;

  constructor(private readonly deps: UpdateChannelDeps) {
    this.log = deps.log;
  }

  async request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    if (t === "agent.update.offer") return this.offer(id, frame as unknown as AgentUpdateOfferFrame, link);
    if (t === "agent.update.commit") return this.commit(id, link);
    link.fail(id, "EBADFRAME", `unknown ${t}`);
  }

  notify(t: string, frame: Record<string, unknown>): void {
    if (t !== "agent.update.chunk") return void this.log.warn("unhandled agent notify", { t });
    this.chunk(frame as unknown as AgentUpdateChunkFrame);
  }

  /** 链路断了：收着的包作废（Studio 下一次 hello 再推）；装着的不动（文件头）。 */
  linkDown(reason: string): void {
    this.discard(`link down: ${reason}`);
  }

  // ─── offer：验签（在收任何字节之前）───────────────────────────────────────

  private offer(id: string, f: AgentUpdateOfferFrame, link: FrameLink): void {
    const key = this.deps.config.signingKey;
    if (!key) {
      link.fail(id, "ENOTSUP", "no package signing key is pinned on this machine (GENKIAI_AGENT_SIGNING_KEY is unset) — pin the slot's public key in agent.env (client/scripts/host/CONTROL-MACHINE.md)");
      return;
    }
    // offer 的 sha256 已过帧形状（AGENT_PACKAGE_SHA256_RE）⇒ 签名消息拼得出；验签的只有 peer.ts `signatureValid` 一处
    if (!signatureValid(key, agentPackageSigningInput(f.sha256), f.sig)) {
      this.log.warn("agent package refused: signature does not verify against the pinned key", { version: f.version, sha: f.sha, sha256: f.sha256 });
      link.fail(id, "EAUTH", `package ${f.version} refused: its signature does not verify against the signing key pinned on this machine`);
      return;
    }
    const running = this.deps.build;
    if (running && f.sha === running.sha && !running.dirty) {
      link.fail(id, "EEXIST", `already running agent build ${running.sha}`);
      return;
    }
    if (this.pending) {
      link.fail(id, "EBUSY", this.busy());
      return;
    }
    if (f.bytes > AGENT_PACKAGE_MAX_BYTES) {
      link.fail(id, "E2BIG", `package is ${f.bytes} bytes; the ceiling is ${AGENT_PACKAGE_MAX_BYTES}`);
      return;
    }
    const dir = join(this.deps.config.dir, UPDATE_DIR);
    const file = join(dir, `${f.version}.${randomBytes(6).toString("hex")}.tar.gz`);
    let fd: number;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      fd = openSync(file, "wx", 0o600);
    } catch (err) {
      link.fail(id, "EIO", `cannot stage the package under ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.pending = { phase: "receiving", version: f.version, sha: f.sha, sha256: f.sha256, bytes: f.bytes, file, fd, received: 0 };
    this.log.info("agent package offered: signature verified, receiving", { version: f.version, sha: f.sha, bytes: f.bytes });
    link.reply(id, {});
  }

  // ─── chunk：顺序落盘 ────────────────────────────────────────────────────

  private chunk(f: AgentUpdateChunkFrame): void {
    const p = this.pending;
    if (p?.phase !== "receiving" || p.fd === null) return void this.log.warn("agent.update.chunk without an offer in progress", { phase: p?.phase ?? "idle" });
    const data = Buffer.from(f.data, "base64");
    if (f.off !== p.received) return this.discard(`chunk out of order: got offset ${f.off}, expected ${p.received}`);
    if (p.received + data.length > p.bytes) return this.discard(`more bytes than offered (${p.received + data.length} > ${p.bytes})`);
    try {
      writeSync(p.fd, data);
      p.received += data.length;
    } catch (err) {
      this.discard(`write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ─── commit：核摘要 → 装 → 换本体 ────────────────────────────────────────

  private async commit(id: string, link: FrameLink): Promise<void> {
    const p = this.pending;
    if (!p) return void link.fail(id, "ENOENT", "no update offer in progress");
    if (p.phase === "installing") return void link.fail(id, "EBUSY", this.busy());
    if (p.received !== p.bytes) {
      link.fail(id, "EBADFRAME", `received ${p.received} of ${p.bytes} bytes`);
      return this.discard("incomplete at commit");
    }
    if (p.fd !== null) closeSync(p.fd);
    p.fd = null;
    const digest = sha256Hex(readFileSync(p.file));
    if (digest !== p.sha256) {
      this.log.warn("agent package refused: received bytes do not match the signed digest", { version: p.version, signed: p.sha256, received: digest });
      link.fail(id, "EAUTH", `package ${p.version} refused: the received bytes (sha256 ${digest}) are not the signed package (${p.sha256})`);
      return this.discard("digest mismatch");
    }
    // 摘要对上了：这个 tar 就是控制面签过名的那一份 —— 才交给本机的装包脚本（它按清单逐文件核、切 current-agent）。装着的时候 pending 不动（文件头）
    const linkPath = join(this.deps.config.localRoot, CURRENT_AGENT_LINK);
    const previous = readLinkOrNull(linkPath);
    p.phase = "installing";
    const installed = await (this.deps.install ?? ((tgz) => this.runInstaller(tgz)))(p.file);
    this.pending = null; // 装包脚本返回：状态机回 idle（成败都不再有在途的包），文件此刻才能删
    rmSync(p.file, { force: true });
    if (installed.code !== 0) {
      this.log.warn("agent package refused by install-agent.sh", { version: p.version, code: installed.code, tail: installed.tail });
      link.fail(id, "EIO", `install-agent.sh exit ${installed.code}: ${installed.tail}`);
      return;
    }
    const entry = join(this.deps.config.localRoot, CURRENT_AGENT_ENTRY);
    this.log.info("agent package installed; switching to the new bundle", { version: p.version, sha: p.sha, entry });
    link.reply(id, { version: p.version });
    // 回执先出门（同一条 socket 上先写后关，顺序有保证）；换本体从下一拍开始 —— 它会关掉这条链路
    const revert = (): void => {
      try {
        restoreLink(linkPath, previous);
        this.log.warn("current-agent switched back to the previous bundle", { link: linkPath, target: previous });
      } catch (err) {
        this.log.error("could not switch current-agent back; the next restart starts the new bundle", { link: linkPath, target: previous, err: err instanceof Error ? err.message : String(err) });
      }
    };
    setImmediate(() => void this.deps.swap(entry, p.version, revert).catch((err: unknown) => {
      this.log.error("agent bundle swap failed; still running the previous bundle", { version: p.version, err: err instanceof Error ? err.message : String(err) });
      revert();
    }));
  }

  /**
   * root 助手随包刷新（文件头）：新本体换上来、起步都过了之后由 main.ts 调一次。`sudo -n -- <rootSyncHelper>`（无参数；sudoers 只放行这一条）；
   * 助手不在这台机器上（母舰 / 开发态）⇒ 跳过、记一行；失败只记 WARN。永不抛。
   */
  async syncRootHelpers(): Promise<void> {
    const helper = this.deps.config.rootSyncHelper ?? ROOT_SYNC_HELPER_DEFAULT;
    if (!existsSync(helper)) return void this.log.info("root helper sync skipped: helper not installed on this machine", { helper });
    const synced = await this.run("sudo", ["-n", "--", helper], process.env);
    if (synced.code !== 0) this.log.warn("root helper sync failed; root helpers stay as they were until the next push", { code: synced.code, tail: synced.tail });
    else this.log.info("root helpers synced", { tail: synced.tail.split("\n").at(-1) ?? "" });
  }

  /**
   * 引擎 CLI 随推送更新（文件头）：main.ts 在 `syncRootHelpers` 返回之后调一次。`sudo -n -- <engineCliHelper>`（无参数；sudoers 只放行这一条）；
   * 助手不在这台机器上（母舰 / 开发态）⇒ 跳过、记一行；失败只记 WARN。永不抛。
   */
  async updateEngineClis(): Promise<void> {
    const helper = this.deps.config.engineCliHelper ?? ENGINE_CLI_HELPER_DEFAULT;
    if (!existsSync(helper)) return void this.log.info("engine CLI update skipped: helper not installed on this machine", { helper });
    const ran = await this.run("sudo", ["-n", "--", helper], process.env, ENGINE_CLI_TIMEOUT_MS);
    const status = engineCliStatusLine(ran.tail);
    if (ran.code !== 0 || !status) this.log.warn("engine CLI update failed; the engine CLIs stay as they were until the next push", { code: ran.code, tail: ran.tail });
    else if (status.status === "warn") this.log.warn("engine CLI update degraded (see /var/log/genkiai-cli-update.log on this machine)", { line: status.line });
    else this.log.info("engine CLIs updated", { line: status.line });
  }

  /** 收着的包作废（关 fd、删文件、回 idle）。装着的不作废：装包脚本正读着那个文件，装完由 commit 收尾。 */
  private discard(why: string): void {
    const p = this.pending;
    if (!p) return;
    if (p.phase === "installing") return void this.log.info("agent package is being installed; keeping it", { version: p.version, why });
    this.pending = null;
    if (p.fd !== null) closeSync(p.fd);
    rmSync(p.file, { force: true });
    this.log.warn("agent package discarded", { version: p.version, received: p.received, why });
  }

  private busy(): string {
    const p = this.pending!;
    return p.phase === "installing" ? `an update is already in progress (${p.version}: install-agent.sh is running)` : `an update is already in progress (${p.version}, ${p.received}/${p.bytes} bytes received)`;
  }

  /** `bash <localRoot>/install-agent.sh <tgz>`：GENKIAI_LOCAL_ROOT 交给它（同一个根：releases/ 与 current-agent 落在那里）。 */
  private runInstaller(tgz: string): Promise<RunResult> {
    const root = this.deps.config.localRoot;
    return this.run("bash", [join(root, INSTALLER_NAME), tgz], { ...process.env, GENKIAI_LOCAL_ROOT: root });
  }

  private run(file: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number = INSTALL_TIMEOUT_MS): Promise<RunResult> {
    return new Promise((resolve) => {
      let out = "";
      let child;
      try {
        child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], env });
      } catch (err) {
        return resolve({ code: -1, tail: err instanceof Error ? err.message : String(err) });
      }
      const collect = (b: Buffer) => (out = (out + b.toString()).slice(-4000));
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      timer.unref();
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: -1, tail: `${out}\n${err.message}`.trim().slice(-600) });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, tail: out.trim().slice(-600) });
      });
    });
  }
}
