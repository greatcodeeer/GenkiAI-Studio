/**
 * T178 · 闸宿主化（2026-08-26 Meng 拍板①「解决才是王道」批次）。
 *
 * 从前闸的**管线执行**由引擎模型代劳：review 轮先跑 prefetch|cli 再复核。这一层前置段每 pass 烧 3–8 分钟
 * 引擎时间，而且把「独立 reviewer 的报数」放在模型转述之后 —— `verify-scripts.ts` 头注自认的
 * 「模型说过就是过」在闸的另一半。这里把管线搬回宿主：
 *
 * - **review 是唯一的闸**（2026-10-25 · 独立 grader 相位退役，验收核对并进 review）：宿主把条目的立项原文
 *   （`ReviewAcceptance`：title + detail，组作业逐成员）并进 prefetch 的 JSON 一起交给 cli.mjs 的 stdin，reviewer 的第 4 条 lens
 *   对着它核每一条验收有没有做、有没有证据、证据问的是不是那句话（三种 fail 都是 major）；不造反例。
 * - **review**：宿主自己跑 `prefetch.mjs | cli.mjs --depth=<档位>`（T320：档位随本组的风险档 —— low quick / medium standard /
 *   high thorough + `--angle=security` + protego 只读扫描；standard 起 primary reviewer + 一轮独立 refuter 逐条投票）。refuter 判 REFUTED 的 finding 在这里就从 `findings` 里拿掉（另放 `refuted`，编排器记一条
 *   runLog），不进零 finding 判定、不进 major 计数、不进修复 prompt 的结构化清单（那里单列为 informational）；UNVERIFIED / PLAUSIBLE / CONFIRMED /
 *   没有 verdict 的照留。过滤后 0 finding（机器块完好、覆盖完整）⇒ 宿主**机械写 AUDIT.md**（继承上一份
 *   裁定半区 + 追加一行全绿记录 —— 覆盖式清账会让 standing-adjudication 账本蒸发、"同条 finding 复报
 *   18 轮"复燃，所以继承是判据不是修辞）并跳过引擎轮；T320 · 只剩 minor（无 critical / major）⇒ 同样机械写入，minor 逐条记进裁定半区的 `## Carry-over`；
 *   有 critical / major ⇒ 引擎轮从 SKILL.md Step 3（复核）起步。
 *
 * **可用性 fail-open 到旧行为**：skills 目录不存在（租户 host 从 S3 源包起建、不带 skills/）、
 * spawn 失败、输出解析不动 —— 一律返回 null，编排器为该 pass 回退 legacy 模型自跑路径。
 * 闸从不因宿主化而变松：回退面唯一的行为差异是"谁去跑管线"。
 *
 * mock 引擎实例（冒烟/开发）不接线本模块（main.ts 只在真引擎下构造）——闸冒烟的隔离实例
 * 绝不能真的去 spawn codex。
 */
import type { KillIntent } from "../kill-intent.js";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { workMachineRemote } from "../agent-client/boot.js";
import { linkOutcomeOf, type LinkOutcome } from "../agent-client/child.js";
import { HeadTailBuffer } from "../cli-exit.js";
import { signalOfExit } from "../engine/exit-incident.js";
import { killTenant, tenantSpawn, type TenantChild, type TenantCtx } from "../engine/exec.js";
import { platformCfgRoot, seatMachinePath } from "../engine/seat-files.js";
import { platformKeySecrets } from "../model-config.js";
import { reviewModelEnvironment, reviewModelSecrets } from "../project-settings.js";
import { GitCommandError, gitExec } from "../git-exec.js";
import { seatUserFor } from "../units/identity.js";
import { createLogger } from "../log.js";
import { unitFsFor, unitHomeBase, unitTmpDirFor, type UnitFs } from "../units/fs.js";
import { HOST_REPORT_CAP } from "./templates.js";
import type { HostAuditShas } from "./verify-evidence.js";
import { parseUnitName } from "@genkiai-studio/shared/agent-protocol";
import type { RunGateCheckpoint } from "@genkiai-studio/shared/types";

const log = createLogger("gate-host");

/** 单条宿主管线跑动的墙钟上限（每次 spawn 各算一份）。standard review 的 refuter 与 thorough 的角度 pass 都在 cli 的
 *  同一趟里，共用这一份预算；45 分钟还没回来就当失败（review 回退 legacy 模型自跑路径）。
 *
 *  **写死，刻意不读环境变量**（照 `verify-scripts.ts` 的同款纪律）：能被环境改软的超时
 *  等于没有超时。冒烟要压小预算只能走 `createGateHost({ timeoutMs })` 这条**显式参数**口
 *  ——它进不了产品路径，产品那边一个字都不传。 */
export const HOST_GATE_TIMEOUT_MS = 45 * 60_000;

/** 交给 reviewer 的立项原文（随 prefetch JSON 的 `acceptance` 键进 cli.mjs 的 stdin）：单成员 = 条目本身；组作业 = 组身份 + 逐成员原文。
 *  这是 reviewer 比 PLAN.md 多拿到的唯一输入 —— PLAN 的验收框是实现者自己写的，filing 时落库的 title + detail 实现者改不了。 */
export interface ReviewAcceptance {
  /** 单成员 = itemId；组作业 = groupId。 */
  id: string;
  title: string;
  detail: string;
  /** 组作业逐个成员的原文（单成员缺席）。 */
  members?: Array<{ id: string; title: string; detail: string }>;
}

export interface HostReviewFinding {
  severity: string;
  title: string;
  file: string;
  line: number;
  lens: string;
  evidence: string;
  problem: string;
  fix: string;
  /** refuter 的投票（`--depth=standard`）：CONFIRMED / PLAUSIBLE / REFUTED / UNVERIFIED；缺席 = 没被投票。 */
  verdict?: string;
  refuterNote?: string;
}

/** T320 · review cli 的档位（`--depth=`）：编排器按风险档选（low quick / medium standard / high thorough）。 */
export type HostReviewDepth = "quick" | "standard" | "thorough";

/** T320 (D) · 安全角度的只读扫描（protego）结果：`ran` = 扫描跑完且输出可解析；`highCount` = 本组改动里的 high 级命中数
 *  （已各合成一条 `protego:` major 进 `findings`）；`report` = 给 runLog / prompt 的摘要（**不含**扫描器的证据摘录 —— 那里可能就是密钥本身）。 */
export interface HostSecurityScan {
  ran: boolean;
  highCount: number;
  report: string;
}

export interface HostReviewOutcome {
  ok: boolean;
  error: string | null;
  /** null = 机器块缺失/损坏（prose 是唯一载体，不能当零 finding）。refuter 判 REFUTED 的已拿掉（见 `refuted`）。 */
  findings: HostReviewFinding[] | null;
  /** refuter 判 REFUTED、从 `findings` 里拿掉的那些（不计数、不进清洁判定；修复 prompt 单列为 informational 段；编排器记一条 runLog）。缺席 = 没有。 */
  refuted?: HostReviewFinding[];
  /** 机器输出缺失/损坏或有条目被丢弃；prose 必须复核，不许按零发现处理。 */
  dropped: boolean;
  /** Only an explicit complete declaration permits a mechanical clean verdict. */
  coverageComplete: boolean;
  codexReport: string;
  reviewerModel?: string;
  reviewCount: number | null;
  topSha: string | null;
  /** T320 · 这一趟实际跑的档位（cli 报的 `depth`，缺席 = 请求的那一档）。 */
  depth?: HostReviewDepth;
  /** T320 (D) · securityAngle 时的 protego 扫描结果；没请求安全角度 ⇒ 缺席。 */
  security?: HostSecurityScan;
}

export function isCleanHostReview(outcome: HostReviewOutcome): boolean {
  return outcome.ok && outcome.coverageComplete === true &&
    outcome.findings !== null && outcome.findings.length === 0 && !outcome.dropped;
}

/** review cli 只出四档 severity（critical / major / minor / nit，别的标签在 cli 里就被丢弃、算 dropped）；这两档不挡闸。 */
const MINOR_SEVERITIES: ReadonlySet<string> = new Set(["minor", "nit"]);

/**
 * T320 (B2) · 「只剩 minor」的机械关闸判据：宿主管线成功、覆盖完整、机器块完好没有丢条目、至少一条 finding，且每一条都是 minor / nit
 *（REFUTED 的已在 `splitRefutedFindings` 拿掉；protego 合成的是 major）。认不出的 severity 不算 minor —— 照走引擎复核轮（fail closed）。
 */
