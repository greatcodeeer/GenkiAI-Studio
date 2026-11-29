/**
 * 定时任务的**在途账本** —— 一发 cron（内建动作的子进程 / 独立席位的一次性轮）从起跑到收口之间，kv 里有它的一条记录。
 *
 * 为什么要落库：在途这件事从前只活在内存里（动作是一个没人持有的 Promise，席位轮是 `CronSeat.turns`）。Studio 一重启，
 * 新进程不知道上一个进程有哪几发没跑完 —— 日志里只有 `fired`、没有收口行，任务也不会再跑。记录跟着 sqlite 过重启，
 * 新进程启动时读到的每一条「不是本进程写的」记录，就是上一个进程没收口的一发（调度器据此给处置，见 `scheduler.ts`）。
 *
 * 一条任务同一时刻至多一条记录（key = `cron-run:<jobId>`）：席位每项目只有一发在途，动作有「上一发还在跑就不起第二个」的闸。
 * 记录带 `interrupted` = 上一个进程走了优雅关停、亲手标过；不带 = 它没来得及标（被强杀 / 崩溃）—— 两种都算被打断，处置行里分开写。
 *
 * key 按 jobId（不是 projectId）：删项目 / 删任务都不会顺手清掉它，「任务已经不在了」这个结论由启动时的处置行给出。
 */
import { randomBytes } from "node:crypto";
import type { StudioDb } from "../db.js";
import { createLogger } from "../log.js";

const log = createLogger("cron");

export const CRON_RUN_KV_PREFIX = "cron-run:";

export interface CronRunInterruption {
  /** 关停受理的那一刻（ms） */
  at: number;
  /** 那一刻这一发已经跑了多久 */
  ms: number;
  /** 动作专有：关停时 Studio 有没有亲手杀子进程（不杀：子进程不在 Studio 的进程组里收尾，重启后由新进程接管） */
  childKilled?: boolean;
  /** 动作专有：关停窗口里上一个进程亲眼看到子进程被信号打死（收口行它已经写了）—— 下一个进程不必再去找这个子进程。 */
  childExit?: { exitCode: number | null; signal: string | null };
}

export interface CronRunRecord {
  jobId: string;
  projectId: string;
  title: string;
  createdBy: string;
  kind: "action" | "turn";
  /** 这一发对应的调度时刻（ms）。重启后的重跑沿用被打断那一发的值 —— 重跑绑在同一次调度上。 */
  scheduledAt: number;
  /** 1 = 到点的那一发；2 = 重启后补的那一次重跑。 */
  attempt: number;
  startedAt: number;
  /** 写下这条记录的 Studio 进程 —— 启动时据它分辨「上一个进程留下的」。 */
  studioPid: number;
  /** 那个进程这一次启动的随机标识：pid 号会被复用（机器重启后同一个启动序列常常拿到同一个号），只比 pid 会把上一个进程的记录认成自己的。 */
  studioBoot?: string;
  turnId?: string;
  action?: string;
  childPid?: number;
  /** 动作专有：子进程 stderr 落的临时文件（子进程活过重启时，收口的那个进程读尾巴、删文件）。 */
  stderrPath?: string;
  /** T315 · 动作专有：脚本的临时快照（`snapshotActionScript`）；子进程活过重启时由收口的那个进程删。 */
  scriptSnapshot?: string;
  interrupted?: CronRunInterruption;
}

/** 一发 cron 绑定的那一次调度：哪个时刻、第几次尝试。 */
export interface CronOccurrence {
  scheduledAt: number;
  attempt: number;
}

type LedgerDb = Pick<StudioDb, "kvGet" | "kvSet" | "kvDel" | "kvByPrefix">;

function parseRecord(raw: string | null): CronRunRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CronRunRecord> | null;
    if (!v || typeof v.jobId !== "string" || typeof v.projectId !== "string" || typeof v.startedAt !== "number") return null;
    if (v.kind !== "action" && v.kind !== "turn") return null;
    return {
      ...(v as CronRunRecord),
      title: typeof v.title === "string" ? v.title : "",
      createdBy: typeof v.createdBy === "string" ? v.createdBy : "",
      scheduledAt: typeof v.scheduledAt === "number" ? v.scheduledAt : v.startedAt,
      attempt: typeof v.attempt === "number" && v.attempt >= 1 ? v.attempt : 1,
      studioPid: typeof v.studioPid === "number" ? v.studioPid : 0,
    };
  } catch {
    return null;
  }
}

