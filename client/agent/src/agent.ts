/**
 * 接入端主循环：（ws 且还没有机器 token ⇒ 先拿引导密钥换一枚）→ 拨出 → 链路 → hello → welcome → 把请求按通道前缀分发 → 断线退避重连。
 * 通道只认 `Channel` 接口；主循环不知道任何一个通道在做什么。
 *
 * 3-1 · 远程形态的四件事都在这里：机器 token 每次拨号现读 `machine.json`、随升级请求走（wires.ts），升级被 401 拒 ⇒ 下一轮先拿引导密钥
 * 换新（`credential`：token 只被成功的引导替换）；hello 带这条连接的代次 `conn {boot, seq}`（Studio 据此只让更新的连接顶替旧的）；心跳由
 * FrameLink 按 `config.heartbeatMs` 执行（半开的 TCP 靠它发现）；断了按 1 s → 2 s → … → 30 s 退避重连、永不放弃，连上一次就归位。
 * 会话不随链路走（proc.ts），新链路上 Studio 从它落库的偏移 attach。
 *
 * wave 2 · 远程形态每一轮先核**对端证明**（peer.ts `verifyPeer`，钉住的公钥 = agent.env 的 `GENKIAI_AGENT_SIGNING_KEY`，钉只在那里），过了才送任何密钥（引导 POST 的引导密钥、
 * 升级头的机器 token）：没钉公钥 ⇒ 不拨号、按退避重试；证明不过 ⇒ 同样退避（不是 401：token 不丢、密钥不忘）。unix 形态（同机）不核：socket 文件权限就是证明。
 */
import { hostname, arch } from "node:os";
import { resolve } from "node:path";
import { AGENT_BOOTSTRAP_PATH, AGENT_PROTOCOL_VERSION, bootstrapReplyOf, HOST_ROOT_NAMES, isMachineAbsPath, type HostInfo, type HostRoots, type MachineCredential, type ProcSession, type CloakGatewayAddress } from "@genkiai-studio/shared/agent-protocol";
import { FrameLink, LinkError, type Wire } from "@genkiai-studio/shared/agent-link";
import { fsRootDir, readMachineFile, writeMachineFile, type AgentConfig, type FsRoots, assertExpectedMachine } from "./config.js";
import type { Logger } from "./log.js";
import { EX_CONFIG, packageHostOf } from "./package.js";
import { replyJson, verifyPeer } from "./peer.js";

/**
 * `hello.host.roots`（1-8，PROTOCOL §3）：本机配置里每一种根的绝对目录。Studio 拿它拼交给 CLI 的机器路径（cwd、`--add-dir`、
 * `--mcp-config` …）—— 拆分形态下 Studio 自己的布局与这台机器的不同，路径只能由这台机器报。规整（resolve）后再报：环境变量里手写的
 * 尾斜杠 / `//` 不许让 hello 过不了形状校验，母舰上 Studio 按同一条 resolve 拼出来的路径也因此逐字节相同。没配的根不报。
 */
export function hostRootsOf(roots: FsRoots): HostRoots {
  const out: HostRoots = {};
  for (const name of HOST_ROOT_NAMES) {
    const dir = fsRootDir(roots, name);
    const abs = dir ? resolve(dir) : null;
    if (abs && isMachineAbsPath(abs)) out[name] = abs;
  }
  return out;
}

/** 3-6 · hello.host.cloakGateway：网关听上了才报（Studio 据此填席位的 CLOAK_HOST / CLOAK_PORT）；没起 ⇒ 不带这个键。 */
function cloakGatewayHostOf(gw: CloakGatewayAddress | null): { cloakGateway?: CloakGatewayAddress } {
  return gw ? { cloakGateway: gw } : {};
}

/**
 * T290 · 接入端自报的链路起落（`link up` / `link down` / proc 的 `disconnect window started`）、开机 `starting`（T309）与停机 `signal` 的级别 —— 唯一一处。
 * 本机接入端（`unix:` 入口，Studio 起的子进程）的这几件事 Studio 侧都有更全的同一事件行：`(local-agent) local agent spawned`、
 * `(agent-server) agent link up / down {via:"unix", version, sha, dirty, …}`、
 * `(kill) kill intent {source:"local_agent_stop"}`、`(local-agent) local agent exited`（不是 Studio 停的 ⇒ `local agent exited unexpectedly` WARN）。
 * 所以本机上 `routine` 的那几行（starting、link up、停机 signal、`stop()` 之后的 link down / disconnect window started）只进 debug
 *（`GENKIAI_AGENT_LOG_LEVEL=debug` 下照旧在）。本机非计划掉线（Studio 先断，`stopped` 为假）与远程工作机的这几行照旧 info：
 * 远程那份是那台机器上唯一的留痕。
 */
