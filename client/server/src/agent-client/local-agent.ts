/**
 * 起本机接入端（母舰 / 开发态 / 冒烟，D15）：接入端包的本体 `client/agent/dist/genkiai-agent.js`（2-7：esbuild 单文件，与发到工作机上的是
 * 同一个文件）作为 Studio 的子进程，拨 `<dataDir>/agent.sock`（冒烟的回环远程模式：拨 `ws://127.0.0.1:<端口>/agent`，带一枚引导密钥，3-1）。
 * 接入端是**另一个进程**，Studio 只经协议与它说话（MODULES §6 ③）—— 这里只 spawn 它的发布产物，不 import 它的任何源码。
 * studio.ts 经 `agent-client/boot.ts` 在启动时调用（`STUDIO_AGENT_SPAWN=0` 的生产主机改由 pm2 / systemd 托管接入端）。
 *
 * 同生共死：接入端自己「断线永远重连」（PROTOCOL §1），Studio 被 SIGKILL / 崩掉时它不会知道父进程没了 —— 留下来的孤儿会一直拨一个
 * 已经不在的 socket，下一个 Studio 再起一个新的，两个都自称 `local`，互相顶替没完没了。所以不直接跑 main.js，而是经一小段
 * 启动器：stdin 接一根 Studio 攥着写端的管道，读到 EOF（父进程无论怎么死，内核都会关掉它）就给自己发 SIGTERM，走接入端
 * 自己的优雅退出。启动器只 `import()` 发布产物，与直接 `node main.js` 是同一份代码。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AGENT_PACKAGE_LAYOUT, HOST_ROOT_SPEC, type HostRootName } from "@genkiai-studio/shared/agent-protocol";
import { confirmKillIntent, noteKillIntent } from "../kill-intent.js";
import { createLogger } from "../log.js";

const log = createLogger("local-agent");

/**
 * 发布树里接入端本体：`client/server/{src,dist}/agent-client/` 往上三级是 `client/`，再按共享的包布局（AGENT_PACKAGE_LAYOUT.entry）。
 * 不再起 tsc 直出的 `dist/main.js`：那是一棵要 node_modules 才跑得起来的模块树，工作机上没有；母舰起的必须与工作机上的是同一个文件。
 */
export const LOCAL_AGENT_ENTRY = fileURLToPath(new URL(`../../../agent/${AGENT_PACKAGE_LAYOUT.entry}`, import.meta.url));
/** stop() 先 SIGTERM（接入端关链路自退），过了宽限还在就 SIGKILL。 */
const STOP_GRACE_MS = 3_000;
/**
 * 启动器（`node --input-type=module -e LAUNCHER <entry>`）：stdin 断了就走接入端自己的 SIGTERM 收尾（它的处理器还没装上 = 还在
 * 启动，直接退）。emit 的第二个参数给 `stdin_eof`（真信号那里是信号的编号）：接入端据此自报「起它的 Studio 没了」而不是「收到 SIGTERM」
 *（client/agent/src/main.ts `onTerm`，T347）。argv[1] 换成入口的真实路径 —— 本体只在 `import.meta.url` 与 argv[1] 相同时才跑 main()，而 ESM 加载器会把
 * 符号链接解开（发布树常经 `current` 链接）。解开之后本体按自己的位置报 `hello.host.agentDir`（真实路径，与 Studio 的 serverRoot 同一种）。
 */
const LAUNCHER = [
  'import { realpathSync } from "node:fs";',
  'import { pathToFileURL } from "node:url";',
  'const bye = () => (process.listenerCount("SIGTERM") > 0 ? process.emit("SIGTERM", "SIGTERM", "stdin_eof") : process.exit(0));',
  'process.stdin.on("end", bye);',
  'process.stdin.on("error", bye);',
  "process.stdin.resume();",
  "process.argv[1] = realpathSync(process.argv[1]);",
  "await import(pathToFileURL(process.argv[1]).href);",
].join("\n");

