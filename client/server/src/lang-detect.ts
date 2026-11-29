/**
 * 首次登录的 Output Lang 初值（2026-09-06 Ethan：「用户初次登录时要根据浏览器/手机语言设置初始语言，
 * 而不是完全默认英语」）。
 *
 * 判据只认请求头 `Accept-Language`（浏览器 / iOS URLSession 都按系统语言自动带；经 relay 的请求头原样透传）：
 * 按 q 值降序逐个看语言标签，遇到 zh* ⇒ "zh-CN"、en* ⇒ "en"；都不是（ja/ko/…）⇒ undefined（保持未设 = English 兜底，
 * 产品只支持中英）。只在 `users.lang` 为 NULL（从未选过）时写入 —— 用户在账号面板选过的语言永远不被覆盖。
 *
 * 自节点另有「新成员默认语言」（2026-11-05 Ethan，管理页 Members 分区）：凭邀请注册的新成员用它、不看浏览器语言，见 `nodeDefaultLang` 与 `AuthService.register`。
 */
import type { UserLang } from "@genkiai-studio/shared/types";

export function langFromAcceptLanguage(header: string | string[] | undefined | null): UserLang | undefined {
  const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
  if (!raw.trim()) return undefined;
  const tags = raw
    .split(",")
    .map((part, idx) => {
      const [tagRaw, ...params] = part.trim().split(";");
      const tag = (tagRaw ?? "").trim().toLowerCase();
      let q = 1;
      for (const p of params) {
        const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
        if (m) q = Number(m[1]);
      }
      return { tag, q: Number.isFinite(q) ? q : 0, idx };
    })
    .filter((t) => t.tag && t.tag !== "*" && t.q > 0)
    .sort((a, b) => b.q - a.q || a.idx - b.idx);
  for (const { tag } of tags) {
    if (tag === "zh" || tag.startsWith("zh-")) return "zh-CN";
    if (tag === "en" || tag.startsWith("en-")) return "en";
  }
  return undefined;
}

/** owner 在管理页选的「新成员默认语言」的 kv 键。 */
export const NODE_DEFAULT_LANG_KV = "node:default-lang";

/**
 * 自节点上新成员的 Output Lang 初值（管理页显示的也是它）：owner 选过的值；没选过 ⇒ 跟 owner 自己的 Output Lang；owner 也没有 ⇒ en（未设 Output Lang 的兜底）。
 * 只管凭邀请注册的新账号：首启的第一个账号还没有 owner 可跟，按浏览器语言；已有账号不受影响。节点形态不接 Google 登录（compose 没有这组配置），新账号只从注册来。
 */
export function nodeDefaultLang(db: { kvGet(key: string): string | null; listUsers(): ReadonlyArray<{ role: string; lang?: UserLang }> }): UserLang {
  const saved = db.kvGet(NODE_DEFAULT_LANG_KV);
  if (saved === "zh-CN" || saved === "en") return saved;
  return db.listUsers().find((u) => u.role === "owner" && u.lang)?.lang ?? "en";
}
