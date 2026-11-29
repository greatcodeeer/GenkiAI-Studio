/**
 * 共享域的可见性判据（2026-09-17 Ethan 拍板直改）—— 纯函数，无 IO，可单测。
 *
 * 参考挂载（`crossRead`）不看受众：2026-10-01 Ethan 拍板，owner 把项目放进同一个开了 crossRead 的域就是授权，
 * 成员项目互相只读挂载，不再要求 `usersForProject(reader) ⊆ usersForProject(target)`（`domains/seat.ts siblingIdsFor`）。
 */

/** 域对某个观察者可见与否的**唯一**判据（2026-09-17 review #22）：`visibleProjectIds === null` = admin，看见全部域
 *  （含零成员域）；否则某个成员 ∈ visibleProjectIds 才可见（并集规则）。`Hub.assembleDomains`（ws-hub.ts）与
 *  `StaffManager.domainRootsFor`（staff/manager.ts）都必须走这一枚 —— 同一事实只许一个判据，不得各留内联副本。 */
export function domainVisibleTo(memberIds: readonly string[], visibleProjectIds: ReadonlySet<string> | null): boolean {
  if (visibleProjectIds === null) return true;
  for (const id of memberIds) if (visibleProjectIds.has(id)) return true;
  return false;
}
