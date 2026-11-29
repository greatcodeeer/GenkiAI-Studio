/**
 * Space 命名判据 —— **与 relay `src/portal.ts` 里的同名函数逐字同源**。
 *
 * relay 是独立部署、不依赖本包（它只带 `ws`），所以这里是一份**复制**：两处函数源文本要逐字相同，
 * 没有检查对拍两处，改一边要手工改另一边。网页端内联的是 relay 那份原文；iOS App 不建 Space，不用它。
 * 服务端仍是最终裁判：本地判据只是省一次往返。
 */

/** 页面上常驻的命名要求（达标时显示这句；不达标时被具体原因顶替）。 */
export const SPACE_NAME_RULE = "Start with a letter, then lowercase letters or numbers — at least 6, no hyphens or other symbols.";

/** 命名形状不达标的**具体原因**（用户可见文案）；null = 形状达标（长度下限另判）。 */
export function spaceNameShapeProblem(sub: string): string | null {
  if (!sub) return "Enter a name.";
  // 大写单独给一条**准确**的原因：落进下面那条通用字符规则的话，用户会看到
  //「no spaces or symbols」——他打的既不是空格也不是符号，那句话帮不上任何忙。
  if (/[A-Z]/.test(sub)) return "Lowercase only — capital letters aren't allowed.";
  if (/-/.test(sub)) return "Hyphens aren't allowed — letters and numbers only.";
  if (/[^a-z0-9]/.test(sub)) return "Letters a–z and numbers only — no spaces or symbols.";
  if (/^[0-9]/.test(sub)) return "Start with a letter, not a number.";
  if (sub.length > 30) return "At most 30 characters.";
  return null;
}

export function spaceNameProblem(sub: string): string | null {
  const shape = spaceNameShapeProblem(sub);
  if (shape) return shape;
  if (sub.length < 6) return "At least 6 characters — " + (6 - sub.length) + " to go.";
  return null;
}

/**
 * 目录里的本地命名闸：保留名（服务端签发给这个邮箱的）豁免 ≥6 下限，但字符集一条都不豁免
 * —— 与网页 `problemOf` 同形。
 */
export function spaceNameProblemFor(sub: string, exempt: readonly string[]): string | null {
  const shape = spaceNameShapeProblem(sub);
  if (shape) return shape;
  return exempt.includes(sub) ? null : spaceNameProblem(sub);
}

/**
 * 这台 Studio 在**浏览器标题栏与左栏顶部**显示的名字（Ethan 2026-09-09：「web 的标题栏不要只显示
 * GenkiAI Studio，这样显示：GenkiAI · olaf369」）。
 *
 * 名字取 `ServerMeta.tenant` —— 租户机的 relay 租户名（就是 Space 的子域，如 `olaf369`）。
 * 母舰没有这一位（它不是任何人的 Space），保持原来的「GenkiAI Studio」不变：那里并没有一个
 * 叫得出的 Space 名可填，硬编一个反而是骗人。标签页标题（`document.title`）用这一个函数；
 * web 左栏顶部（2026-10-17 Ethan）改成「标题 = Space 名、副标题小字 GenkiAI」，名字取同一只 `studioSpaceName`
 *（母舰没有名字 ⇒ 标题写 Studio），显示层的首字母规则只在这一处。
 */
export function studioSpaceName(tenant?: string | null): string | null {
  const name = (tenant ?? "").trim();
  // 首字母抬成大写（Ethan 2026-09-20：「这样看起来更和谐」）。**纯显示层**：Space 子域本身
  // 仍只收小写（`spaceNameShapeProblem`），登录 / 目录 / 校验里拿的都还是服务端认的那串原文，
  // 这里改的只是标题怎么排版 —— 别顺手把名字本身大写了，那会把一台机器改姓。
  return name ? `${name.charAt(0).toUpperCase()}${name.slice(1)}` : null;
}

export function studioTitle(tenant?: string | null): string {
  const name = studioSpaceName(tenant);
  return name ? `GenkiAI · ${name}` : "GenkiAI Studio";
}

/** 标签页标题里「有东西等你确认」的尾缀（Ethan 2026-09-12：「如果有卡片弹出，就在标题栏结尾加上 🟠」）。 */
export const ATTENTION_MARK = "🟠";

/**
 * **浏览器标签页**的标题（Ethan 2026-09-12）：`studioTitle` 之后，只要这个人**可见的房间里还挂着 ask 卡**
 * 就缀一个 ` 🟠` —— `GenkiAI · pioneer 🟠`，切到别的标签页也能一眼看出有东西要确认。
 *
 * 判据就是服务端随 auth.ok / proj 帧下发的 `askBadge`（ws-hub.askBadgeFor：按连接人算的、可见的、
 * 还挂着 ask 卡的房间数；项目房与席位房都算，app 图标角标同一事实源）—— 不在端上自己数
 * `pendingAsks`，两条通道永远同一个数。`null` = 老服务端不下发 / 尚未收到 ⇒ 不缀。
 * 只给标签页用：左栏顶部（`rail-title`）仍是 `studioTitle`，那里旁边就是项目列表的角标，再缀一个是噪声。
 */
export function studioTabTitle(tenant: string | null | undefined, askBadge: number | null | undefined): string {
  const base = studioTitle(tenant);
  return typeof askBadge === "number" && askBadge > 0 ? `${base} ${ATTENTION_MARK}` : base;
}
