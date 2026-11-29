/**
 * "这场会议该拿谁的声纹库去认人" —— 库按 **team** 存，会议按**项目**跑，这里是两者唯一的接缝。
 *
 * 单拎成一个纯函数，是因为这条规则决定的是**谁的录音会被拿去认谁**：写歪了不是少认几个人，
 * 是把甲组的人的声音样本送进乙组的会议。它值得能被直接断言，而不是埋在接线里靠读代码确认。
 */

/** admin 组的 id —— 与 `db.createTeam(name, isAdmin)` 里那个固定值同源。 */
const ADMIN_TEAM_ID = "team-admin";

/**
 * 规则只有两条：
 *  ① 项目开放给了哪些组 → 就用那些组的库；
 *  ② 一个组都没有 → 退到**发起人自己所属的组**。
 *
 * 第 ② 条不是锦上添花：主项目**永远**不进 `team_projects`（它只对 admin 组可见），
 * 没有这条兜底的话，主项目里录的每一场会都永远匹配不到任何人 —— 而那恰恰是开会最多的地方。
 *
 * 两条都不会把甲组的录音带进乙组的会：候选只可能来自"这个项目所属的组"或"发起人自己的组"。
 *
 * **admin 组永远被剔除**（review #8 major）：它是系统组 —— 服务端对它的所有子路由一律
 * 返回 `admin_team`，团队管理面板也不展示它，**声纹根本存不进去**。把一个注定为空的组
 * 放进池里不是"多一层兜底"，是**让人以为有兜底**：主项目会议要认人，就得先建一个普通组
 * 并把自己加进去。这里剔除它，是为了让"池为空"这件事在代码上就说得通，而不是靠读的人
 * 自己去发现那一格永远是空的。
 *
 * （另一条路是放开 admin 组的声纹注册 —— 那要改 Teams 的可见性设计，属产品决定，不在这里做。）
 */
export function poolTeamIds(opts: { projectTeamIds: readonly string[]; submitterTeamIds: readonly string[] }): string[] {
  const base = opts.projectTeamIds.length > 0 ? opts.projectTeamIds : opts.submitterTeamIds;
  return [...new Set(base)].filter((id) => id !== ADMIN_TEAM_ID);
}
