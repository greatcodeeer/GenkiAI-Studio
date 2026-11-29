/**
 * 2026-09-19 Ethan（直改）· Assistant「此刻在忙 / 在等人答」的**唯一口径**，双端共用。
 *
 * 判据本来就存在，只是此前抄在三处（web `StaffAvatar`、iOS `StaffAvatar`，以及这次要上状态色的两侧
 * Assistant 行）：忙 = 服务端 `runtime.busy`（任何房，起轮/落轮各广播一次）**或**本房的实时轮
 * （活跃房才有 turn / aiTyping / 排队灯可看）；等 = 活跃房里挂着 ask 卡。抄第四遍就该收口，于是收在这里。
 */
import { DEFAULT_CHAT_ROOM, type ProjectStatusTone } from "./types.js";
import { staffRoomKey, type StaffInfo } from "./protocol.js";
import { aiActiveInRoom, useActiveProjectStore } from "./stores.js";

/** 这只席位此刻有轮在跑 / 在排。 */
export function useStaffBusy(staff: StaffInfo): boolean {
  const roomKey = staffRoomKey(staff.id);
  const busyLocal = useActiveProjectStore((s) => s.projectId === roomKey && (aiActiveInRoom(s, DEFAULT_CHAT_ROOM) || s.turn.queued === true));
  return busyLocal || staff.runtime?.busy === true;
}

/** 这只席位的房此刻挂着 ask 卡。活跃房看本地的卡；非活跃房看服务端 `runtime.pendingAsks`
 *  （2026-09-27 起随 staff 帧下发；老服务端不带 ⇒ 仍只有活跃房能亮，从前的半边口径）。 */
export function useStaffWaiting(staff: StaffInfo): boolean {
  const roomKey = staffRoomKey(staff.id);
  const waitingLocal = useActiveProjectStore((s) => s.projectId === roomKey && s.asks.length > 0);
  return waitingLocal || (staff.runtime?.pendingAsks ?? 0) > 0;
}

/** 这只席位的房此刻有定时任务带起的轮在跑。活跃房看本地 `cronRunning`（与任务钮 `taskLive` 同一格）；
 *  非活跃房看服务端 `runtime.taskLive`（2026-10-13 起随 staff 帧下发；老服务端不带 ⇒ 只有活跃房能亮）。 */
export function useStaffTaskLive(staff: StaffInfo): boolean {
  const roomKey = staffRoomKey(staff.id);
  const liveLocal = useActiveProjectStore((s) => s.projectId === roomKey && s.cronRunning.length > 0);
  return liveLocal || staff.runtime?.taskLive === true;
}

/** Assistant 行状态色的类别（web rail 与 iOS 侧栏同用，与项目行 `projectStatusTone` 共用一张色表）。
 *  2026-10-13 Ethan：挂着 ask 卡 = waiting（橙，压过其余）；定时任务在跑 = task（蓝）；只有普通 chat 轮 = chat（绿）。 */
export function useStaffStatusTone(staff: StaffInfo): ProjectStatusTone | null {
  const busy = useStaffBusy(staff);
  const waiting = useStaffWaiting(staff);
  const task = useStaffTaskLive(staff);
  if (waiting) return "waiting";
  if (task) return "task";
  return busy ? "chat" : null;
}

/**
 * 2026-09-27 Ethan（直改）· 这只席位的房里还挂着几张 ask 卡 —— Assistant 行序号徽标的数，也是页签 / 底部 tab 总数的加数。
 * 服务端 `runtime.pendingAsks` 是权威值（任何房都有，与项目行的 `pendingAsks` 同一口取数）；老服务端不带这一格 ⇒
 * 回落到活跃房本地的卡数（`activeRoomId` / `activeAsks` 取自 activeProject store；非活跃房 0）。
 */
export function staffPendingAsks(staff: StaffInfo, activeRoomId: string | null, activeAsks: number): number {
  return staff.runtime?.pendingAsks ?? (activeRoomId === staffRoomKey(staff.id) ? activeAsks : 0);
}

/** 单只席位的卡数（行徽标）。 */
export function useStaffPendingAsks(staff: StaffInfo): number {
  const roomKey = staffRoomKey(staff.id);
  const localAsks = useActiveProjectStore((s) => (s.projectId === roomKey ? s.asks.length : 0));
  return staffPendingAsks(staff, roomKey, localAsks);
}

/** 一组席位（页签 / 底部 tab 列出来的那几只）的卡数之和。 */
export function useStaffPendingAsksTotal(staffs: StaffInfo[]): number {
  const activeRoomId = useActiveProjectStore((s) => s.projectId);
  const activeAsks = useActiveProjectStore((s) => s.asks.length);
  return staffs.reduce((n, sf) => n + staffPendingAsks(sf, activeRoomId, activeAsks), 0);
}