export class CronRunLedger {
  /** 调度器在同步触发链路外圈武装的那一次调度（jobId → occurrence）；席位 / 动作在 `begin` 时取走。 */
  private armed = new Map<string, CronOccurrence>();

  constructor(
    private db: LedgerDb,
    private pid: number = process.pid,
    private boot: string = randomBytes(6).toString("hex"),
  ) {}

  /** 这条记录是不是本进程（这一次启动）写下的。 */
  private mine(record: CronRunRecord): boolean {
    return record.studioPid === this.pid && record.studioBoot === this.boot;
  }

  /**
   * 在 `fn`（同步的触发链路）执行期间，把这条任务这一发绑定的调度告诉账本。
   * 走带外是因为触发链路中间隔着只认 `CronJob` 的入口（hub 的 fire），多传一个参数过不去。
   */
  withOccurrence<T>(jobId: string, occurrence: CronOccurrence, fn: () => T): T {
    this.armed.set(jobId, occurrence);
    try {
      return fn();
    } finally {
      this.armed.delete(jobId);
    }
  }

  /** 记下一发起跑。没人武装调度（不经调度器的直接调用）⇒ 当作第一次尝试、调度时刻取 `fallbackScheduledAt`。 */
  begin(run: Omit<CronRunRecord, "scheduledAt" | "attempt" | "studioPid" | "studioBoot">, fallbackScheduledAt: number): CronRunRecord {
    const occurrence = this.armed.get(run.jobId) ?? { scheduledAt: fallbackScheduledAt, attempt: 1 };
    const record: CronRunRecord = { ...run, scheduledAt: occurrence.scheduledAt, attempt: occurrence.attempt, studioPid: this.pid, studioBoot: this.boot };
    this.write(record);
    return record;
  }

  /** 只改本进程写下的那条（上一个进程留下的记录不归这里动）。 */
  patch(jobId: string, patch: Partial<CronRunRecord>): void {
    const current = this.get(jobId);
    if (!current || !this.mine(current)) return;
    this.write({ ...current, ...patch });
  }

  /** 这一发收口了：摘掉本进程写下的那条。 */
  end(jobId: string): void {
    const current = this.get(jobId);
    if (!current || !this.mine(current)) return;
    this.del(jobId);
  }

  get(jobId: string): CronRunRecord | null {
    try {
      return parseRecord(this.db.kvGet(`${CRON_RUN_KV_PREFIX}${jobId}`));
    } catch (err) {
      log.warn("cron run ledger failed", { op: "read", jobId, err: String(err) });
      return null;
    }
  }

  /** 上一个进程留下的在途记录（不是本进程写的每一条）。读不出来的脏值当场清掉，不让它每次启动都被数一遍。 */
  leftovers(): CronRunRecord[] {
    const out: CronRunRecord[] = [];
    let rows: Array<{ key: string; value: string }> = [];
    try {
      rows = this.db.kvByPrefix(CRON_RUN_KV_PREFIX);
    } catch (err) {
      log.warn("cron run ledger failed", { op: "scan", err: String(err) });
      return out;
    }
    for (const row of rows) {
      const record = parseRecord(row.value);
      if (!record) {
        try {
          this.db.kvDel(row.key);
        } catch {
          /* 清不掉就留着，下次启动再试 */
        }
        continue;
      }
      if (!this.mine(record)) out.push(record);
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** 处置完一条上一个进程留下的记录：摘掉它 —— 除非本进程已经为同一条任务写了新的一发（那条不许碰）。 */
  dropLeftover(jobId: string): void {
    const current = this.get(jobId);
    if (!current || this.mine(current)) return;
    this.del(jobId);
  }

  /** 把上一个进程留下的记录过继给本进程（子进程活过了重启、由本进程接着看管）。 */
  adopt(record: CronRunRecord): void {
    const next: CronRunRecord = { ...record, studioPid: this.pid, studioBoot: this.boot };
    delete next.interrupted;
    this.write(next);
  }

  private write(record: CronRunRecord): void {
    try {
      this.db.kvSet(`${CRON_RUN_KV_PREFIX}${record.jobId}`, JSON.stringify(record));
    } catch (err) {
      // 账本写不进去不许连累这一发本身：记一行，任务照跑（代价是这一发被重启打断时不留痕）
      log.warn("cron run ledger failed", { op: "write", jobId: record.jobId, err: String(err) });
    }
  }

  private del(jobId: string): void {
    try {
      this.db.kvDel(`${CRON_RUN_KV_PREFIX}${jobId}`);
    } catch (err) {
      log.warn("cron run ledger failed", { op: "delete", jobId, err: String(err) });
    }
  }
}