export function isMinorOnlyHostReview(outcome: HostReviewOutcome): boolean {
  return outcome.ok && outcome.coverageComplete === true && outcome.findings !== null && outcome.findings.length > 0 && !outcome.dropped
    && outcome.findings.every((f) => MINOR_SEVERITIES.has(String(f?.severity ?? "").trim().toLowerCase()));
}

/** 宿主 reviewer 机器块里 major 及以上的条数（null = 机器块缺失 ⇒ 0，缺席不冒充）。 */
export function majorFindingCount(findings: readonly HostReviewFinding[] | null | undefined): number {
  if (!findings) return 0;
  return findings.filter((f) => /^(critical|major)$/i.test(String(f.severity ?? "").trim())).length;
}

function hasCompleteReviewCoverage(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const coverage = value as Record<string, unknown>;
  return coverage["complete"] === true && Array.isArray(coverage["uninspected"]) && coverage["uninspected"].length === 0;
}

export interface GateHost {
  /** null = 宿主管线不可用/失败 ⇒ 调用方回退 legacy 模型自跑路径。
   *  T320 (D) · `depth` ⇒ `--depth=<depth>`（缺席 = standard）；`securityAngle` ⇒ `--angle=security` + protego 只读扫描（命中只算 `securityScope`
   *  里的路径 = 本组改动；null = 范围取不到 ⇒ 全算）；`commonBugsPath` = 项目的 `ai-common-bugs.json`（`commonBugsPath()` 给的；null = 没有）⇒ `--common-bugs=<path>`。
   *  `acceptance` = 条目立项原文：并进 prefetch 的 JSON 作 `acceptance` 键交给 cli.mjs（reviewer 的验收 lens 读它）；缺席 / null ⇒ cli 退回只核 PLAN 的 `[x]`。 */
  review(args: { projectPath: string; projectId: string; fresh: boolean; baseSha?: string | null; depth: HostReviewDepth; securityAngle: boolean; commonBugsPath: string | null; securityScope?: readonly string[] | null; acceptance?: ReviewAcceptance | null; signal?: AbortSignal }): Promise<HostReviewOutcome | null>;
  /** T320 · 项目的 AI Common Bug Database：与引擎席提示词同一条规则（`<repoRoot>/data/ai-common-bugs.json`，engine/prompts.ts 的 dataDir），
   *  文件在才给路径，不在 / 这一侧碰不到（拆分形态的控制面路径）⇒ null。可选：冒烟的假 gateHost 不必实现。 */
  commonBugsPath?(args: { projectId: string }): Promise<string | null>;
  /** 全绿轮的机械 AUDIT.md 写入 + pathspec commit。失败不挡闸（闸由 reviewer 的 0 finding
   *  关上），但必须把失败如实带回去留痕。`shas` = 写之前读到的那份与写进去的那份的 sha256（写成功才有，commit 失败也带）：
   *  宿主据此认出「这次 AUDIT.md 的变化只是自己写的」，Verify 检查点换指纹（`restampAfterHostAudit`）。 */
  /** T320 (B2) · `carryOver` 非空 = 只剩 minor 的机械关闸：这些 finding 逐条写进裁定半区的 `## Carry-over`（与全绿行同一次写入、同一次 commit）。 */
  allGreenAudit(args: { projectPath: string; projectId: string; outcome: HostReviewOutcome; carryOver?: readonly HostReviewFinding[] }): Promise<{ ok: boolean; detail: string; shas?: HostAuditShas }>;
}

/**
 * 这一趟**是怎么结束的**（T187）。从前只有 `ok: boolean` —— 一个布尔盖住四种完全不同的
 * 死法，于是回落 WARN 里读者分不清「预算太小」与「真卡死」。
 * 2-5 · 加两个链路类别（`LinkOutcome`，判据在 agent-client/child.ts `linkOutcomeOf`）：起不来是因为工作机连不上、跑到一半链路断了、
 * 接入端等不到控制面把会话收掉了 —— 不是 reviewer 自己的结论（spawn_error / nonzero_exit / signal_exit 留给真起不来、真退了码）。
 */
export type RunOutcome = "ok" | "nonzero_exit" | "signal_exit" | "timeout" | "spawn_error" | "aborted" | LinkOutcome;

/**
 * **关闭事实**（T187）—— 三条回落 WARN 摊开的**同一份**。
 *
 * 这些事实一直就在 `runNode` 手上（起跑时刻、预算常量、定时器有没有开火、退出码、
 * 子进程输出），只是从前在 `settle()` 那一刻被丢弃，于是打印点无从写起：2026-08-27 那次
 * 事故要把 `phase enter …review` 与 WARN 两条日志手工相减（2709.75s）、再去源码里翻出
 * `45 * 60_000`，才敢说它是真跑满预算而不是卡死。
 *
 * **耗时只有这一把尺**：`t0` 取自 spawn 之前，`elapsedMs` 在 `settle()` 结算。打印点绝不
 * 自己再取一次时间——那是第二把尺，量出来的是"从结算到打印"，与真实跑动无关。
 */
export interface RunFacts extends Record<string, unknown> {
  outcome: RunOutcome;
  /** T208 · 与 kill-intent 行互查的关联键：kill 行带 pids=[pid]，WARN 行摊本 facts ——
   *  没有它，`elapsedMs ≪ timeoutMs 的 kill 挂着 timeout 的名`这类矛盾从日志对不上现场。 */
  pid: number | null;
  /** 真实跑动墙钟（spawn 前起表，settle 时结算）。 */
  elapsedMs: number;
  /** 当趟生效的预算。写进日志，读者不必去源码里找常量。 */
  timeoutMs: number;
  /** 进程退出码；被信号杀死时为 null。 */
  exitCode: number | null;
  /** 收到的信号名（review#1 F1）。`close` 事件的**第二个形参**——不绑它，外部 SIGTERM/SIGKILL
   *  就会被写成 `nonzero_exit` + `exitCode:null`，那正是这一格要答的"怎么死的"上撒的谎。
   *  取值走仓内共用件 `signalOfExit`，它顺带把「子进程自己把信号编码成 128+n 退出码」那一形
   *  也解开（catch 了 TERM 再 `exit(143)` 的 CLI 不该被读成普通非零退出）。没有信号时缺席。 */
  signalName?: string;
  /** 头尾双留的输出摘要（T160 `HeadTailBuffer` 先例：最有诊断力的一段在**头部**，
   *  失败尾音在尾部，中间省了多少如实标出）。没有输出时**缺席**而不是空串。 */
  stdoutTail?: string;
  stderrTail?: string;
}

interface RunResult {
  ok: boolean;
  /** **完整** stdout —— `parseJsonStdout` 要靠它解 JSON，不能换成只留头尾的摘要。 */
  stdout: string;
  stderr: string;
  facts: RunFacts;
}

/** 跑手的一个实参：字面量原样交；`{ path }` = Studio 视角的路径（项目目录 …），起进程之前经 `seatMachinePath` 换成工作机上的机器路径。 */
type RunArg = string | { path: string };

/**
 * 宿主闸的 node 跑手（review / prefetch）经接入端起：`cmd = node`（裸名：接入端用它自己的 node —— seat.ts planNode 的 `nodeBin`，
 * 控制面的 `process.execPath` 在工作机上没有意义），以谁的身份跑、要不要带 git 选项压制的 env（跑手与它起的 reviewer 自己在租户仓里 spawn git）
 * 都由接入端按 ctx 判（seat.ts planNode —— 从前的 seatNodeUser / seatNodeWrap / platformGitEnv）。`seatSide` 只用来选 cwd：以席位身份跑时平台的
 * cwd 席位未必进得去，落在跑手自己所在的目录（a+rX）。
 * 5-2 · 交给工作机的路径（跑手脚本、`{ path }` 实参、`pathEnv` 的值）在这里、起进程之前经 `seatMachinePath` 一处换好（cwd 由执行缝换）；
 * 换不出（接入端没报根 / 链路不在）与起不来同一个结局（`spawn_error` / 链路类别）。
 */
