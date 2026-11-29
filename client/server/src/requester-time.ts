/**
 * 席位对人报时用**请求人自己的时区**（Ethan 2026-10-07：席位常拿 UTC（`06:30Z`）回话，人还得自己换算）。
 *
 * 时区只有一个来源：客户端每次连 WS 时在查询串里带上本机的 IANA 时区
 * （`Intl.DateTimeFormat().resolvedOptions().timeZone`，web 与 iOS 共用 shared 的 `wsUrl()`），
 * 服务端校验后记进 `users.tz`，以最后连上的那台设备为准。没记到（这个人还没用新客户端连过）⇒
 * 退到 Studio 主机时区（`STUDIO_TZ`），报时行里写明那是主机时区。
 *
 * 报时行**每轮现算**，挂在每轮提示词的末尾；引擎系统提示里的时间块是建流那一刻的，会过期。
 * 这一行只是宿主给模型的输入：报时行、引擎与 Staff 的系统提示都写明不复述、不在回复末尾加报时；
 * 模型仍补出来时，落时间线的出口用 `stripEchoedClockLine` 剥掉（T303）。
 */

/** Studio 主机时区：`STUDIO_TZ`，没配 ⇒ Asia/Tokyo。`cfg.timezone` 就取这里，报时行的退路也取这里（不必逐层传 cfg）。 */
export function hostTimeZone(): string {
  return process.env["STUDIO_TZ"] ?? "Asia/Tokyo";
}

/** 时区名来自 URL 查询串，是对端可控输入：限长、限字符集，再交给 Intl 认。 */
const TZ_MAX = 64;
const TZ_OK = /^[A-Za-z0-9_+\-/]+$/;

/** 只认 Intl 认得的 IANA 时区名（含 `UTC`），返回规范写法；其余 ⇒ null。 */
export function validTimeZone(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > TZ_MAX || !TZ_OK.test(raw)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** WS 升级 URL 上的 `tz`；没有 / 不合法 ⇒ null（不覆盖已记的时区）。 */
export function timeZoneFromUrl(rawUrl: string | undefined): string | null {
  try {
    return validTimeZone(new URL(rawUrl ?? "/", "http://x").searchParams.get("tz"));
  } catch {
    return null;
  }
}

/** `UTC+08:00` / `UTC-04:00` / `UTC+00:00`（夏令时按 `now` 那一刻算）。 */
function offsetLabel(tz: string, now: Date): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
    .formatToParts(now)
    .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  return name === "GMT" ? "UTC+00:00" : name.replace("GMT", "UTC");
}

/** 某时区里的 `Wed 2026-10-07 15:30`。 */
export function formatLocalTime(now: Date, tz: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now).map((part) => [part.type, part.value]),
  );
  return `${p["weekday"]} ${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
}

/** 这一轮替谁回话：提问的人 / 启动 run 的人 / 定时任务的创建者。 */
export interface ClockPerson {
  name: string;
  tz?: string;
}

/**
 * 每轮的报时行（单独一行、以 `[Time]` 开头）。`person` 为 null 或没记到时区 ⇒ 主机时区，
 * 并写明「这个人自己的时区还不知道」，免得席位把主机时区当成对方的时区说。
 * 行里写明它只是输入、不复述，只在回复谈到时间时用这个时区：免得模型把它当回复格式，在回复末尾补一行（T303）。
 */
export function requesterClockLine(person: ClockPerson | null | undefined, now: Date = new Date(), hostTz: string = hostTimeZone()): string {
  const own = person?.tz ? validTimeZone(person.tz) : null;
  const tz = own ?? validTimeZone(hostTz) ?? "UTC";
  const whose = own && person
    ? `${person.name}'s local time`
    : person
      ? `Local time in the Studio host zone (${person.name}'s own zone is not known yet)`
      : "Local time in the Studio host zone";
  return `[Time] ${whose}: ${formatLocalTime(now, tz)} ${tz} (${offsetLabel(tz, now)}). The host adds this line, and it is input for you only. Do not repeat it, and do not end your reply with a [Time] line or any other time stamp. When your reply mentions a time, give it in this zone and name the zone (for example "15:30 ${tz}"). Convert UTC timestamps (ending in Z) and epoch milliseconds from tools, logs and files to this zone before you quote them. Do not reply in UTC unless the human asks for it.`;
}

/** 回复尾部的报时行：独占一行、行首最多 3 个空格（4 个起是 Markdown 缩进代码块，不算）、以 `[Time]` 起头
 *  （前面可带引用 / 强调 / 括号），行里有 `HH:MM`。 */
const ECHOED_CLOCK_TAIL = /(?:^|\n)[ ]{0,3}(?:[>*_`【（(-][ \t]*)*\[Time\][^\n]*\d{1,2}:\d{2}[^\n]*$/;

/** `text` 是否停在一个没收口的 ``` / ~~~ 代码块里（收口行只有围栏字符，同一字符、不短于开口）。 */
function endsInsideFence(text: string): boolean {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const fence = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence) continue;
    if (open === null) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length && line.trim() === fence) open = null;
  }
  return open !== null;
}

/**
 * 剥掉模型自己在回复末尾补的报时行（T303）。只剥**尾部成串**的整行；正文中段、行内引用 `[Time]` 的散文、
 * 代码块里的示例（缩进代码块、没收口的围栏代码块）一字不动。没剥到 ⇒ 原样返回同一个字符串。
 * 已知缺口：只认带 `[Time]` 的写法。模型换成别的报时页脚（例如只写「本地时间：…」）时这里拦不住，靠提示词契约。
 */
export function stripEchoedClockLine(text: string): string {
  let out = text.trimEnd();
  let stripped = false;
  for (;;) {
    const m = ECHOED_CLOCK_TAIL.exec(out);
    if (!m || endsInsideFence(out.slice(0, m.index))) break;
    out = out.slice(0, m.index).trimEnd();
    stripped = true;
  }
  return stripped ? out : text;
}

/** 宿主自己写给人看的时刻（例如 Auto-Run 停到几点）：`Wed 2026-10-07 15:30 Asia/Shanghai`，用这个人的时区；没记到 ⇒ 主机时区。 */
export function formatForPerson(ms: number, person: { tz?: string } | null | undefined, hostTz: string = hostTimeZone()): string {
  const tz = (person?.tz ? validTimeZone(person.tz) : null) ?? validTimeZone(hostTz) ?? "UTC";
  return `${formatLocalTime(new Date(ms), tz)} ${tz}`;
}