/**
 * 本机接入端的根（1-5 review minor 13：Studio 路由表里叫得出名字的**每一种**根都显式交过去 —— `units/fs.ts` 的 `agentRootsOf` 从同一张
 * 表推；不给 / null 的键 ⇒ 接入端按 GENKIAI_TENANT_ROOT 的标准布局推或不配 ⇒ ENXIO）。键 = `hello.host.roots` 的根名，键 → 环境变量是共享的
 * `HOST_ROOT_SPEC`（与 client/agent/src/config.ts 的 loadConfig 同一张表）。
 */
export type LocalAgentRoots = Partial<Record<HostRootName, string | null>>;

export interface LocalAgentOptions {
  /** 拨哪（`GENKIAI_AGENT_URL`）：`unix:<dataDir>/agent.sock`，或回环远程模式的 `ws://127.0.0.1:<端口>/agent`。 */
  url: string;
  /** 回环远程模式：还没有 machine.json 时拿它换机器 token（`GENKIAI_AGENT_BOOTSTRAP_KEY`；接入端不把 `GENKIAI_AGENT_*` 交给任何子进程）。 */
  bootstrapKey?: string;
  /** 回环远程模式：这个槽位的签名公钥（`GENKIAI_AGENT_SIGNING_KEY`，wave 2：接入端拿它核对端证明）。 */
  signingKey?: string;
  /** 接入端状态目录（machine.json 等）。 */
  agentDir: string;
  /**
   * Studio 的数据目录（cfg.dataDir）⇒ 接入端的 `STUDIO_DATA_DIR`：旧注册表一次性迁移的来源目录、附件分区根（<它>/uploads）都读这一行。
   * 显式交、不靠继承：母舰的 Studio 用缺省 dataDir、自己环境里没有这个键，不交接入端就落到工作机的缺省 /opt/genkiai-studio/data。
   */
  dataDir: string;
  /** 接入端的基础环境（缺省继承 Studio 的）；URL / 目录 / 数据目录 / 根由这里覆盖。 */
  env?: NodeJS.ProcessEnv;
  /** 接入端的根（母舰：与 Studio 路由表里的每一个根一致，studio.ts 经 `agentRootsOf` 给）。 */
  roots?: LocalAgentRoots;
  /** 换入口（冒烟用）。 */
  entry?: string;
  /** T318 · 这是开机那一只（boot.ts 第一次起）：`local agent spawned` 是 stage，pid 并进 `gateway started.agent`。崩溃后重起的不带 ⇒ event（info）。 */
  bootSpawn?: boolean;
}

/** T318 · 我方收摊时这只接入端怎么退的（并进 `shutdown complete.agent`）：`stopMs` = 发 SIGTERM 到进程退出。 */
export interface LocalAgentStopFacts {
  pid: number | null;
  code: number | null;
  signal: NodeJS.Signals | null;
  stopMs: number;
}

export interface LocalAgentHandle {
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  /** 进程退出（任何原因）。 */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** 收摊（SIGTERM → 宽限 → SIGKILL）；早已退出 ⇒ null。 */
  stop(): Promise<LocalAgentStopFacts | null>;
}

export function rootsEnv(roots: LocalAgentRoots | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, { env }] of Object.entries(HOST_ROOT_SPEC) as Array<[HostRootName, (typeof HOST_ROOT_SPEC)[HostRootName]]>) {
    const v = roots?.[name];
    if (v) out[env] = v;
  }
  return out;
}