export function linkEventLevel(url: string, routine: boolean): "debug" | "info" {
  return url.startsWith("unix:") && routine ? "debug" : "info";
}

export interface Channel {
  /** 帧类型前缀：`proc` / `fs` / `cb` / `tunnel` / `machine` …（`t` = `<prefix>.<action>`）。 */
  readonly prefix: string;
  /** 本通道声明的能力名（进 hello.agent.capabilities）。 */
  readonly capabilities: readonly string[];
  /** 请求帧：必须经 `link.reply` / `link.fail` 回一次。抛出 ⇒ 主循环替它回 `EINTERNAL`。 */
  request?(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): void | Promise<void>;
  notify?(t: string, frame: Record<string, unknown>, link: FrameLink): void;
  /** 链路建立（welcome 之后）/ 断开：通道据此攒住或补发（cb）、起停断线窗口（proc）、看 Studio 收不收主动推的读数（machine，welcome.accepts）。 */
  linkUp?(link: FrameLink, welcome: Record<string, unknown>): void;
  /** `routine` = 本机接入端计划停机（`stop()` 之后）的断开：通道自己的断线留痕按它落 debug（见 `linkEventLevel`）。 */
  linkDown?(reason: string, routine: boolean): void;
  /** hello 里带上的会话清单（只有 proc 通道有）。 */
  sessions?(): ProcSession[];
}

export interface AgentDeps {
  /** `token` = 机器 token（ws 的升级请求带它；unix 为 null）。 */
  dial(url: string, token: string | null): Promise<Wire>;
  publicIp(): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  /** 首次引导：引导密钥换机器身份（缺省 `bootstrapMachine`：POST 到控制机的 AGENT_BOOTSTRAP_PATH）；`machine` = GENKIAI_AGENT_MACHINE（没写 ⇒ null）。 */
  bootstrap?(url: string, bootstrapKey: string, host: { hostname: string; arch: string }, machine: string | null): Promise<MachineCredential>;
  /** 3-6 · 这台机器上 CDP 网关听在哪（进 hello.host.cloakGateway）；没起 ⇒ null / 不给。 */
  cloakGateway?(): CloakGatewayAddress | null;
  /** wave 2 · 对端证明（缺省 peer.ts `verifyPeer`）：不过 ⇒ 抛。 */
  verifyPeer?(url: string, pinnedKey: string): Promise<string>;
}

