/**
 * 定时任务的**纯逻辑事实源** —— 零 import，双端 + 服务端共用，也是 `pnpm smoke:cron` 直接
 * 跑的那份代码（不在测试里重写一遍，那是同义反复）。
 *
 * 这里只放"算出来的东西"：调度形状、下次触发时刻、展示文案、入参归一。
 * 建表、定时器、发消息都在服务端那层。
 *
 * **时间一律按服务器本地墙钟**（Studio 与 daemon 同机，`StudioConfig.timezone`）。
 * 用 `Date` 的 `setHours/setDate` 而不是自己算毫秒：跨月、跨年、夏令时都由平台按
 * **墙钟语义**处理 —— "每天 9:30" 在 DST 切换那天仍然是 9:30，而不是"上次 +86400000"。
 */

// ── 调度形状 ────────────────────────────────────────────────────────────────

/**
 * 只做预设三档（2026-07-30 用户拍板：不要 cron 表达式输入框）。
 * 三档都是**绝对时刻**语义而不是"从上次起算"——这正是它能重启不丢的原因：
 * 下次时刻可以从"现在"重新算出来，不依赖任何进程内状态。
 */
export type CronSchedule =
  | { kind: "daily"; hour: number; minute: number }
  /** weekday: 0=周日 … 6=周六（与 `Date.getDay()` 同口径） */
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  /** 每 N 小时的整点档：触发于 0、N、2N… 点的第 `minute` 分 */
  | { kind: "interval"; hours: number; minute: number };

/**
 * "每 N 小时"只提供 **24 的约数**。
 *
 * 不是偷懒：取 5 这类非约数时，一天的槽位是 0/5/10/15/20 点，末尾到次日 0 点只隔 4 小时 ——
 * 用户以为"每 5 小时"，实际每天有一次间隔不对。约数保证任意相邻两次都恰好隔 N 小时。
 */
export const CRON_INTERVAL_CHOICES = [1, 2, 3, 4, 6, 8, 12] as const;

/** 每项目的任务数上限（防误建一堆把引擎道占死；超限服务端明确报错）。 */
export const MAX_CRON_JOBS_PER_PROJECT = 20;

export const CRON_WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/**
 * 两端**共用**的时/分预设（review #2 minor）。
 *
 * 各自在自己文件里写一份的下场已经踩过：web 给了每 5 分钟共 12 档、iOS 只给了 7 档 ——
 * 于是 web 建的 `:25` 任务在 iOS 上编辑时"一个分钟都没选中"，而那个时刻是完全合法的
 * （`normalizeCronSchedule` 收 0–59）。与 T36 那条分割线是同一类错，规矩也一样：
 * **双端判据/选项必须同源**。
 */
export const CRON_HOUR_CHOICES: readonly number[] = Array.from({ length: 24 }, (_, i) => i);
/** 分钟逐分 0–59（2026-10-26 Ethan：5 分一档不够用；`normalizeCronSchedule` 本就收 0–59）。 */
export const CRON_MINUTE_CHOICES: readonly number[] = Array.from({ length: 60 }, (_, i) => i);

/** 定时消息挂在 `ChatMessage.meta.cron` 上的那点东西（hub 写、两条执行路都读）。 */
export interface CronMessageMeta {
  jobId?: string;
  title?: string;
  expiresAt?: number;
}

export function cronMetaOf(meta: Record<string, unknown> | null | undefined): CronMessageMeta | null {
  const raw = meta?.["cron"];
  return raw && typeof raw === "object" ? (raw as CronMessageMeta) : null;
}

/** T350 · 一轮定时任务在 Logs 里的状态（`meta.cronRun.state`）。 */
export type CronRunState = "running" | "done" | "stopped" | "failed" | "deferred";
export const CRON_RUN_STATES: readonly CronRunState[] = ["running", "done", "stopped", "failed", "deferred"];

/**
 * T350 · 任务 Logs 里「一轮定时任务」那一行的标记（`ChatMessage.meta.cronRun`）。
 * 项目房由 hub `postCronTaskLog` 写（一轮一条、原地更新）。Assistant 房由席位写在它对定时指令的那条回复上。
 * 两端按它判断这一行有没有回复按钮，并取任务名、状态和结束时间。没有这个标记的行（Auto-Run 的过程输出、老服务端的行）不能回复。
 */
export interface CronRunMeta {
  jobId: string;
  title: string;
  state: CronRunState;
  /** 这一轮结束的时刻（epoch ms）。在跑的行没有。 */
  endedAt?: number;
}