export function spawnLocalAgent(opts: LocalAgentOptions): LocalAgentHandle {
  const entry = opts.entry ?? LOCAL_AGENT_ENTRY;
  const env: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
    GENKIAI_AGENT_URL: opts.url,
    GENKIAI_AGENT_DIR: opts.agentDir,
    STUDIO_DATA_DIR: opts.dataDir,
    ...(opts.bootstrapKey ? { GENKIAI_AGENT_BOOTSTRAP_KEY: opts.bootstrapKey } : {}),
    ...(opts.signingKey ? { GENKIAI_AGENT_SIGNING_KEY: opts.signingKey } : {}),
    ...rootsEnv(opts.roots),
  };
  // stdin = 同生共死的那根管道（见文件头）；stdout / stderr 各自并进 Studio 自己的同名流 —— 接入端日志（一行一条 JSON）按级别分流：
  // debug / info 走 stdout（pm2-out），warn 以上才走 stderr（pm2-err）。stdout 若在这里丢掉，接入端会把 info 退回 stderr（它的 log.ts）、pm2-err 又被灌满
  const child = spawn(process.execPath, ["--input-type=module", "-e", LAUNCHER, entry], { env, stdio: ["pipe", "inherit", "inherit"] });
  // 写端一个字节都不写，只攥着；接入端先死时这根管道 EPIPE，吞掉。引用都放掉：Studio 的去留不由它决定（进程内工具用完即退）
  child.stdin?.on("error", () => {});
  (child.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null)?.unref?.();
  child.unref();
  // T318 · 这只接入端进程的一段（span `local agent`）：`local agent spawned` 起，`local agent exited` 收（起不来 ⇒ `local agent failed to start`）。
  // 局部判据 `stopping`：stop() 发起了 ⇒ 这次退出是我方收摊 —— 终局行 fold:true（落 debug），它的事实由 `shutdown complete.agent` 承载
  // （stop() 的回执经 boot.ts 的 AgentPlane / stopAgentPlane 带过去：关停段在 studio.ts、够不着这里，所以没有 parent）；
  // 其余退出（崩溃 / 外人杀 / Studio 关停途中它自己先退）照旧 info；崩溃与外人杀 boot.ts 另有 WARN，先退的事实在 `shutdown complete.agentEarlyExit`（T347）。没有身份字段：三行的字段集合各不相同，逐格写在写点上。
  const span = log.span("local agent");
  let stopping = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      span.end("local agent exited", { pid: child.pid ?? null, code, signal }, { fold: stopping });
      resolve({ code, signal });
    });
    child.once("error", (err) => {
      // 根本没起来（没有 pid）⇒ 不会再有 exit 事件：这一行就是这一段的终局行（ERROR）；起来之后的 error（发信号失败之类）只是在途的一行，段等 exit 收
      if (child.pid === undefined) span.end("local agent failed to start", { entry, err: err.message }, { level: "error" });
      else log.error("local agent failed to start", { entry, err: err.message });
      resolve({ code: null, signal: null });
    });
  });
  // 开机那一只（`bootSpawn`）是开机段的流水 ⇒ stage；崩溃后重起的 ⇒ event
  span[opts.bootSpawn === true ? "stage" : "event"]("local agent spawned", { pid: child.pid ?? null, entry });
  return {
    child,
    pid: child.pid,
    exited,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return null;
      stopping = true;
      const at = Date.now();
      // T191：发信号之前留痕（接入端不是席位会话，但「我方杀的」同样要读得出来）。T318：SIGTERM 那一刀是常态（routine），宽限后补的 SIGKILL 不是
      const signal = (sig: NodeJS.Signals, why: string, routine: boolean) => {
        const h = noteKillIntent({ source: "local_agent_stop", reason: why, pids: child.pid ? [child.pid] : [], ...(routine ? { routine } : {}) }, sig);
        confirmKillIntent(h, child.kill(sig));
      };
      signal("SIGTERM", "studio stopping", true);
      const timer = setTimeout(() => signal("SIGKILL", `local agent still alive ${STOP_GRACE_MS}ms after SIGTERM`, false), STOP_GRACE_MS);
      const { code, signal: exitSignal } = await exited;
      clearTimeout(timer);
      return { pid: child.pid ?? null, code, signal: exitSignal, stopMs: Date.now() - at };
    },
  };
}
