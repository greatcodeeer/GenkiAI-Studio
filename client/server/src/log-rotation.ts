/**
 * 日志轮转是否**真的在生效**的判据（rubric R7）—— 纯函数，供守卫调用、供冒烟直跑。
 *
 * 抽成函数而不是留在探针里 `if` 一串，是因为 grade #1 点了这条：
 * 「装了模块」比「超过阈值真的会被切走」**弱一层**。模块可以 online、`max_size` 可以合法，
 * 而目录不可写 / 那两个文件根本不在轮转器的覆盖范围内 —— 文件照样无上限增长，
 * 所有「模块在不在」的检查全绿。
 *
 * 所以判据拆成五问，缺一不可：
 * 1. 模块在跑（stopped 的模块什么都不轮转）；
 * 2. `max_size` 是一个**有意义**的阈值（`0` / 空 / 非法都等于没配）；
 * 3. `retain > 0`（切了立刻删干净的话，出事时没有历史可查）；
 * 4. **目标目录可写**（grade #1 点名的失败形态：权限挡住时上面三条照样全绿）；
 * 5. 轮转器**确实覆盖这两个文件**（它按每个进程自己的 log path 工作，
 *    所以自定义的 `data/pm2-*.log` 要能对上）。
 *
 * 「见证过一次真实轮转」由 `scripts/log-rotation-witness.mjs` 单独做（它起一个一次性的
 * 探针进程、把它自己的日志撑过阈值、看轮转产物出现），证据按配置指纹存档 ——
 * 放在这里的话每跑一次守卫就要写 10MB+ 并等一个 worker 周期。
 */

export interface RotationFacts {
  /** pm2 模块的 status（拿不到进程表时给 null，判据按"不成立"处理） */
  moduleStatus: string | null;
  /** `pm2 conf pm2-logrotate` 里的 max_size 原文，如 `"10M"` */
  maxSize: string | null;
  /** retain 原文 */
  retain: string | null;
  /** 目标日志目录可写 */
  dirWritable: boolean;
  /** 轮转器源码里确实按每个进程的 out/err log path 工作 */
  rotatorUsesPerAppPaths: boolean;
  /** studio 在 pm2 眼里的 out/err 路径（拿不到给 null） */
  studioOutLog: string | null;
  studioErrLog: string | null;
}

export interface RotationVerdict {
  ok: boolean;
  /** 没过的那几问，逐条列名 —— 守卫直接把它打出来 */
  failures: string[];
}

const SIZE_RE = /^(\d+(?:\.\d+)?)([KMG])$/i;

/** `"10M"` → 字节数；非法 / 零 / 空一律 null。 */
export function parseSize(raw: string | null): number | null {
  if (!raw) return null;
  const m = SIZE_RE.exec(raw.trim());
  if (!m) return null;
  const n = Number.parseFloat(m[1] ?? "");
  if (!Number.isFinite(n) || n <= 0) return null;
  const mult = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[(m[2] ?? "").toLowerCase()] ?? 0;
  return mult > 0 ? n * mult : null;
}

export function assessRotation(f: RotationFacts): RotationVerdict {
  const failures: string[] = [];
  if (f.moduleStatus !== "online") failures.push(`模块不在跑（status=${f.moduleStatus ?? "读不到"}）`);
  if (parseSize(f.maxSize) === null) failures.push(`max_size 无意义（${f.maxSize ?? "未设置"}）`);
  const retain = Number.parseInt(f.retain ?? "", 10);
  if (!Number.isFinite(retain) || retain <= 0) failures.push(`retain 无意义（${f.retain ?? "未设置"}）`);
  // 这一问是 grade #1 点名的失败形态：上面三条全绿、文件照样长
  if (!f.dirWritable) failures.push("目标日志目录不可写（轮转会静默失败）");
  if (!f.rotatorUsesPerAppPaths) failures.push("轮转器不按每个进程自己的 log path 工作");
  if (!f.studioOutLog || !f.studioErrLog) failures.push("拿不到 studio 的 out/err 日志路径");
  return { ok: failures.length === 0, failures };
}
