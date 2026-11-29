/**
 * 项目列表的分组判据 —— 零 import 纯函数，**双端共用**。
 *
 * 为什么值得为一行条件单开一个模块：这条判据在 web 与 iOS 上各写过一遍，然后就漂了
 * （2026-07-30 实测）——
 *   web ：`pinnedList.length > 0 && others.length > 0`（主项目**不算**置顶）
 *   iOS ：`pinnedCount > 0`，而 `pinnedCount = main + pinned`（主项目**算**置顶）
 * 差别在"一个置顶都没有、但有主项目 + 普通项目"这一格：web 不画线，iOS 画一条 ——
 * 而 T36 的验收项写的是「一个置顶都没有时不画」。同一个概念两端各写一份，就是这个下场。
 */

/**
 * 置顶组与普通组之间那条分割线该画在**哪个下标之前**；`null` = 不画。
 *
 * 语义（T36，Ethan 2026-07-30）：
 *  - 线分隔的是「置顶」与「非置顶」，所以**必须真的有置顶项**才画 —— 主项目恒在最上，
 *    它自己不构成"置顶组"（否则每个只有主项目 + 普通项目的工作区都会平白多一条线）。
 *  - **两侧都要有内容**：没有普通项目时也不画 —— 一条悬空的线只是噪声。
 *  - 位置在 `main + pinned` 之后：主项目视觉上与置顶块同处顶部，线落在它们与普通项目之间。
 */
export function pinnedDividerIndex(mainCount: number, pinnedCount: number, otherCount: number): number | null {
  const main = Math.max(0, mainCount | 0);
  const pinned = Math.max(0, pinnedCount | 0);
  const other = Math.max(0, otherCount | 0);
  return pinned > 0 && other > 0 ? main + pinned : null;
}

/**
 * 2026-09-27 Ethan（直改）· 一组项目（rail / 侧栏当前列出来的那几个）还挂着的 ask 卡总数 —— web rail 的 Project 页签、
 * iOS 底部 Work 格的总数徽标。加数就是各行自己的序号徽标（`ProjectInfo.pendingAsks`），所以总数永远等于列表里看得见的那几枚之和。
 */
export function totalPendingAsks(projects: ReadonlyArray<{ pendingAsks?: number }>): number {
  return projects.reduce((n, p) => n + Math.max(0, p.pendingAsks ?? 0), 0);
}

// ─── 2026-10-17 Ethan（直改）· 非置顶区的「临时浮顶」判据（双端唯一出处）─────────────────
/**
 * 非置顶区内的浮顶秩：ask 卡在场 = 2 > 未读对勾亮着 = 1 > 其余 = 0。两种浮顶都只在非置顶区内挪
 * （不跻身主项目 / 真置顶），条件消失（卡处理完 / 项目被打开 ⇒ 对勾灭）自然落回原位。
 * `unread` 由调用方用 `projectIsUnread` 算好传进来（它要 seen 水位与当前项目；本文件零 import）。
 */
export function floatRank(p: { pendingAsks?: number }, unread: boolean): number {
  return (p.pendingAsks ?? 0) > 0 ? 2 : unread ? 1 : 0;
}

/** 非置顶区的比较器：浮顶秩降序，同秩按调用方的稳定次序（两端都是目录创建时间）。 */
export function compareFloating<T extends { pendingAsks?: number }>(a: T, b: T, isUnread: (p: T) => boolean, tieBreak: (a: T, b: T) => number): number {
  return floatRank(b, isUnread(b)) - floatRank(a, isUnread(a)) || tieBreak(a, b);
}

// ─── T257 · 新建项目的「归属组」判据（双端唯一出处）──────────────────────────
/**
 * 为什么也放这个文件：与上面那条分割线判据同一个病族 —— 这条口径此前两端各写一份，然后漂了。
 *   web ：跟随 rail 当前组，admin 组 ⇒ 不带 teamId（语义对）
 *   iOS ：自己造了一套 chips，`teams.filter((t) => !t.isAdmin)` 把 Admin 整个滤掉，
 *         当前组是 Admin 时缺省**静默回落到第一个普通组** ⇒ 在 Admin 组里建的项目被建进了别的 team
 *         （Ethan 2026-08-14 在 Space 主机上撞到的正是这一格）。
 *
 * 口径（AUDIT qmu8kmts66WFyCij6R3KNYDAA）：
 *   ① **Admin 是一档**，不是被滤掉的档 —— 它代表「不挂任何普通组」＝只有 owner / admin 组成员可见；
 *   ② 缺省 = rail 当前组（Admin 也算）；
 *   ③ 当前组不在可选集合里时回落 **Admin**，绝不拿「第一个普通组」兜底；
 *   ④ 选中 Admin（或没得选）⇒ 发出去的载荷**不带 teamId**，与服务端 `http.ts` 建项路由
 *      `if (team && !team.isAdmin) addTeamProject(...)` 同口径（传 admin id 与不传等价）。
 *
 * 刻意用结构化入参而不 import `Team`：本文件保持零运行时 import（见文件头）。
 */
export interface TeamChoice {
  id: string;
  isAdmin: boolean;
}

/** 新建项目时可选的归属组：**全部**组，Admin 恒在首位（它是「不挂普通组」那一档）。 */
export function createTeamChoices<T extends TeamChoice>(teams: readonly T[]): T[] {
  return [...teams.filter((t) => t.isAdmin), ...teams.filter((t) => !t.isAdmin)];
}

/** 缺省选中的组 id：当前组（Admin 也算）→ 回落 Admin → 回落首档 → 无组可选时 null。 */
export function defaultCreateTeamId<T extends TeamChoice>(teams: readonly T[], activeTeamId: string | null): string | null {
  const choices = createTeamChoices(teams);
  return (
    choices.find((t) => t.id === activeTeamId)?.id ??
    choices.find((t) => t.isAdmin)?.id ??
    choices[0]?.id ??
    null
  );
}

/** 建项请求里的归属载荷：Admin / 未知 id / null ⇒ 不带 teamId（= 不挂任何普通组）。 */
export function createTeamPayload<T extends TeamChoice>(teams: readonly T[], teamId: string | null): { teamId?: string } {
  const team = teamId ? teams.find((t) => t.id === teamId) : undefined;
  return team && !team.isAdmin ? { teamId: team.id } : {};
}