async function runNode(
  script: string,
  args: readonly RunArg[],
  opts: { cwd?: string; stdinData?: string; signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv; pathEnv?: Record<string, string>; ctx?: TenantCtx; seatSide?: string | null;
    /** 2026-10-25 · 指名放行到跑手的凭据（平台额度的网关 key）：单元身份的跑手 env 过接入端白名单会剥 `*_KEY`，只有这条通道到得了（audit #3） */
    secrets?: Record<string, string> | null } = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? HOST_GATE_TIMEOUT_MS;
  const ctx = opts.ctx ?? { projectId: null };
  const t0 = Date.now();
  const outTail = new HeadTailBuffer();
  const errTail = new HeadTailBuffer();
  const failed = (e: unknown): RunResult => {
    const line = `\n[spawn error] ${String(e)}`;
    errTail.push(line);
    return {
      ok: false,
      stdout: "",
      stderr: line,
      facts: { outcome: linkOutcomeOf(e) ?? "spawn_error", pid: null, elapsedMs: Date.now() - t0, timeoutMs, exitCode: null, ...(errTail.hasText ? { stderrTail: errTail.render() } : {}) },
    };
  };
  // T320 · 起之前就已喊停 ⇒ 不起进程（与起来后被 abort 同一个结局：`aborted`，没有 pid）
  if (opts.signal?.aborted) {
    return { ok: false, stdout: "", stderr: "", facts: { outcome: "aborted", pid: null, elapsedMs: Date.now() - t0, timeoutMs, exitCode: null } };
  }
  let child: TenantChild;
  try {
    const at = (p: string): string => seatMachinePath(ctx, p);
    const argv = [at(script), ...args.map((a) => (typeof a === "string" ? a : at(a.path)))];
    const pathEnv = Object.fromEntries(Object.entries(opts.pathEnv ?? {}).map(([k, p]) => [k, at(p)]));
    child = await tenantSpawn(ctx, "node", argv, {
      cwd: opts.cwd ?? (opts.seatSide ? dirname(script) : undefined),
      env: { ...(opts.env ?? process.env), ...pathEnv },
      stdio: [opts.stdinData === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: true,
    }, opts.secrets ?? undefined);
  } catch (e) {
    return failed(e);
  }
  return new Promise((done) => {
    let out = "";
    let err = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    /** 2-5 · 跑到一半链路断了（起来之后句柄的 error 只剩这一种）。 */
    let linkLost: LinkOutcome | null = null;
    const settle = (ok: boolean, exitCode: number | null, signal: NodeJS.Signals | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const { signalled, signalName } = signalOfExit(exitCode, signal);
      // 死法的判定顺序 = 因果顺序：先看是不是我们把它掐了（超时/abort，这两条我们自己知道，
      // 不必看信号），再看链路那一侧（2-5：连不上 / 接入端收掉了会话 —— 那时的信号是接入端发的），再看它是被**别人**的信号杀的，
      // 最后才轮到它自己怎么退的。
      const link = linkLost ?? linkOutcomeOf(child);
      const outcome: RunOutcome = timedOut
        ? "timeout"
        : aborted
          ? "aborted"
          : link
            ? link
            : signalled
              ? "signal_exit"
              : ok
                ? "ok"
                : "nonzero_exit";
      done({
        ok,
        stdout: out,
        stderr: err,
        facts: {
          outcome,
          pid: child.pid ?? null,
          elapsedMs: Date.now() - t0,
          timeoutMs,
          exitCode,
          ...(signalName ? { signalName } : {}),
          ...(outTail.hasText ? { stdoutTail: outTail.render() } : {}),
          ...(errTail.hasText ? { stderrTail: errTail.render() } : {}),
        },
      });
    };
    // T191 review#1 在 verify-scripts.ts 立的同款纪律：同一个 kill 既服务超时也服务 abort
    // （stop/pause），reason 写死"timed out"会在最需要说清楚的地方给出错误归因 ——
    // 2026-09-01 事后翻账时两次人工 stop 都被读成了超时。真实触发原因传进来。
    // T208 · source 跟着**触发形态**走（T195 探针三支取名的同族纪律）：`gate_host_timeout`
    // 只留给真跑满预算的 timer 支；caller 中止（stop/pause）自成名 —— 生产曾有两条
    // elapsed 1.68M/197K ≪ timeoutMs 2.7M 的 abort 杀挂着 timeout 的名，事后翻账全被读错。
    // detail 带 elapsedMs/timeoutMs（经 T206 的可选载荷，其他 source 行零变化），
    // 与 WARN 行（摊 facts，facts 含 pid）按 pid 互查。
    const kill = (kind: "timeout" | "abort", why: string) => {
      const intent: KillIntent = {
        source: kind === "timeout" ? "gate_host_timeout" : "gate_host_abort",
        reason: `gate host child killed: ${why}`,
        pids: child.pid ? [child.pid] : [],
        pgids: child.pid ? [child.pid] : [],
        detail: { elapsedMs: Date.now() - t0, timeoutMs },
      };
      // 整个进程组经接入端收（以谁的身份发由接入端定 —— 从前席位形态要 seatKillAs 经 sudo）
      killTenant(child, "SIGKILL", intent);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      err += "\n[gate-host] timed out";
      errTail.push("\n[gate-host] timed out");
      kill("timeout", `timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill("abort", "aborted by caller (stop/pause)");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    // T320 · 喊停落在 `await tenantSpawn` 那一段（监听还没装上）：已经 aborted 的 signal 不会再发 abort 事件 —— 不补这一刀，子进程会一直跑到预算用完
    if (opts.signal?.aborted) onAbort();
    // 完整串给解析、头尾摘要给日志：两者各取所需，谁都不许挤掉谁。
    child.stdout?.on("data", (d: Buffer) => {
      out += String(d);
      outTail.push(String(d));
    });
    child.stderr?.on("data", (d: Buffer) => {
      err += String(d);
      errTail.push(String(d));
    });
    child.on("error", (e) => {
      // 起来之后只剩链路断了这一种（EUNREACHABLE）：进程在接入端照跑，这边按「工作机连不上」收尾（2-5）
      err += `\n[agent error] ${String(e)}`;
      errTail.push(`\n[agent error] ${String(e)}`);
      linkLost = linkOutcomeOf(e);
      settle(false, null);
    });
    child.on("close", (code, signal) => settle(code === 0, code, signal));
    if (opts.stdinData !== undefined) {
      // 子进程早退（如 reviewer cli 起步就 exit）时管道断开会在 stdin 上抛 EPIPE：没有监听器就是进程级
      // 未捕获异常。这里只吞掉 —— 结局由 `close` 事件与退出码如实结算，stdin 写不进去不改死法。
      child.stdin!.on("error", () => {});
      child.stdin!.write(opts.stdinData);
      child.stdin!.end();
    }
  });
}

/** 两个 CLI 的 stdout 契约都是"单个 JSON 对象一行打出"。前面可能混有 stderr 泄进来的
 *  杂音行 —— 从最后一个以 `{` 起的行开始解，解不动整体再试全文。 */
function parseJsonStdout(stdout: string): Record<string, unknown> | null {
  const text = stdout.trim();
  if (!text) return null;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* keep scanning upward */
    }
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** **仅供冒烟**：直接驱动子进程跑手，取证 kill 形态取名与 facts.pid 互查（T208 rubric R2）。
 *  生产代码不许调它 —— 生产只经 createGateHost。 */
export function runGateChildForTest(
  script: string,
  args: readonly RunArg[],
  opts: { signal?: AbortSignal; timeoutMs?: number; stdinData?: string } = {},
): Promise<RunResult> {
  return runNode(script, args, opts);
}

/** refuter 的 REFUTED 票：这条 finding 不进零 finding 判定 / major 计数 / 修复 prompt 的结构化清单（那里只单列为 informational）。其余投票结果与没有投票的都留。 */
export function splitRefutedFindings(findings: readonly HostReviewFinding[] | null): { kept: HostReviewFinding[] | null; refuted: HostReviewFinding[] } {
  if (!findings) return { kept: null, refuted: [] };
  const isRefuted = (f: HostReviewFinding): boolean => typeof f?.verdict === "string" && f.verdict.trim().toUpperCase() === "REFUTED";
  return { kept: findings.filter((f) => !isRefuted(f)), refuted: findings.filter(isRefuted) };
}

/** 拼进 codexReport 的每段辅助 prose 的上限（refuter 的看法 4k）。 */
const AUX_PROSE_CAP = 6_000;
/**
 * T320 · 辅助 prose 的**总**预算。它放在 codexReport 的最前面（primary 原文在后），复核 prompt 对整份报告掐尾保头（templates `capReport`，
 * `HOST_REPORT_CAP` 20k）—— 总长压在帽之内，报告帽掐掉的就只会是 primary 的尾巴，辅助 pass 那些「只活在 prose 里」的发现每段都进 prompt
 *（段太长时在这里按预算压短，截断处点名「可能带别处没有的发现」）；留给两个标题、截断说明与 primary 开头的余量是 6k。
 * 段数多时按「短的先拿够、其余平分」压每段的上限。导出供冒烟直测。
 */
export const AUX_PROSE_TOTAL_CAP = HOST_REPORT_CAP - 6_000;
/** codexReport 里两段的标题：辅助 prose 在前、primary 原文在后（顺序就是预算的保证，见 `AUX_PROSE_TOTAL_CAP`）。 */
export const AUX_REPORT_HEADING = "## Auxiliary reviewer passes the host could not take mechanically";
export const PRIMARY_REPORT_HEADING = "## Primary reviewer report";
/** 截断说明点名「掐掉的部分可能带着别处没有的发现」：这些 pass 的机器块本来就坏了，prose 是唯一载体。 */
const AUX_CUT_NOTICE_RESERVE = 260;
const capAux = (text: string, cap = AUX_PROSE_CAP): string => (text.length <= cap
  ? text
  : `${text.slice(0, Math.max(0, cap - AUX_CUT_NOTICE_RESERVE))}\n\n…[truncated — this pass's report is ${text.length} chars; the cut part may describe findings that appear nowhere else — inspect the change scope for them yourself]`);
/** 一段辅助 prose：`head` 原样保留，`body` 按 `cap` 与总预算压（null = 只有一行说明）。 */
interface AuxSection { head: string; body: string | null; cap: number }
function fitAuxSections(sections: readonly AuxSection[]): string[] {
  const fixed = sections.reduce((n, s) => n + s.head.length + 4, 0);
  let budget = Math.max(0, AUX_PROSE_TOTAL_CAP - fixed);
  const bodies = sections.filter((s): s is AuxSection & { body: string } => s.body !== null);
  const want = (s: AuxSection & { body: string }): number => Math.min(s.body.length, s.cap);
  const given = new Map<AuxSection, number>();
  let left = bodies.length;
  for (const s of [...bodies].sort((a, b) => want(a) - want(b))) {
    const give = Math.min(want(s), Math.floor(budget / left));
    given.set(s, give);
    budget -= give;
    left -= 1;
  }
  return sections.map((s) => (s.body === null ? s.head : `${s.head}\n\n${capAux(s.body, given.get(s) ?? 0)}`));
}

/**
 * T320 · thorough / security 档的辅助 pass（角度 finder、gap sweep）与 refuter 投票有没有完整交卷（字段口径见 skills/review/cli.mjs 的结果对象）：
 * - 角度 / sweep 跑成了但机器块缺失或损坏（`angleReports[i].machineOk !== true`、`sweepMachineOk === false`），或机器块里有条目被丢弃
 *  （`droppedFindings.angles[i]` / `.sweep` > 0）⇒ 那些发现只活在这个 pass 的 prose 里，宿主的结构化清单里没有它们；
 * - refuter 被请求了（有 finding 或待判的 prose，cli 才起它）却没跑成 / 没吐判决（`refutation.ok !== true` 或 `verdicts == null`），
 *   或有 finding 却根本没有投票（`refutation: null`、档位不是 quick）；sweep 那一轮的 `sweepRefutation` 同样。
 * - 被请求的角度 pass 自己没跑成（`angleReports[i].ok !== true`，例如供应商拒答、进程失败）⇒ 这个角度这一轮没人审过（Bug qmx7p0qyp：
 *   `--angle=security` 的 security pass 被拒答，review 照样能机械关闸）。没有可判的 prose，只交一行标题：复核轮自己按这个角度看 diff。
 * 任一成立 ⇒ `damaged`：调用方置 `dropped`（不许机械关闸），`prose` 放在 primary 原文**前面**交引擎复核轮逐条判（总长受 `AUX_PROSE_TOTAL_CAP` 约束，
 * 复核 prompt 的报告帽掐尾时掐不到它）。
 * sweep 自己没跑成（cli 只在 `sweepReport` 里写一句 `(sweep pass failed: …)`、`sweepMachineOk` 为 null，与「没跑 sweep」同值）不在这里。导出供冒烟直测。
 */
export function auxiliaryReviewGaps(parsed: Record<string, unknown>): { damaged: boolean; prose: string[] } {
  const sections: AuxSection[] = [];
  let damaged = false;
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const dropped = obj(parsed["droppedFindings"]);
  const droppedAngles = Array.isArray(dropped?.["angles"]) ? (dropped!["angles"] as unknown[]) : [];
  const droppedSweep = typeof dropped?.["sweep"] === "number" ? (dropped["sweep"] as number) : 0;
  const refutation = obj(parsed["refutation"]);
  const sweepRefutation = obj(parsed["sweepRefutation"]);
  const incomplete = (r: Record<string, unknown> | null): string | null => {
    if (!r) return null;
    if (r["ok"] !== true) return `failed: ${carryText(str(r["error"]) || "no reason given", 200)}`;
    if (r["verdicts"] == null) return carryText(str(r["parseError"]) || "no parsable verdicts", 200);
    return null;
  };
  let angleProse = false;
  const angles = Array.isArray(parsed["angleReports"]) ? (parsed["angleReports"] as unknown[]) : [];
  angles.forEach((raw, i) => {
    const a = obj(raw);
    if (!a) return;
    if (a["ok"] !== true) {
      damaged = true;
      sections.push({ head: `### ${str(a["angle"]) || `angle #${i + 1}`} angle pass — did not run (${carryText(str(a["report"]) || "no reason given", 200)}); nothing was reviewed from this angle, check the diff for it yourself`, body: null, cap: 0 });
      return;
    }
    const lost = typeof droppedAngles[i] === "number" ? (droppedAngles[i] as number) : 0;
    if (a["machineOk"] === true && lost === 0) return;
    damaged = true;
    angleProse = true;
    const why = a["machineOk"] !== true ? "machine block missing or invalid" : `${lost} machine entr${lost === 1 ? "y" : "ies"} dropped`;
    sections.push({ head: `### ${str(a["angle"]) || `angle #${i + 1}`} angle pass — ${why} (its prose below is the only carrier of those findings)`, body: str(a["report"]) || "(no report text)", cap: AUX_PROSE_CAP });
  });
  const refuterGap = incomplete(refutation);
  const findingsCount = Array.isArray(parsed["findings"]) ? (parsed["findings"] as unknown[]).length : 0;
  const depth = parsed["depth"];
  if (refuterGap) {
    damaged = true;
    sections.push({ head: `### refuter vote — did not complete (${refuterGap}); every reviewer finding is UNVERIFIED, judge each yourself`, body: null, cap: 0 });
  } else if ("refutation" in parsed && parsed["refutation"] === null && findingsCount > 0 && (depth === "standard" || depth === "thorough")) {
    damaged = true;
    sections.push({ head: `### refuter vote — did not run although the reviewer reported ${findingsCount} finding(s) at depth ${depth}; every reviewer finding is unverified, judge each yourself`, body: null, cap: 0 });
  } else if (angleProse && refutation && str(refutation["report"])) {
    sections.push({ head: "### refuter's notes (it also judged the unparsed angle prose above; informational — verify yourself)", body: str(refutation["report"]), cap: 4_000 });
  }
  if (parsed["sweepMachineOk"] === false || droppedSweep > 0) {
    damaged = true;
    const why = parsed["sweepMachineOk"] === false ? "machine block missing or invalid" : `${droppedSweep} machine entr${droppedSweep === 1 ? "y" : "ies"} dropped`;
    sections.push({ head: `### gap-sweep pass — ${why} (its prose below is the only carrier of those findings)`, body: str(parsed["sweepReport"]) || "(no report text)", cap: AUX_PROSE_CAP });
    if (!incomplete(sweepRefutation) && sweepRefutation && str(sweepRefutation["report"])) {
      sections.push({ head: "### gap-sweep refuter's notes (informational — verify yourself)", body: str(sweepRefutation["report"]), cap: 4_000 });
    }
  }
  const sweepGap = incomplete(sweepRefutation);
  if (sweepGap) {
    damaged = true;
    sections.push({ head: `### gap-sweep refuter vote — did not complete (${sweepGap}); the sweep's additions are UNVERIFIED, judge each yourself`, body: null, cap: 0 });
  }
  return { damaged, prose: fitAuxSections(sections) };
}

/** AUDIT.md 的"主 Claude 裁定半区" = `## Codex Reviewer 报告` 标题之上的全部。
 *  这半区是 standing-adjudication 账本（review cli 每 pass 喂给 fresh reviewer 的正是它），
 *  机械写入必须**继承**而不是清零。 */
export function auditUpperHalf(auditText: string): string {
  const cut = auditText.search(/^##\s+Codex Reviewer 报告/m);
  return (cut >= 0 ? auditText.slice(0, cut) : auditText).trimEnd();
}

/** 全绿记录并入裁定半区：末节已是 host 全绿账就续一行，否则开一节。导出供冒烟直测。 */
export function appendAllGreenRecord(upper: string, bullet: string): string {
  const trimmed = upper.trimEnd();
  if (!trimmed) {
    return `# AUDIT.md\n\n## 主 Claude 最终判定\n\n(首次 audit 即宿主全绿轮 —— 尚无裁定条目。)\n\n## Host all-green record\n\n${bullet}`;
  }
  const lastHeadingAt = trimmed.lastIndexOf("\n## ");
  const lastHeading = lastHeadingAt >= 0 ? trimmed.slice(lastHeadingAt + 1, trimmed.indexOf("\n", lastHeadingAt + 1) === -1 ? undefined : trimmed.indexOf("\n", lastHeadingAt + 1)) : "";
  if (/^##\s+Host all-green record/.test(lastHeading)) {
    return `${trimmed}\n${bullet}`;
  }
  return `${trimmed}\n\n## Host all-green record\n\n${bullet}`;
}

/** T320 (B2) · carry-over 条目里的自由文本：压成一行、限长，并把分隔符 ` — ` 换成 ` - `（读者按 ` — ` 切字段）。 */
function carryText(text: string | undefined, max = 240): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").replace(/\s+—\s+/g, " - ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * T320 · carry-over 条目的日期：宿主本地时区的 `YYYY-MM-DD`（与 run-ledger.mjs 的 `ymd` 同一口径 —— 账本的月 / 周窗口按宿主本地日期切）。
 * 用 UTC（`toISOString().slice(0, 10)`）的话，JST 11-01 00:30 记的条目写成 10-31，落进上个月的窗口、这个月的 carry-over 与重复 finding 都数不到它。导出供冒烟直测。
 */
export function hostLocalDay(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * T320 · 交给工作机上进程的文件型路径（`--common-bugs=<path>`）：经唯一的翻译口（`seatMachinePath`）换成那台机器上的；换不出（拆分形态下的控制面路径）⇒ null，
 * 调用方就不带这个 flag（缺一份背景文档不该让整个 review 回退 legacy）。宿主管线的 argv 与 review 回落 legacy 时的引擎 prompt 共用这一处。
 */
export function seatFlagPath(ctx: TenantCtx, p: string | null | undefined): string | null {
  if (!p) return null;
  try {
    return seatMachinePath(ctx, p);
  } catch {
    return null;
  }
}

/**
 * T320 (B2) · 只剩 minor 时机械记进 AUDIT.md 的一条 carry-over（格式是契约，账本与评测集按它解析）：
 * `- [minor · review #<N> @ <sha8> · <YYYY-MM-DD>] <title> — <file>:<line> — reviewer: <一行> — refuter: <CONFIRMED|PLAUSIBLE|UNVERIFIED> <note 或 ->`。
 * 没有投票（quick 档没有 refuter）记 UNVERIFIED。导出供冒烟直测。
 */
export function carryOverBullet(f: HostReviewFinding, at: { reviewCount: number | null; topSha: string | null; day: string }): string {
  const vote = String(f.verdict ?? "").trim().toUpperCase();
  const refuter = vote === "CONFIRMED" || vote === "PLAUSIBLE" || vote === "UNVERIFIED" ? vote : "UNVERIFIED";
  const note = carryText(f.refuterNote, 200) || "-";
  const reviewer = carryText(f.problem || f.evidence || f.fix, 240) || "(no reviewer text)";
  return `- [minor · review #${at.reviewCount ?? "?"} @ ${at.topSha ? at.topSha.slice(0, 8) : "?"} · ${at.day}] ${carryText(f.title, 160) || "(untitled)"} — ${f.file || "?"}:${Number.isInteger(f.line) ? f.line : 0} — reviewer: ${reviewer} — refuter: ${refuter} ${note}`;
}

/**
 * T320 (B2) · carry-over 条目并入裁定半区：已有 `## Carry-over` 节 ⇒ 续在最后那一节的末尾（下一个 `## ` 标题之前）；没有 ⇒ 在半区末尾开一节，
 * 但末节是宿主全绿账（`## Host all-green record`）时开在它之前 —— 全绿行紧接着续进那一节，不因 carry-over 夹在中间再开第二节全绿账。
 * 其余内容逐字不动（继承是判据）。导出供冒烟直测。
 */
export function appendCarryOverRecord(upper: string, bullets: readonly string[]): string {
  const trimmed = upper.trimEnd();
  const block = bullets.join("\n");
  if (bullets.length === 0) return trimmed;
  if (!trimmed) return `# AUDIT.md\n\n## Carry-over\n\n${block}`;
  let last: RegExpExecArray | null = null;
  const re = /^##\s+Carry-over\b[^\n]*$/gm;
  for (let m = re.exec(trimmed); m; m = re.exec(trimmed)) last = m;
  if (last) {
    const next = trimmed.indexOf("\n## ", last.index + last[0].length);
    if (next === -1) return `${trimmed}\n${block}`;
    return `${trimmed.slice(0, next).trimEnd()}\n${block}\n${trimmed.slice(next)}`;
  }
  const lastHeadingAt = trimmed.lastIndexOf("\n## ");
  const lastHeading = lastHeadingAt >= 0 ? trimmed.slice(lastHeadingAt + 1).split("\n", 1)[0]! : "";
  if (/^##\s+Host all-green record/.test(lastHeading)) {
    return `${trimmed.slice(0, lastHeadingAt).trimEnd()}\n\n## Carry-over\n\n${block}\n${trimmed.slice(lastHeadingAt)}`;
  }
  return `${trimmed}\n\n## Carry-over\n\n${block}`;
}

/** T320 (D) · protego 的单次扫描预算（写死，理由同 HOST_GATE_TIMEOUT_MS；冒烟经 `createGateHost({ protegoTimeoutMs })` 压小）。主仓实测约 155 s。 */
export const PROTEGO_TIMEOUT_MS = 5 * 60_000;
/** 一次 review 最多合成几条 `protego:` finding（其余只进摘要）：扫描是启发式的，一大片命中不该把清单淹掉。 */
const PROTEGO_MAX_FINDINGS = 8;

export interface ProtegoHit {
  id: string;
  dimension: string;
  title: string;
  file: string;
  line: number;
  explanation: string;
}

/**
 * T320 (D) · protego.py 的 stdout（一个 JSON 对象：`findings[]` 每条 `{ id, dimension, severity: "blocking"|"warning", title, file, line, evidence, explanation }`，
 * 外加 `summary`；有 blocking 时退出码 1）→ high 级命中。`blocking`（以及将来可能出现的 high / critical）算 high；`warning` 只计数。
 * `scope` = 本组改动的路径（null = 取不到 ⇒ 全算）：扫描面是整棵树，仓里早就在的命中（冒烟夹具里的假密钥、node_modules）不是这一组的产出，
 * 不该每个 pass 都挡住机械关闸。证据摘录（`evidence`）一律不往外带 —— 那里可能就是密钥本身。导出供冒烟直测。
 */
export function parseProtegoReport(stdout: string, scope: readonly string[] | null): { ok: true; hits: ProtegoHit[]; outside: number; warnings: number } | { ok: false; error: string } {
  const parsed = parseJsonStdout(stdout);
  if (!parsed || !Array.isArray(parsed["findings"])) return { ok: false, error: "protego produced no parsable report" };
  const norm = (p: string): string => p.trim().replace(/^\.\//, "");
  const inScope = scope ? new Set(scope.map(norm)) : null;
  const hits: ProtegoHit[] = [];
  let outside = 0;
  let warnings = 0;
  for (const raw of parsed["findings"] as unknown[]) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const f = raw as Record<string, unknown>;
    const severity = String(f["severity"] ?? "").trim().toLowerCase();
    if (severity !== "blocking" && severity !== "high" && severity !== "critical") {
      warnings += 1;
      continue;
    }
    const file = norm(typeof f["file"] === "string" ? f["file"] : "");
    if (inScope && !inScope.has(file)) {
      outside += 1;
      continue;
    }
    hits.push({
      id: typeof f["id"] === "string" ? f["id"] : "?",
      dimension: typeof f["dimension"] === "string" ? f["dimension"] : "?",
      title: typeof f["title"] === "string" ? f["title"] : "(untitled protego finding)",
      file,
      line: typeof f["line"] === "number" && Number.isInteger(f["line"]) ? f["line"] : 0,
      explanation: typeof f["explanation"] === "string" ? f["explanation"] : "",
    });
  }
  return { ok: true, hits, outside, warnings };
}

/** T320 (D) · protego 的 high 级命中 → 走普通 finding 路的 major（标题前缀 `protego: `，没有 refuter 票）。 */
export function protegoFindingsOf(hits: readonly ProtegoHit[]): HostReviewFinding[] {
  return hits.slice(0, PROTEGO_MAX_FINDINGS).map((h) => ({
    severity: "major",
    title: `protego: ${carryText(h.title, 160)}`,
    file: h.file,
    line: h.line,
    lens: "security",
    evidence: `protego ${h.id} (${h.dimension}) flagged ${h.file || "?"}:${h.line} — the scanner's evidence excerpt is withheld from the record (it can contain the secret itself); open the file to inspect`,
    problem: carryText(h.explanation || h.title, 300),
    fix: "Remove or neutralize the flagged pattern (rotate any real credential it exposes), or record why it is a false positive under Resolved review note.",
  }));
}

/** T320 (D) · protego 的 node 跑手（`skills/protego/scripts/run.mjs`）：宿主闸经接入端只能起 node（python3 不在接入端的命令名字表里，seat.ts），
 *  由它在跑手那一侧以同一身份起 python3 跑同目录的 protego.py，stdout / 退出码原样转交。跑手与扫描器都从生效 skills 根取（与 review cli 同一处）。 */
const PROTEGO_RUNNER_REL = "protego/scripts/run.mjs";
const PROTEGO_SCRIPT_REL = "protego/scripts/protego.py";

export function createGateHost(opts: { repoRoot: string; skillsRoot?: string; timeoutMs?: number; protegoTimeoutMs?: number; reviewSettingsFor?: (projectPath: string) => { model: string; effort: string }; modelCatalogJson?: () => string}): GateHost {
  // T256 review#1 [major] · **从生效的 skills 根起跑，不是版本化的发布树**：CLI 的状态根按脚本
  // 自身位置上推两级解析（T256），所以「跑哪一份拷贝」直接决定 session 落在哪。租户机上
  // `cfg.repoRoot` = `/opt/genkiai-studio/current`（自更新即换树、只读式发布），`cfg.skillsRoot` =
  // `/mnt/genkiai-tenant/skills`（数据卷上常驻，`seedBuiltinSkills` 每次启动按发布产物同步，同一产物跳过）。从发布树起跑
  // ⇒ session 落进 `current/data`，一次自更新就蒸发 —— T256 承诺的「落在常驻可写卷」等于白修，
  // 且与模型侧（SKILL.md 指针走 `cfg.skillsRoot`）两张皮。缺省 `<repoRoot>/skills` 让母舰与存量夹具逐字节不变。
  //
  // 2026-09-24 洞 3 · 上面那条改成「代码与状态分开放」：生效 skills 根在租户机上是数据卷上的播种拷贝、不是发布树，从那里
  // 起跑手 = 以平台身份执行发布树之外的代码。现在**代码只从发布树取**（席位写不了），状态根经 T256 留的 `GENKIAI_ROOT` 显式指回
  // 生效 skills 根的上一级（= 数据卷上的租户根）—— session store 落在那里。
  // 母舰两个根相同 ⇒ 不设 GENKIAI_ROOT，逐字节不变。
  // 2026-09-26 · 闸的 review 跑手以**平台身份**起（runNode 不经 seatWrap），所以这里的 GENKIAI_ROOT（租户根，其 data/ 归平台
  // 0770）对它可写；单元席位自己跑 skill 时走 exec.ts unitEnvFor，那边把 GENKIAI_ROOT 改指单元家目录 —— 两条路各写各的 store。
  // 5-2 · **代码从跑手所在的那台机器上取**：同机形态 = 发布树（上面洞 3 的理由不变）；拆分形态的工作机上没有 Studio 的发布树（A1），跑手的代码 =
  // 工作机上 tenantRootsReady 播种的生效 skills 根（租户有整机 root，D8：Verify / review 本来就是租户自己的工具，没有可越的权）—— 这时代码根就是
  // 生效 skills 根，跑手按自身位置上推两级（T256）自然落在它的上一级，GENKIAI_ROOT 不设。在不在也问那台机器（unitFsFor），不问控制面的盘。
  const skillsRoot = opts.skillsRoot?.trim() ? resolve(opts.skillsRoot.trim()) : null;
  const codeRoot = (): string => (workMachineRemote() && skillsRoot ? skillsRoot : join(opts.repoRoot, "skills"));
  const stateRoot = skillsRoot ? dirname(skillsRoot) : resolve(opts.repoRoot);
  const stateEnv = (): Record<string, string> => (codeRoot() === skillsRoot || stateRoot === resolve(opts.repoRoot) ? {} : { GENKIAI_ROOT: stateRoot });
  /**
   * 跑手这一趟的宿主临时目录（每次一个、跑完即删，与跑手同一侧）：合并模型目录 `model-catalog.json` 落在里面，经 pathEnv 传
   * `GENKIAI_MODEL_CATALOG_PATH`（内容 = `opts.modelCatalogJson()`，与席位 seat-files 那份相同）。audit @ 84a0f226 #1：拆分工作机上播种的 skills 根旁边
   * 没有 client/shared，review 的 cli.mjs 按自身位置找不到目录。review 的证据目录也在里面。
   * 2026-09-24 · 以席位身份跑时 tmpdir 下平台建的 0700 目录席位写不进，席位建的 0700 子目录平台又删不掉 ⇒ 固定席位（切换前）落状态根的 data/；
   * uid 隔离开着（席位 = 项目单元，决议 31 ⑥）落该单元在数据卷上的家 `<租户根>/units/<单元>/review-evidence/`（0700 归单元，别的项目读不到），
   * 由该单元的助手建 / 删（`unitFsFor`）。不落单元的本地 TMPDIR：它在 `/var/tmp` 下面，那一层谁都能写，Gemini reviewer 把证据目录挂进
   * Antigravity CLI 的工作区，CLI 从工作区文件夹一路往上找它不问就执行的定制（units/fs.ts `unitHomeBase`）。没有 units 根（冒烟）⇒ 回落单元的 TMPDIR。
   * 平台自己的身份跑（没有席位用户）时同一个道理：系统临时目录在 Linux 上是谁都能写的 `/tmp`，Gemini reviewer 不肯用它下面的目录、改用自己的缓存目录，
   * 这里被 SIGKILL 之后的清理就够不到。所以与席位配置同一个根（engine/seat-files.ts `platformCfgRoot`：`STUDIO_SEAT_TMP_ROOT` 是 Studio 自己的真目录就用它，
   * 自部署镜像里是 0700 的 `/app-seat-tmp`；否则系统临时目录）。没传 modelCatalogJson（冒烟）⇒ 不写目录文件、不设变量，跑手按自身位置回落。
   */
  async function openHostScratch(projectId: string, seatUser: string | null, prefix: string): Promise<{ dir: string; fs: UnitFs; env: Record<string, string>; close: () => Promise<void> }> {
    const unitHome = seatUser && parseUnitName(seatUser) ? unitHomeBase() : null;
    const base = seatUser
      ? parseUnitName(seatUser) ? (unitHome ? join(unitHome, seatUser, "review-evidence") : join(unitTmpDirFor({ projectId }), "review-evidence")) : join(stateRoot, "data", "review-evidence")
      : await platformCfgRoot();
    const fs = unitFsFor(base);
    if (seatUser) await fs.mkdir(base, { recursive: true });
    const dir = await fs.mkdtemp(join(base, prefix));
    const env: Record<string, string> = {};
    const catalog = opts.modelCatalogJson?.();
    if (catalog) {
      const catalogPath = join(dir, "model-catalog.json");
      await fs.writeFile(catalogPath, catalog);
      env["GENKIAI_MODEL_CATALOG_PATH"] = catalogPath;
    }
    const close = (): Promise<void> => fs.rm(dir, { recursive: true, force: true }).catch((err) => {
      log.warn("host runner scratch cleanup failed", { projectId, dir, err: String(err) });
    });
    return { dir, fs, env, close };
  }
  const present = async (p: string): Promise<boolean> => {
    try {
      return await unitFsFor(p).exists(p);
    } catch {
      return false; // 链路不在 / 根没报：宿主管线不可用（与文件不在同一个结局）
    }
  };
  // 预算的**唯一**注入口（冒烟压小用；产品不传 ⇒ 常量）。见 HOST_GATE_TIMEOUT_MS 头注。
  const timeoutMs = opts.timeoutMs;
  const protegoTimeoutMs = opts.protegoTimeoutMs ?? PROTEGO_TIMEOUT_MS;
  /** T320 · 交给跑手的文件型 flag（`--common-bugs=<path>`）：见 `seatFlagPath`。 */
  const flagPath = seatFlagPath;
  /**
   * T320 (D) · 安全角度的只读扫描：`<skills>/protego/scripts/protego.py <项目>`，经 review cli 同一条执行缝起（`runNode` → 接入端，node 跑手
   * `run.mjs` 再起 python3），以跑手同一身份、5 分钟预算，与 reviewer 同时跑（不加墙钟）。永不抛：没装 / 起不来 / 超时 / 输出解析不动 ⇒ `ran: false`
   *（编排器记一条 note，不合成 finding、不挡闸）。
   */
  const runProtego = async (projectPath: string, scope: readonly string[] | null, ctx: TenantCtx, seatSide: string | null, pathEnv: Record<string, string>, signal: AbortSignal): Promise<{ scan: HostSecurityScan; hits: ProtegoHit[] }> => {
    const notRun = (why: string): { scan: HostSecurityScan; hits: ProtegoHit[] } => {
      log.warn("host protego scan did not run — no security finding synthesized", { projectPath, why });
      return { scan: { ran: false, highCount: 0, report: why }, hits: [] };
    };
    // T320 · 已经喊停（review 起步的那几步 await 期间 stop / pause，或 prefetch 失败后 finally 打断）⇒ 扫描不起：起了也只会被晾到 5 分钟预算，
    // review 的 finally 却在等它收尾。在场检查之后再看一次（检查本身是异步的）；runNode 自己在装上 abort 监听之后还会再看一次（起进程那一步也是异步的）。
    const cancelled = { scan: { ran: false, highCount: 0, report: "cancelled before the scan started" }, hits: [] };
    if (signal.aborted) return cancelled;
    const runner = join(codeRoot(), PROTEGO_RUNNER_REL);
    if (!(await present(join(codeRoot(), PROTEGO_SCRIPT_REL)))) return notRun("protego.py is not installed under the skills root");
    if (!(await present(runner))) return notRun("the protego runner (protego/scripts/run.mjs) is not installed under the skills root");
    if (signal.aborted) return cancelled;
    const res = await runNode(runner, [{ path: projectPath }], { signal, timeoutMs: protegoTimeoutMs, pathEnv, ctx, seatSide });
    // 退出码 1 = 有 blocking 命中（protego 的契约），照样是一份完整报告；超时 / 被中止 / 起不来 / 链路断才算没跑成
    if (res.facts.outcome !== "ok" && res.facts.outcome !== "nonzero_exit") return notRun(`scan ${res.facts.outcome} after ${res.facts.elapsedMs} ms`);
    const parsed = parseProtegoReport(res.stdout, scope);
    if (!parsed.ok) return notRun(`${parsed.error} (exit ${res.facts.exitCode ?? "?"})`);
    const listed = parsed.hits.map((h) => `- [${h.id} ${h.dimension}] ${carryText(h.title, 160)} — ${h.file || "?"}:${h.line}`);
    const report = `protego (read-only): ${parsed.hits.length} high finding(s) in the changed files${parsed.outside > 0 ? ` (${parsed.outside} more outside this change ignored)` : ""}; ${parsed.warnings} warning-level finding(s) not reported${parsed.hits.length > PROTEGO_MAX_FINDINGS ? `; only the first ${PROTEGO_MAX_FINDINGS} are posted as findings` : ""}${listed.length > 0 ? `\n${listed.join("\n")}` : ""}`;
    return { scan: { ran: true, highCount: parsed.hits.length, report }, hits: parsed.hits };
  };

  return {
    async commonBugsPath() {
      // 与引擎席提示词同一条规则（engine/prompts.ts：`${dataDir}/ai-common-bugs.json`，dataDir = `<repoRoot>/data`）；文件在才给
      const p = join(opts.repoRoot, "data", "ai-common-bugs.json");
      return (await present(p)) ? p : null;
    },

    async review({ projectPath, projectId, fresh, baseSha, depth, securityAngle, commonBugsPath, securityScope, acceptance, signal }) {
      const reviewCli = join(codeRoot(), "review/cli.mjs");
      const reviewPrefetch = join(codeRoot(), "review/prefetch.mjs");
      if (!(await present(reviewCli)) || !(await present(reviewPrefetch))) return null;
      // 这一趟三次 spawn 与证据目录落在同一侧（席位 / 平台）：只取一次；2026-09-24 起席位 = 该项目的单元。
      // 1-1 起换不换身份由接入端判（sudoers 放行了 node 才换）；这里的预判只用来选证据目录与 cwd —— 固定席位下落状态根的
      // data/，单元下接入端没放行 node 就直接拒（fail closed），不会落错侧。
      const seatUser = seatUserFor({ projectId });
      const ctx = { projectId };
      const project = { path: projectPath };
      // 这一趟的宿主临时目录：合并模型目录给 --fresh / cli 读（cli.mjs 在模块顶层就读），证据目录也落在里面；SIGKILL 掉的 CLI 绕不过这里的 finally。
      let scratch: Awaited<ReturnType<typeof openHostScratch>>;
      try {
        scratch = await openHostScratch(projectId, seatUser, "genkiai-host-review-");
      } catch (err) {
        log.warn("host review scratch unavailable — falling back to the model-run path", { projectPath, err: String(err) });
        return null;
      }
      const pathEnv = { ...stateEnv(), ...scratch.env };
      let res: RunResult;
      let selected: { model: string; effort: string } | undefined;
      // T320 (D) · 档位随风险档（缺席 / 认不出 = standard，与 T319 一致）；high 加安全角度与 protego 扫描，扫描与整条 reviewer 管线同时跑
      const reviewDepth: HostReviewDepth = depth === "quick" || depth === "thorough" ? depth : "standard";
      const commonBugsArg = flagPath(ctx, commonBugsPath);
      const scanAbort = new AbortController();
      const relayAbort = (): void => scanAbort.abort();
      signal?.addEventListener("abort", relayAbort, { once: true });
      if (signal?.aborted) scanAbort.abort();
      const scan = securityAngle === true ? runProtego(projectPath, securityScope ?? null, ctx, seatUser, pathEnv, scanAbort.signal) : null;
      let scanned: Awaited<NonNullable<typeof scan>> | null = null;
      try {
        if (fresh) {
          // entry 删除失败不拦路：cli.mjs 读到旧 entry 顶多多一份 reviewer 记忆，review 照跑
          await runNode(reviewCli, [project, "--fresh"], { signal, timeoutMs, pathEnv, ctx, seatSide: seatUser });
        }
        const prefetch = await runNode(reviewPrefetch, [project, ...(baseSha ? ["--since", baseSha] : [])], { signal, timeoutMs, pathEnv, ctx, seatSide: seatUser });
        if (!prefetch.ok || !prefetch.stdout.trim()) {
          log.warn("host review prefetch failed — falling back to the model-run path", { projectPath, ...prefetch.facts });
          return null;
        }
        // 立项原文并进 prefetch 的 JSON（`acceptance` 键）：reviewer 的验收 lens 对着它核；prefetch 输出不是 JSON 时（旧 prefetch）原样喂、不带
        let stdinData = prefetch.stdout;
        if (acceptance) {
          try {
            stdinData = JSON.stringify({ ...(JSON.parse(prefetch.stdout) as Record<string, unknown>), acceptance });
          } catch (err) {
            log.warn("host review prefetch output is not JSON — acceptance text not attached to the reviewer", { projectPath, err: String(err) });
          }
        }
        selected = opts.reviewSettingsFor?.(projectPath);
        const evidenceParent = join(scratch.dir, "evidence");
        await scratch.fs.mkdir(evidenceParent);
        if (signal?.aborted) return null;
        // Review 的 env（model、effort、provider、自建 model 的端点地址与窗口）；自建端点的 key 走 secrets（与平台额度的网关 key 同一条通道，
        // 不进 env 增量）。平台额度的网关 key 不看 Review 的 provider：自建端点的 reviewer 有自己的传输，不用它
        const reviewEnv = selected ? reviewModelEnvironment(selected) : {};
        const reviewKey = selected ? reviewModelSecrets(selected) : undefined;
        const platformSecrets = platformKeySecrets();
        // standard = primary reviewer + 一轮独立 refuter 逐条投票（REFUTED 的下面从清单拿掉，另放 `refuted`）；quick 只有 primary；thorough 再加两个窄角度与一轮 sweep
        res = await runNode(reviewCli, [
          project,
          `--depth=${reviewDepth}`,
          ...(securityAngle === true ? ["--angle=security"] : []),
          ...(commonBugsArg ? [`--common-bugs=${commonBugsArg}`] : []),
          // 没有档位的 model（effort ""）不带 `--effort`：跑手从 env 读到空串
          ...(selected ? [`--model=${selected.model}`, ...(selected.effort ? [`--effort=${selected.effort}`] : [])] : []),
        ], {
          stdinData, signal, timeoutMs, ctx, seatSide: seatUser,
          env: { ...process.env, ...reviewEnv },
          pathEnv: { ...pathEnv, GENKIAI_REVIEW_EVIDENCE_PARENT: evidenceParent },
          // 2026-10-25 · 平台额度：reviewer（claude-runner / codex）据网关 key 认出模式并走网关；没开且 Review 不是自建 model ⇒ null
          secrets: reviewKey ? { ...(platformSecrets ?? {}), ...reviewKey } : platformSecrets,
        });
        if (scan) scanned = await scan;
      } finally {
        // 提前退出（prefetch 失败 / 被中止）时扫描不许在后台接着跑：打断、等它收尾，再删这一趟的临时目录
        if (scan && !scanned) {
          scanAbort.abort();
          await scan;
        }
        signal?.removeEventListener("abort", relayAbort);
        await scratch.close();
      }
      const parsed = parseJsonStdout(res.stdout);
      if (!parsed) {
        log.warn("host review cli produced no parsable output — falling back to the model-run path", { projectPath, ...res.facts });
        return null;
      }
      const { kept, refuted } = splitRefutedFindings(Array.isArray(parsed["findings"]) ? (parsed["findings"] as HostReviewFinding[]) : null);
      // T320 (D) · protego 的 high 命中合成 major 进结构化清单（机器块坏了 ⇒ 清单是 null，命中只在 `security.report` 里，prompt 照样带）
      const protego = scanned ? protegoFindingsOf(scanned.hits) : [];
      const reportedDepth = parsed["depth"];
      // T320 · 辅助 pass（角度 / sweep）的机器块坏了、refuter 没交卷 ⇒ 同样不许机械关闸；它们的 prose 放在 primary 原文**前面**交引擎复核轮
      //（复核 prompt 对整份报告掐尾保头：从前接在后面，primary 一长就整段被掐掉，引擎看不到那些只活在 prose 里的发现）
      const aux = auxiliaryReviewGaps(parsed);
      const primaryReport = typeof parsed["codexReport"] === "string" ? (parsed["codexReport"] as string) : "";
      return {
        ok: parsed["ok"] === true,
        error: typeof parsed["codexError"] === "string" ? (parsed["codexError"] as string) : null,
        findings: kept === null ? null : [...kept, ...protego],
        ...(refuted.length > 0 ? { refuted } : {}),
        dropped: parsed["droppedFindings"] != null || parsed["primaryMachineOk"] !== true || aux.damaged,
        coverageComplete: hasCompleteReviewCoverage(parsed["coverage"]),
        codexReport: aux.prose.length > 0
          ? `${AUX_REPORT_HEADING}\n\n${aux.prose.join("\n\n")}\n\n${PRIMARY_REPORT_HEADING}\n\n${primaryReport}`
          : primaryReport,
        reviewerModel: typeof parsed["reviewerModel"] === "string" ? parsed["reviewerModel"] : selected?.model,
        reviewCount: typeof parsed["reviewCount"] === "number" ? (parsed["reviewCount"] as number) : null,
        topSha: typeof parsed["topSha"] === "string" ? (parsed["topSha"] as string) : null,
        depth: reportedDepth === "quick" || reportedDepth === "standard" || reportedDepth === "thorough" ? reportedDepth : reviewDepth,
        ...(scanned ? { security: scanned.scan } : {}),
      };
    },

    async allGreenAudit({ projectPath, projectId, outcome, carryOver }) {
      // T320 (B2) · carryOver 非空 = 只剩 minor 的机械关闸：判据换成 isMinorOnlyHostReview，且记进账的必须正是 reviewer 报的那几条
      const carry = carryOver ?? [];
      if (carry.length > 0) {
        if (!isMinorOnlyHostReview(outcome) || carry.length !== outcome.findings!.length) return { ok: false, detail: "Carry-over requires a minor-only review (no critical/major, machine block intact, coverage complete); no automatic audit was written" };
      } else if (!isCleanHostReview(outcome)) {
        return { ok: false, detail: "Review findings or coverage require adjudication; no automatic clean audit was written" };
      }
      try {
        // 2026-09-24 uid 隔离：AUDIT.md 在项目单元的树里，读写经 `unitFsFor`（关着 = 平台直连）
        const projectFs = unitFsFor(projectPath);
        const auditPath = join(projectPath, "AUDIT.md");
        let upper = "";
        let read: string | null = null;
        if (await projectFs.exists(auditPath)) {
          const raw = await projectFs.readFile(auditPath, "utf-8");
          read = createHash("sha256").update(raw, "utf8").digest("hex");
          upper = auditUpperHalf(raw);
        }
        const now = Date.now();
        const stamp = new Date(now).toISOString();
        const head = `- ${stamp} · review #${outcome.reviewCount ?? "?"}${outcome.topSha ? ` @ ${outcome.topSha.slice(0, 8)}` : ""}: ${outcome.reviewerModel ?? "reviewer"} (host-run, depth ${outcome.depth ?? "standard"})`;
        const bullet = carry.length > 0
          ? `${head} returned **${carry.length} minor finding(s)** and no critical/major — gate closed mechanically; the minors are recorded under Carry-over, the adjudication ledger above is inherited verbatim.`
          : `${head} returned **0 findings** — gate closed mechanically; the adjudication ledger above is inherited verbatim.`;
        const withCarry = carry.length > 0
          ? appendCarryOverRecord(upper, carry.map((f) => carryOverBullet(f, { reviewCount: outcome.reviewCount, topSha: outcome.topSha, day: hostLocalDay(now) })))
          : upper;
        const next = `${appendAllGreenRecord(withCarry, bullet)}\n\n## Codex Reviewer 报告\n\n${outcome.codexReport || "(reviewer returned no report text)"}\n`;
        await projectFs.writeFile(auditPath, next);
        const shas: HostAuditShas = { read, written: createHash("sha256").update(next, "utf8").digest("hex") };
        // 2026-09-24 · 走执行缝：租户席位形态下平台跑的 git 要过 hardenGitArgs 那两道闸（这里是平台自己的 commit，钩子正是靶子）；
        // 1-2 起异步（经接入端，两道闸在接入端）；3-6 起只经唯一的 git 执行口（cwd 在那里换成工作机上的项目目录）。
        // GitCommandError：git 自己的回答带退出码（`exitCode`），起不来 / 连不上 / 超时没有 ⇒ 按 1 记
        const git = async (...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> => {
          try {
            return { status: 0, stdout: await gitExec({ projectId }, projectPath, args), stderr: "" };
          } catch (e) {
            const f = e instanceof GitCommandError ? e : null;
            return { status: f?.exitCode ?? 1, stdout: f?.stdout ?? "", stderr: f?.stderr || (e instanceof Error ? e.message : String(e)) };
          }
        };
        const add = await git("add", "AUDIT.md");
        if (add.status !== 0) return { ok: false, detail: `git add failed: ${add.stderr.trim().slice(0, 200)}`, shas };
        const sha8 = outcome.topSha ? outcome.topSha.slice(0, 8) : "?";
        const subject = carry.length > 0
          ? `audit @ ${sha8} (#${outcome.reviewCount ?? "?"}, host minor-only): reviewer returned ${carry.length} minor finding(s), recorded as carry-over`
          : `audit @ ${sha8} (#${outcome.reviewCount ?? "?"}, host all-green): reviewer returned 0 findings`;
        const commit = await git("commit", "-m", subject, "--", "AUDIT.md");
        if (commit.status !== 0) return { ok: false, detail: `git commit failed: ${(commit.stderr || commit.stdout).trim().slice(0, 200)}`, shas };
        return { ok: true, detail: carry.length > 0 ? `AUDIT.md updated (ledger inherited + ${carry.length} carry-over line(s) + all-green line) and committed` : "AUDIT.md updated (ledger inherited + all-green line) and committed", shas };
      } catch (err) {
        return { ok: false, detail: String(err instanceof Error ? err.message : err).slice(0, 200) };
      }
    },
  };
}