export function cronRunMetaOf(meta: Record<string, unknown> | null | undefined): CronRunMeta | null {
  const raw = meta?.["cronRun"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const jobId = typeof o["jobId"] === "string" ? o["jobId"] : "";
  const title = typeof o["title"] === "string" ? o["title"] : "";
  const state = CRON_RUN_STATES.find((s) => s === o["state"]);
  if (!jobId || !state) return null;
  const endedAt = typeof o["endedAt"] === "number" && Number.isFinite(o["endedAt"]) ? o["endedAt"] : undefined;
  return { jobId, title, state, ...(endedAt !== undefined ? { endedAt } : {}) };
}

/** T350 · 任务行 id 的形状（消息 id）。token 的 `m` 声明、推送载荷的 `row`、`task.reply` 的 `row` 都按它收。relay notify.ts 有同规则的手抄副本。 */
export const TASK_ROW_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** T350 · 行内回复的正文上限（字符）。 */
export const TASK_REPLY_MAX_CHARS = 4000;

/**
 * T350 · 行内回复串的标记（`ChatMessage.meta.logReply`）：这条消息是对任务行 `row` 的回复，或 AI 对那条回复的回答。
 * 带这个标记的消息都在任务房。两端把它们挂在那一行下面，不当作独立的行。
 */
export interface LogReplyMeta {
  row: string;
}

export function logReplyOf(meta: Record<string, unknown> | null | undefined): LogReplyMeta | null {
  const raw = meta?.["logReply"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = (raw as Record<string, unknown>)["row"];
  return typeof row === "string" && TASK_ROW_ID_RE.test(row) ? { row } : null;
}

/** T350 · 这一行此刻能不能回复：`none` = 不是任务行，`running` = 这一轮还在跑（按钮置灰），`ready` = 可以回复。 */
export type TaskReplyAvailability = "none" | "running" | "ready";
export function taskReplyAvailability(meta: Record<string, unknown> | null | undefined): TaskReplyAvailability {
  if (logReplyOf(meta)) return "none";
  const run = cronRunMetaOf(meta);
  if (!run) return "none";
  return run.state === "running" ? "running" : "ready";
}

/**
 * 这条定时指令**已经过期**（= 到了下一次触发时刻还没轮到它执行）。
 *
 * 判据下沉到 shared 是因为它有**两条执行出口**：引擎路径的持有队列（`dropStaleCronHeld`）
 * 与 maintain 的助手路径（`discussionText` / `hasNewDiscussion`）。此前只有前者认这条，
 * 于是主项目/maintain 上"助手忙很久 ⇒ 几发定时指令全进时间线、之后一起被读到"，
 * 正是用户拍板要避免的堆积（review #2 major）。
 *
 * 人手打的消息（无 `meta.cron`）**永不过期** —— 过期只是定时任务的概念。
 */
export function isExpiredCronMessage(meta: Record<string, unknown> | null | undefined, nowMs: number): boolean {
  const cron = cronMetaOf(meta);
  return !!cron && typeof cron.expiresAt === "number" && cron.expiresAt <= nowMs;
}

// ── 归一化（服务端信任边界）──────────────────────────────────────────────────

const clampInt = (v: unknown, lo: number, hi: number): number | null => {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  const i = Math.floor(n);
  return i >= lo && i <= hi ? i : null;
};

/**
 * 把线上传来的调度对象归一成合法形状；任何一处不合法 → `null`（调用方拒收）。
 * **不做"猜一个默认值"**：一个被猜出来的定时任务会在你不知情的时刻跑起来。
 */
export function normalizeCronSchedule(raw: unknown): CronSchedule | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const minute = clampInt(o["minute"], 0, 59);
  if (minute === null) return null;
  if (o["kind"] === "daily") {
    const hour = clampInt(o["hour"], 0, 23);
    return hour === null ? null : { kind: "daily", hour, minute };
  }
  if (o["kind"] === "weekly") {
    const hour = clampInt(o["hour"], 0, 23);
    const weekday = clampInt(o["weekday"], 0, 6);
    return hour === null || weekday === null ? null : { kind: "weekly", weekday, hour, minute };
  }
  if (o["kind"] === "interval") {
    const hours = clampInt(o["hours"], 1, 23);
    if (hours === null || !(CRON_INTERVAL_CHOICES as readonly number[]).includes(hours)) return null;
    return { kind: "interval", hours, minute };
  }
  return null;
}

// ── 下次触发时刻 ────────────────────────────────────────────────────────────

/**
 * 严格晚于 `fromMs` 的下一个触发时刻。
 *
 * **"严格晚于"是承重的**：`next_run_at` 落库后，触发时我们用 `nextCronRun(schedule, now)`
 * 重算下一次。若写成"≥"，正好卡在整分钟触发的那一发会算回同一时刻 —— 于是同一分钟内
 * 反复触发，直到系统时钟走过这一分钟。
 */
export function nextCronRun(schedule: CronSchedule, fromMs: number): number {
  const at = new Date(fromMs);
  if (schedule.kind === "daily") {
    at.setHours(schedule.hour, schedule.minute, 0, 0);
    if (at.getTime() <= fromMs) at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  if (schedule.kind === "weekly") {
    at.setHours(schedule.hour, schedule.minute, 0, 0);
    // 先挪到本周的目标星期几，再看是否已过（getDay 在 setDate 之后会自动更新）
    at.setDate(at.getDate() + ((schedule.weekday - at.getDay() + 7) % 7));
    if (at.getTime() <= fromMs) at.setDate(at.getDate() + 7);
    return at.getTime();
  }
  // interval：当天的槽位是 0、N、2N…；都过了就取次日 0 点那一档
  at.setMinutes(schedule.minute, 0, 0);
  for (let h = 0; h < 24; h += schedule.hours) {
    at.setHours(h);
    if (at.getTime() > fromMs) return at.getTime();
  }
  at.setHours(0);
  at.setDate(at.getDate() + 1);
  return at.getTime();
}

/**
 * 启动时的"跳过错过的点"（用户拍板：不补跑）。
 * 把一个**已经过期**的 `nextRunAt` 向前滚到下一个未来时刻；本来就在未来则原样返回。
 *
 * 与运行期 tick 刻意分开：运行期的迟到（服务器卡了几十秒）**应该照常触发**，
 * 混成同一条判据会让一次 GC 停顿变成静默漏跑。
 */
export function rollForwardMissed(schedule: CronSchedule, nextRunAt: number, nowMs: number): number {
  return nextRunAt > nowMs ? nextRunAt : nextCronRun(schedule, nowMs);
}

// ── 展示 ────────────────────────────────────────────────────────────────────

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** 调度的人类可读形态（双端同一份，避免两处文案漂移）。 */
export function describeCronSchedule(s: CronSchedule): string {
  const hm = `${pad2(s.kind === "interval" ? 0 : s.hour)}:${pad2(s.minute)}`;
  if (s.kind === "daily") return `Every day at ${hm}`;
  if (s.kind === "weekly") return `Every ${CRON_WEEKDAY_LABELS[s.weekday] ?? "?"} at ${hm}`;
  return s.hours === 1 ? `Every hour at :${pad2(s.minute)}` : `Every ${s.hours}h at :${pad2(s.minute)}`;
}

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAY_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

/**
 * 确认卡上的整句说法（2026-10-12 Ethan：定时任务卡「看了不明所以」）：中 / 英各一份，不用 `6h` / `:05` 这种缩写；
 * 每 N 小时列出一天里的各个时刻（多于 6 个只列前 3 个）。列表行仍用短的 `describeCronSchedule`。
 */
export function describeCronScheduleLong(s: CronSchedule, lang: "zh" | "en"): string {
  const zh = lang === "zh";
  if (s.kind === "daily" || s.kind === "weekly") {
    const hm = `${pad2(s.hour)}:${pad2(s.minute)}`;
    if (s.kind === "daily") return zh ? `每天 ${hm}` : `Every day at ${hm}`;
    return zh ? `每${WEEKDAY_ZH[s.weekday] ?? "?"} ${hm}` : `Every ${WEEKDAY_EN[s.weekday] ?? "?"} at ${hm}`;
  }
  if (s.hours === 1) {
    if (s.minute === 0) return zh ? "每小时整点" : "Every hour, on the hour";
    return zh ? `每小时的第 ${s.minute} 分钟` : `Every hour, at ${s.minute} minutes past`;
  }
  const slots = Array.from({ length: Math.floor(24 / s.hours) }, (_, i) => `${pad2(i * s.hours)}:${pad2(s.minute)}`);
  const sep = zh ? "、" : ", ";
  const shown = slots.length <= 6 ? slots.join(sep) : `${slots.slice(0, 3).join(sep)}…`;
  return zh ? `每 ${s.hours} 小时一次（${shown}）` : `Every ${s.hours} hours (${shown})`;
}

/** 确认卡上「下次运行」的绝对时刻（按本机墙钟，与 `nextCronRun` 同一时区）：`10月13日 周二 09:00` / `Tue Oct 13, 09:00`。 */
export function describeCronRunAt(ms: number, lang: "zh" | "en"): string {
  const d = new Date(ms);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (lang === "zh") return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAY_ZH[d.getDay()]} ${hm}`;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
  return `${CRON_WEEKDAY_LABELS[d.getDay()]} ${month} ${d.getDate()}, ${hm}`;
}

/** "下次触发"的相对展示：`in 3h 12m` / `in 45m` / `due now`。 */
export function describeNextRun(nextRunAt: number, nowMs: number): string {
  const ms = nextRunAt - nowMs;
  if (ms <= 0) return "due now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `in ${h}h` : `in ${h}h ${m}m`;
}
