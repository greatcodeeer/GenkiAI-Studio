/** 2026-10-10 · Assistant 邮箱（research/asst-mailbox-plan-2026-10-10.md §3.1）：每位成员在自己 Space 里选一个名字，
 *  邮箱 = `<名字>@<space>.rsi.am`。这一份校验 web / iOS（即时报错）、Studio（激活 API）、relay（登记簿）共用 ——
 *  各抄一份必然漂。规则：小写字母 / 数字开头结尾，中间可带 `.` `-`，3–32 字，不许连续 `.`（Cloudflare 规则 literal
 *  不做子地址，所以也不许 `+`）。保留名撞的是邮件惯例地址（postmaster / abuse …）与 Space 的系统保留表。 */

export const MAILBOX_LOCAL_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
export const MAILBOX_LOCAL_MIN = 3;
export const MAILBOX_LOCAL_MAX = 32;
export const MAILBOX_NAME_RULE = "3–32 characters: lowercase letters, numbers, dots or hyphens; must start and end with a letter or number.";

/** 与 relay `SYSTEM_RESERVED`（portal.ts）同一份 Space 保留名 + 邮件惯例地址。 */
export const MAILBOX_RESERVED: ReadonlySet<string> = new Set([
  // 邮件惯例（RFC 2142 等）
  "postmaster", "abuse", "hostmaster", "webmaster", "security", "noc", "root", "mailer-daemon",
  "noreply", "no-reply", "support", "info", "billing", "sales", "help", "contact", "admin", "administrator", "i",
  // Space 系统保留（relay portal.ts SYSTEM_RESERVED）
  "www", "api", "auth", "login", "logout", "mail", "smtp", "imap", "ftp", "ns", "dns",
  "static", "assets", "cdn", "status", "health", "healthz", "register", "relay", "portal",
  "console", "dashboard", "docs", "blog", "shop", "store", "test", "staging", "zion", "memory",
]);

/** 形状问题（不查保留表）：null = 合格。调用方先 `trim().toLowerCase()`。 */
export function mailboxLocalShapeProblem(local: string): string | null {
  if (local.length < MAILBOX_LOCAL_MIN) return `At least ${MAILBOX_LOCAL_MIN} characters.`;
  if (local.length > MAILBOX_LOCAL_MAX) return `At most ${MAILBOX_LOCAL_MAX} characters.`;
  if (!MAILBOX_LOCAL_RE.test(local)) return MAILBOX_NAME_RULE;
  if (local.includes("..")) return "No consecutive dots.";
  return null;
}

/** 形状 + 保留名：null = 合格。 */
export function mailboxLocalProblem(local: string): string | null {
  const shape = mailboxLocalShapeProblem(local);
  if (shape) return shape;
  if (MAILBOX_RESERVED.has(local)) return "That name is reserved.";
  return null;
}

/** 规范化：去首尾空白、小写。校验前调；入库 / 建规则用规范化后的值。 */
export function normalizeMailboxLocal(raw: string): string {
  return raw.trim().toLowerCase();
}

/** `cool@mars.rsi.am` 拆成 { local, tenant }（只认 `<local>@<tenant>.<baseDomain>` 一层）；不成形 ⇒ null。 */
export function splitMailboxAddress(address: string, baseDomain: string): { local: string; tenant: string } | null {
  const at = address.indexOf("@");
  if (at <= 0) return null;
  const local = address.slice(0, at).toLowerCase();
  const domain = address.slice(at + 1).toLowerCase();
  const suffix = "." + baseDomain.toLowerCase();
  if (!domain.endsWith(suffix)) return null;
  const tenant = domain.slice(0, -suffix.length);
  if (!tenant || tenant.includes(".") || !/^[a-z0-9-]+$/.test(tenant)) return null;
  if (mailboxLocalShapeProblem(local)) return null;
  return { local, tenant };
}
