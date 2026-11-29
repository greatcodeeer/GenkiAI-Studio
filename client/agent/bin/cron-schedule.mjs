/**
 * cron-schedule — 定时任务时刻的**人类写法** → 服务端的 schedule 对象。
 *
 * 两个消费者共用这一份：`genkiai-cron` CLI（`--daily` / `--weekly` / `--every` 三枚旗）与 ask-user MCP 的 `cron_items` 工具
 *（`daily` / `weekly` / `every` 三个字段）。同一种写法两处各解一遍必然漂开 —— 模型在 CLI 帮助里学到的写法，到工具里也得原样成立。
 *
 * **合法性由服务端说话**（`normalizeCronSchedule` 是唯一事实源）—— 这里只做形状转换，不重复校验规则，也不本地兜底：
 * "每 5 小时"这类非 24 约数的拒绝理由只该有一处。写法不成形 ⇒ 抛 `Error`，消息不带旗名 / 字段名（CLI 与工具原样转述）。
 * 零依赖：CLI 在工作机上原样跑，MCP server 打包时把它捆进去。
 */

/** 周几的三字母写法（下标 = 服务端的 weekday，0 = 周日）。 */
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * 三种写法各一格（`null` / `undefined` / 空串 = 没给）；给了多格只认最前面那格（daily > weekly > every，CLI 一贯如此）。
 * 一格都没给 ⇒ `null`。
 *   daily  "09:30"         → { kind: "daily", hour, minute }
 *   weekly "mon@09:30"     → { kind: "weekly", weekday, hour, minute }
 *   every  "4h" | "4h:07"  → { kind: "interval", hours, minute }
 */
export function parseScheduleWriting({ daily = null, weekly = null, every = null } = {}) {
  const hhmm = (v) => {
    const m = String(v).match(/^(\d{1,2}):(\d{2})$/);
    if (!m) throw new Error(`bad time "${v}" — use HH:MM (e.g. 09:30)`);
    return { hour: Number(m[1]), minute: Number(m[2]) };
  };
  if (daily) return { kind: "daily", ...hhmm(daily) };
  if (weekly) {
    const m = String(weekly).match(/^([a-z]{3})@(\d{1,2}:\d{2})$/i);
    if (!m) throw new Error(`bad weekly "${weekly}" — use ddd@HH:MM (e.g. mon@09:30)`);
    const idx = WEEKDAYS.indexOf(m[1].toLowerCase());
    if (idx < 0) throw new Error(`bad weekday "${m[1]}" — sun mon tue wed thu fri sat`);
    return { kind: "weekly", weekday: idx, ...hhmm(m[2]) };
  }
  if (every) {
    const m = String(every).match(/^(\d{1,2})h(?::(\d{1,2}))?$/i);
    if (!m) throw new Error(`bad interval "${every}" — use Nh or Nh:MM (e.g. 4h, 4h:07)`);
    return { kind: "interval", hours: Number(m[1]), minute: Number(m[2] ?? 0) };
  }
  return null;
}

/** `--flag value` 的取值（旗不在、或它是最后一个参数 ⇒ null）。 */
export function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

/** CLI 的三枚时刻旗 → schedule（规则同 `parseScheduleWriting`；写法不成形抛 Error）。 */
export function parseScheduleFlags(args) {
  return parseScheduleWriting({ daily: flagValue(args, "--daily"), weekly: flagValue(args, "--weekly"), every: flagValue(args, "--every") });
}
