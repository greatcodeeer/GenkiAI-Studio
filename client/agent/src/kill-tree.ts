/**
 * 杀树（只此一份：proc.ts 的会话与 internal-spawn.ts 的内部 CLI 都调它；从前两边各写一遍）。
 * - 一刀：`tree` = 会话的组 + 进程表里后代所在的组（ps 读不到 ⇒ 只打会话的组），`leader` = 只打领头；TERM 打过的目标记下来。
 *   pty 会话的转发类信号不打中继本身（`ptyDeliveryTargets`：子进程的组已在目标里，中继再转发一次就是两次 TERM）。
 * - 补刀：目标 = TERM 打过的 ∪ 重读的树（1-3 review MAJOR 1：领头死于 TERM 之后，setsid 过的后代 ppid 变 1、重读的树里没有它们 —— 只重读就漏杀）；
 *   一个活的都没有就不发（以席位身份起的本进程问不到 ⇒ 当作活着照发，没了就是 ESRCH）。
 * - 领头已退（已被收）：它的 pid 随时可能给了别人 —— 只按组成员找（MINOR 10），正的领头 pid 不打，ps 读不到也不盲打 `-pid`（组空了 id 就可能被复用）。
 * 「发之前留痕」（T191）由调用方的 `note` 做；什么时候补刀（`KILL_ESCALATION_MS`）由调用方排 —— 会话的补刀要跨本体交接（proc.ts `escalateAt`）。
 * - 复查：`survivingMembers` 回一批目标里还活着的 pid（T306：内部 CLI 补刀之后的 `kill settled` 行用它）。
 */
import type { ProcSignalScope } from "@genkiai-studio/shared/agent-protocol";
import { ptyDeliveryTargets } from "./pty.js";
import { readProcessTable, seatSignalErrno, sessionTargets, targetAlive, type PsRow } from "./seat.js";

/** 一棵要收的树。 */
export interface KillTree {
  /** 领头 pid（detached 起的 ⇒ 也是会话的组号）。 */
  readonly pid: number;
  /** 以谁的身份发（席位用户；null = 接入端自己）。 */
  readonly user: string | null;
  /** 领头是 pty 中继（接入端自己的身份起的）。 */
  readonly pty: boolean;
  /** TERM 打过的全部目标（补刀的一半）。 */
  readonly termTargets: Set<number>;
  /** 领头已被收（它的 pid 可能已经给了别人）。 */
  leaderGone(): boolean;
}

/**
 * 给这个目标发信号该用谁的身份。pty 会话的领头是接入端自己起的中继（接入端身份）；席位身份（sudo / genkiai-seat-run）只属于中继 exec 出来的
 * 那一支 —— 对中继自己（它的 pid / 进程组）以席位身份 `sudo -u <席位> kill` 会 EPERM，TERM 根本到不了转发它的人。其余目标照旧用席位身份。
 * 中继**还活着**（`relayAlive`）才以接入端身份打它：中继退了，它的 pid / 组就可能被复用 —— 以接入端身份打过去等于替接入端自己的 uid 杀外人（5-2 review），
 * 此后一律用席位身份（打错了也只是 EPERM）。落账清扫（proc.ts）也用它。
 */
export function signalUserFor(s: { pty: boolean; pid: number; user: string | null; relayAlive: boolean }, target: number): string | null {
  return s.pty && s.relayAlive && Math.abs(target) === s.pid ? null : s.user;
}

async function treeOf(k: KillTree, scope: ProcSignalScope): Promise<{ targets: number[]; rows: PsRow[] | null }> {
  const gone = k.leaderGone();
  if (scope === "leader") return { targets: gone ? [] : [k.pid], rows: null };
  const rows = await readProcessTable();
  if (!rows) return { targets: gone ? [] : [-k.pid], rows: null };
  return { targets: sessionTargets(rows, k.pid, { leaderGone: gone }), rows };
}

/**
 * 发一刀。`known` = 补刀算好的目标（不再读表）；`note(send, targets)` 在真发之前调（留痕：`send` = 实际投递的，`targets` = 这一刀的全部目标）。
 * 回投递目标与各自送没送达；没送达的另带 errno 名（`errnos`，送达 = null —— ESRCH 与 EPERM 由调用方分开记，见 seat.ts `seatSignalErrno`）。
 */
export async function signalTree(
  k: KillTree,
  signal: NodeJS.Signals,
  scope: ProcSignalScope,
  note: (send: number[], targets: number[]) => void,
  known?: number[],
): Promise<{ send: number[]; sent: boolean[]; errnos: (string | null)[] }> {
  const tree = known ? { targets: known, rows: null } : await treeOf(k, scope);
  const gone = k.leaderGone();
  const targets = gone ? tree.targets.filter((t) => t !== k.pid) : tree.targets;
  if (signal === "SIGTERM") for (const t of targets) k.termTargets.add(t);
  const send = k.pty ? ptyDeliveryTargets(k.pid, targets, tree.rows, signal) : targets;
  note(send, targets);
  const signer = { pty: k.pty, pid: k.pid, user: k.user, relayAlive: !gone };
  const errnos = await Promise.all(send.map((t) => seatSignalErrno(signalUserFor(signer, t), t, signal)));
  return { send, sent: errnos.map((e) => e === null), errnos };
}

/**
 * T306 · 补刀之后的复查：`targets` 里还活着的进程 pid（组目标 `-pgid` 数组内成员，正 pid 数它自己；僵尸不算）。
 * ps 读不到 ⇒ null（答不出，不编一个 0）。
 */
export async function survivingMembers(targets: readonly number[]): Promise<number[] | null> {
  const rows = await readProcessTable();
  if (!rows) return null;
  const groups = new Set(targets.filter((t) => t < 0).map((t) => -t));
  const pids = new Set(targets.filter((t) => t > 0));
  return rows.filter((r) => (groups.has(r.pgid) || pids.has(r.pid)) && !r.stat.startsWith("Z")).map((r) => r.pid);
}

/** 补刀的目标：重读的树在前（第一个是会话自己的组）、TERM 打过而此刻重读不到的补在后面；没有活的（且不是以席位身份起的）⇒ null，不发。 */
export async function escalationTargets(k: KillTree, scope: ProcSignalScope): Promise<number[] | null> {
  const targets = [...new Set([...(await treeOf(k, scope)).targets, ...k.termTargets])];
  return k.user || targets.some(targetAlive) ? targets : null;
}
