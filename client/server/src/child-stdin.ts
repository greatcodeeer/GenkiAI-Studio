/**
 * 子进程 stdin 的 EPIPE 吸收器。
 *
 * 事故（2026-08-13 06:51:31Z）：`crypto-market` 的引擎轮 resume 失败 → `cancel(0, "resume_heal")`
 * 关 stdin 并杀树，那一刻**整个 Studio 进程**带着裸 `Error: write EPIPE` 退出，pm2 拉起后
 * `reconcileOnBoot` 把另一个项目（`genkiai-main`）正在跑的 2 条队列项一起还原成 pending ——
 * 一个项目的会话故障连坐了所有并发 Auto-Run。
 *
 * 机制：`stream.write()` 对管道是**异步**的。子进程刚死时 `writable === true`、
 * `destroyed === false`（守卫全部放行），`write()` 也不抛（try/catch 全部落空），错误在
 * 下一跳以 `error` 事件回到 `child.stdin` 上。Node 对没有 `error` 监听者的流一律升级为
 * uncaughtException —— 于是"往一个刚死的子进程写字节"这件**必然会发生**的事，成了能杀掉
 * 守护进程的全局故障。已用最小样例复现：writable=true → write() 不抛 → UNCAUGHT EPIPE。
 *
 * 因此凡是会往 stdin 写的 spawn 点，都必须在拿到 child 的同一处挂上这个吸收器。写失败的
 * 语义早已由各自的 `close`/`error`/看门狗 路径覆盖（轮会被 reject 或 resolve），这里只负责
 * 让它**留在那条会话里**，不要外溢成进程级异常。
 */
import type { ChildProcess } from "node:child_process";
import { createLogger } from "./log.js";

const log = createLogger("child-stdin");

/**
 * 挂上 stdin 的 error 吸收器。幂等无关紧要（每次 spawn 都是新流），但必须**紧跟 spawn**，
 * 早于任何一次 write —— 晚挂一拍就存在无监听窗口。
 *
 * @param child spawn 出来的子进程，或经接入端起的 `TenantChild`（stdin 非 pipe 时本函数为空操作）
 * @param context 日志身份，出事时要能一眼指认是哪条会话的管道断了
 */
export function guardChildStdin(child: Pick<ChildProcess, "stdin" | "pid">, context: Record<string, unknown> = {}): void {
  const stdin = child.stdin;
  if (!stdin) return;
  stdin.on("error", (err: NodeJS.ErrnoException) => {
    // EPIPE/ERR_STREAM_DESTROYED = 对端已经不在了，这是取消/崩溃/自然退出的常态尾音，
    // 记 warn 即可；其余错误少见，同样吸收但值得在日志里显眼一点。
    const fields = { ...context, pid: child.pid ?? null, code: err.code ?? null, err: err.message };
    if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") log.warn("child stdin closed by peer", fields);
    else log.error("child stdin error", fields);
  });
}