/** 控制面回的 HTTP 状态（升级被拒：wires.ts 的 UpgradeRefused；引导被拒：bootstrapMachine）；别的错误 ⇒ null。 */
function refusedStatus(err: unknown): number | null {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

/** 引导请求的期限：控制机就在同一子网，10 s 还没回 = 此刻连不上，退避重试。 */
const BOOTSTRAP_TIMEOUT_MS = 10_000;

/**
 * 首次引导（D23）：`ws://<控制机>:<端口>/agent` → `POST http://<控制机>:<端口>/agent/bootstrap { bootstrapKey, host, machine? }` ⇒ `{ machine:{id, token} }`。
 * 引导密钥错 / 用过 / 过期 ⇒ 401；密钥属于别的机器（与 `machine` = GENKIAI_AGENT_MACHINE 不符）⇒ 409，控制面不花密钥、不换谁的 token；
 * 控制面自己读不了机器表 ⇒ 503；回执形状不对 ⇒ 抛（引导失败，退避重试）。不跟跳转（307 / 308 会让 fetch 把带着密钥的正文重发给 Location）、回执正文有界（peer.ts）。
 */
async function bootstrapMachine(url: string, bootstrapKey: string, host: { hostname: string; arch: string }, machine: string | null): Promise<MachineCredential> {
  const target = new URL(AGENT_BOOTSTRAP_PATH, url.replace(/^ws:/, "http:"));
  const res = await fetch(target, { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify({ bootstrapKey, host, ...(machine ? { machine } : {}) }), signal: AbortSignal.timeout(BOOTSTRAP_TIMEOUT_MS) });
  const body = await replyJson(res, "bootstrap reply");
  if (res.status !== 200) throw Object.assign(new Error(`bootstrap refused: HTTP ${res.status}`), { status: res.status });
  const cred = bootstrapReplyOf(body);
  if (!cred) throw new Error("bootstrap reply is malformed");
  return cred;
}

const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

export class Agent {
  /**
   * 此刻的链路：拨通那一拍起就是它（hello 还在路上也算），关了就 null。**只有它关掉才算断线**（通道的 linkDown 只为它发）：更早的那条
   * 迟到的关、hello 被拒后本地关的，通道早就不认它们 —— 从前一条 hello 被 EBUSY 拒了没关，等它后来真断，会把新链路上的会话 / 隧道 / watch 全撤掉。
   */
  private link: FrameLink | null = null;
  private stopped = false;
  private backoff = BACKOFF_MIN_MS;
  /** 上一次拨号被 401 拒（这枚 token 控制面不认了）：下一轮先拿引导密钥换一枚（还有的话）；换不成照旧拿手里的 token 拨。 */
  private rebootstrap = false;
  /** 引导换来、却没落成盘的身份（machine.json 写失败）：密钥已花掉，只能攥着它每轮重写 —— 落盘之前不拿它拨号（token 只在盘上才算数）。 */
  private unsaved: MachineCredential | null = null;
  /** hello.conn：本进程起来的时刻与第几次拨号（Studio 只让更新的连接顶替旧的，PROTOCOL §3）。 */
  private readonly boot = Date.now();
  private seq = 0;

  constructor(
    private readonly config: AgentConfig,
    private readonly channels: readonly Channel[],
    private readonly deps: AgentDeps,
    private readonly log: Logger,
  ) {}

  /**
   * 跑到 `stop()` 为止，永不放弃。退避只有一条规则：一条**稳定过**的链路（活过最短退避 1 s）断了 ⇒ 立刻重拨、退避归位；
   * 连不上、或连上了很快又断（Studio 一 welcome 就关、转发口接了又掉）⇒ 等当前退避再拨、退避翻倍（1 s → 2 s → … → 30 s）——
   * 否则「连上即断」会拨成每秒上万次的死循环（3-1 实测：链路被一直顶掉的 2.5 s 里拨了五万多次）。
   */
  async run(): Promise<void> {
    while (!this.stopped) {
      let closed!: () => void;
      const gone = new Promise<void>((r) => {
        closed = r;
      });
      let why: string;
      try {
        await this.connectOnce(closed);
        const upAt = Date.now();
        await gone;
        if (Date.now() - upAt >= BACKOFF_MIN_MS) {
          this.backoff = BACKOFF_MIN_MS;
          continue;
        }
        why = `link dropped ${Date.now() - upAt}ms after it came up`;
      } catch (err) {
        // 配置错（带 exitCode：GENKIAI_AGENT_MACHINE 与身份不符）不是「连不上」：不退避重试，整个进程退出让托管方看到那句话
        if (typeof (err as { exitCode?: unknown } | null)?.exitCode === "number") throw err;
        why = `connect failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (this.stopped) return;
      this.log.warn("agent link retry", { why, retryInMs: this.backoff });
      await this.deps.sleep(this.backoff);
      this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    }
  }

  stop(reason = "stopped"): void {
    this.stopped = true;
    this.link?.close(reason);
  }

  /** T347 · 收摊的第一步：不再重拨，链路先留着（main.ts 还要在上面发 `machine.bye`、等回执）。之后照常调 `stop`。 */
  quiesce(): void {
    this.stopped = true;
  }

  /**
   * 远程形态的机器身份 —— **文件就是事实**（与控制面的机器表同一纪律）：每次拨号现读 `machine.json`，运维重新开通、换了文件不必重启接入端。
   * 没有（首次开机）或上一轮拨号被 401 拒（token 不认了）⇒ 拿引导密钥换一枚、写回文件。换不成：密钥被 401 拒 = 用过 / 过期 / 错了，这枚永远
   * 换不来了，忘掉它；别的失败（连不上、控制面 503）下一轮再试；手里有 token 就仍拿它拨 —— token 只被成功的引导替换，从不因一次 401 丢掉
   *（控制面自己读不了机器表回的是 503，从前一次 401 就把 token 扔了、之后每轮只会引导）。
   * 贴错密钥（3-6 review）：请求带上 GENKIAI_AGENT_MACHINE，控制面在花掉密钥之前就按它拒（409：密钥仍属于它真正的主人、那台机器的 token 与活链路不动）
   * ⇒ 这里退 EX_CONFIG 不拨号、密钥不忘（它不是坏的，是贴错了地方）；老控制面不认这个字段时照旧换回来再核（同一个判据 assertExpectedMachine）。
   * 5-2 review：身份不符（EX_CONFIG）一律原样抛出进程，不当成「引导失败、拿文件里的拨」；换来的 token 落不成盘 ⇒ 这一轮不拨号（`unsaved` 攥着、下一轮重写）。
   */
  private async credential(host: { hostname: string; arch: string }): Promise<MachineCredential> {
    let machine = readMachineFile(this.config.dir);
    if (machine) assertExpectedMachine(this.config, machine.id);
    if (this.unsaved) machine = this.persist(this.unsaved);
    else if ((!machine || this.rebootstrap) && this.config.bootstrapKey) machine = (await this.bootstrap(host, machine)) ?? machine;
    if (!machine) throw new Error("no machine token (machine.json) and no bootstrap key (GENKIAI_AGENT_BOOTSTRAP_KEY)");
    this.config.machineId = machine.id;
    return machine;
  }

  /** 拿引导密钥换一枚身份：成 ⇒ 核身份、落盘，回新身份；非致命的失败（连不上 / 503 / 401）⇒ null（有文件就拿文件里的拨）。 */
  private async bootstrap(host: { hostname: string; arch: string }, onFile: MachineCredential | null): Promise<MachineCredential | null> {
    let fresh: MachineCredential;
    try {
      fresh = await (this.deps.bootstrap ?? bootstrapMachine)(this.config.url, this.config.bootstrapKey!, host, this.config.expectedMachineId ?? null);
    } catch (err) {
      if (refusedStatus(err) === 409) {
        throw Object.assign(new Error(`machine identity mismatch: the control plane says this bootstrap key was issued for another machine, not GENKIAI_AGENT_MACHINE=${this.config.expectedMachineId} — wrong bootstrap key pasted into this agent.env (the key was not spent)`), { exitCode: EX_CONFIG });
      }
      if (refusedStatus(err) === 401) {
        this.config.bootstrapKey = null;
        this.log.warn("bootstrap key rejected by the control plane (401): spent, expired or wrong — forgetting it", { machineOnFile: onFile?.id ?? null });
      }
      if (!onFile) throw err;
      this.log.warn("bootstrap failed; dialing with the machine token on file", { machineId: onFile.id, err: err instanceof Error ? err.message : String(err) });
      return null;
    }
    // 贴错了密钥而控制面没按 machine 拒（老控制面）：不落文件、不拨号 —— 退 EX_CONFIG，pm2 的日志里就是这一句
    assertExpectedMachine(this.config, fresh.id);
    this.config.bootstrapKey = null;
    this.rebootstrap = false;
    this.log.info("bootstrapped", { machineId: fresh.id });
    return this.persist(fresh);
  }

  /** 身份落盘（machine.json）：写不成 ⇒ 攥着、抛（这一轮按连不上退避，下一轮先重写它）—— 盘上没有的 token 不拿去拨号。 */
  private persist(machine: MachineCredential): MachineCredential {
    try {
      writeMachineFile(this.config.dir, machine);
    } catch (err) {
      this.unsaved = machine;
      this.log.error("machine.json could not be written; not dialing with a token that is not on disk (will retry)", { machineId: machine.id, err: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    this.unsaved = null;
    return machine;
  }

  /**
   * 每个 await 之后都再看一眼 `stopped`（5-2 review）：换本体时旧本体 `stop()` 了，还在路上的这一轮不许接着拨号 / 完成 hello ——
   * 否则旧本体会顶着旧戳再登记一条链路（与新本体抢同一台机器）。
   */
  private async connectOnce(onClosed: () => void): Promise<void> {
    const host: HostInfo = { hostname: hostname(), arch: arch(), publicIp: await this.deps.publicIp() };
    this.assertRunning();
    const remote = !this.config.url.startsWith("unix:");
    if (remote) await this.provePeer();
    this.assertRunning();
    const machine = remote ? await this.credential({ hostname: host.hostname, arch: host.arch }) : null;
    this.assertRunning();
    let wire: Wire;
    try {
      wire = await this.deps.dial(this.config.url, machine?.token ?? null);
    } catch (err) {
      // 401 = 这枚 token 控制面不认了（被收回 / 机器表重建）：token 不丢，下一轮先引导换新（有密钥的话，见 credential）
      this.rebootstrap = refusedStatus(err) === 401;
      throw err;
    }
    if (this.stopped) {
      wire.close();
      this.assertRunning();
    }
    this.rebootstrap = false;
    const link = new FrameLink(
      wire,
      {
        request: (t, id, frame) => this.dispatchRequest(link, t, id, frame),
        notify: (t, frame) => this.dispatchNotify(link, t, frame),
        close: (reason) => {
          if (this.link !== link) return; // 不是此刻的链路：通道早已不认它（见 link 的注释）
          this.link = null;
          // T290 · 本机计划停机：Studio 侧的 kill intent 与 agent link down 已记下同一件事
          const routine = linkEventLevel(this.config.url, this.stopped) === "debug";
          this.log[routine ? "debug" : "info"]("link down", { reason });
          for (const c of this.channels) c.linkDown?.(reason, routine);
          onClosed();
        },
        badFrame: (error) => this.log.warn("bad frame", { error }),
      },
      { side: "a", closedCode: "ECTRLGONE", heartbeat: this.config.heartbeatMs },
    );
    this.link = link;
    let welcome: Record<string, unknown>;
    try {
      welcome = await link.request("hello", {
        v: AGENT_PROTOCOL_VERSION,
        machine: { id: this.config.machineId },
        conn: { boot: this.boot, seq: ++this.seq },
        agent: { version: this.config.version, capabilities: this.channels.flatMap((c) => [...c.capabilities]), ...(this.config.build ?? {}) },
        // roots 只进 hello：Studio 按它拼给这台机器上的进程的路径（1-8）；包目录 / node 同理（2-7：席位侧工具的路径）；
        // 隔离开关也只进 hello（3-6）：隔离是这台机器的事实，Studio 拿它对拍自己的 STUDIO_UID_ISOLATION，不符就拒（ECONFIG）
        host: { ...host, isolation: this.config.isolation, roots: hostRootsOf(this.config.roots), ...packageHostOf(this.config.pkg), ...cloakGatewayHostOf(this.deps.cloakGateway?.() ?? null) },
        sessions: this.channels.flatMap((c) => c.sessions?.() ?? []),
      });
    } catch (err) {
      // hello 被拒（EBUSY / EAUTH / EVERSION / ECONFIG）、超时、半路断：这条链路就此收掉 —— 留着它，它以后真断时会被当成活链路断了。
      // 被拒的带上码：工作机上的日志一眼对得上 PROTOCOL §2 的码表（ECONFIG = 两端隔离开关不符，改配置、不是等它自己好）
      const code = err instanceof LinkError ? `${err.code}: ` : "";
      link.close(`hello failed: ${code}${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    if (this.stopped) {
      link.close("agent stopped");
      this.assertRunning();
    }
    this.log[linkEventLevel(this.config.url, true)]("link up", { studio: (welcome["studio"] as { version: string }).version });
    for (const c of this.channels) c.linkUp?.(link, welcome);
  }

  /**
   * wave 2 · 这一轮的对端证明（文件头）：没钉公钥 ⇒ 抛「不拨号」→ `verifyPeer` 不过 ⇒ 抛。
   * 结果都进日志（地址与原因，没有密钥）：失败那一句由 run() 的重试行带出。
   */
  private async provePeer(): Promise<void> {
    const pinnedKey = this.config.signingKey;
    if (!pinnedKey) throw new Error("no signing key is pinned (GENKIAI_AGENT_SIGNING_KEY in agent.env) — not dialing: the control plane cannot be verified before the machine token or bootstrap key would be sent (client/scripts/host/CONTROL-MACHINE.md)");
    const listen = await (this.deps.verifyPeer ?? verifyPeer)(this.config.url, pinnedKey);
    this.log.info("peer proven", { listen });
  }

  private assertRunning(): void {
    if (this.stopped) throw new Error("agent stopped");
  }

  private channelFor(t: string): Channel | null {
    const prefix = t.slice(0, t.indexOf("."));
    return this.channels.find((c) => c.prefix === prefix) ?? null;
  }

  private async dispatchRequest(link: FrameLink, t: string, id: string, frame: Record<string, unknown>): Promise<void> {
    const ch = this.channelFor(t);
    if (!ch?.request) {
      link.fail(id, "EBADFRAME", `no channel handles ${t}`);
      return;
    }
    try {
      await ch.request(t, id, frame, link);
    } catch (err) {
      const code = err instanceof LinkError ? err.code : (err as { code?: string }).code ?? "EINTERNAL";
      link.fail(id, code, err instanceof Error ? err.message : String(err));
    }
  }

  private dispatchNotify(link: FrameLink, t: string, frame: Record<string, unknown>): void {
    const ch = this.channelFor(t);
    if (!ch?.notify) {
      this.log.warn("unhandled notify", { t });
      return;
    }
    try {
      ch.notify(t, frame, link);
    } catch (err) {
      this.log.error("notify handler threw", { t, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
