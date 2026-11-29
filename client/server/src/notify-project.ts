/**
 * 项目级推送的**唯一扇出口**（APNs + Web Push 双通道同内容同扇出）。
 *
 * 从 `main.ts` 里搬出来的理由与 `cli-usage.ts` 的 `createUsageNotifier` 一模一样：
 * 收件人口径是**能被冒烟反复驱动才证得出来**的东西 —— "认不出提问者就回全员"、
 * "静音语义不变"、"两条通道收件人恒等"这三条，锁在启动函数的闭包里就只能靠读代码相信。
 * 这里只组装判据；真服务由 `main.ts` 接进来。
 */
import type { PushNote } from "./push.js";

/** 一条通道要提供的两个投递面（APNs 与 Web Push 各实现一份，形状相同）。 */
export interface PushChannel {
  notifyProject(projectId: string, note: PushNote): void;
  notifyUsers(userIds: readonly string[], projectId: string, note: PushNote): void;
}

export interface ProjectNotifierDeps {
  /** 项目可见成员（**不减静音**）—— 用来判"这个 id 还算不算这个项目的人"。 */
  visibleUserIds(projectId: string): readonly string[];
  /** 推送收件人（可见成员 **减静音**）—— `db.pushTargetsForProject` 的口径。 */
  audibleUserIds(projectId: string): readonly string[];
  /** 盖在每条通知上的标题（恒 = 「项目名 [Space]」，studio.ts 经 `roomPushTitle` 拼；2026-09-10 Ethan 加 Space 名）。 */
  projectTitle(projectId: string): string;
  apns: PushChannel;
  web: PushChannel;
}

export interface ProjectNotifier {
  notifyProject(projectId: string, note: PushNote): void;
  notifyUsers(userIds: readonly string[], projectId: string, note: PushNote): void;
  notifyAskers(userIds: readonly string[], projectId: string, note: PushNote): void;
  /** 显式受众、**不回落全员**（2026-09-25 决议 38；audit @ 65863bd6 #0）：只推「还在项目可见成员里且没静音」的这几个人，
   *  一个都不剩 ⇒ 谁都不推 —— 用在只有指定的人**点得动**的卡（root 审批卡 ⇒ owner）：卡本身仍在房间里对成员可见，
   *  推给点不动的人只是噪声，回全员更是把「只推 owner」这条契约自己撕了。 */
  notifyAudience(userIds: readonly string[], projectId: string, note: PushNote): void;
}

export function createProjectNotifier(deps: ProjectNotifierDeps): ProjectNotifier {
  // 项目推送统一格式（2026-08-14 Ethan 拍板；2026-09-10 加 Space 名）：title 恒=「项目名 [Space]」、body 恒=状态一句话。
  // 在唯一扇出口盖章，调用点一律不再自拟 title——否则每个调用点都是一处会漂的副本。
  const stamp = (projectId: string, note: PushNote): PushNote => ({ ...note, title: deps.projectTitle(projectId) });

  const notifyProject = (projectId: string, note: PushNote): void => {
    const stamped = stamp(projectId, note);
    deps.apns.notifyProject(projectId, stamped);
    deps.web.notifyProject(projectId, stamped);
  };

  return {
    notifyProject,
    /** 按人投递（人类 @ 成员）——与 notifyProject 同双通道，只是扇出面收窄到点名的人。
     *  **刻意绕过静音**（"有人 @ 你"那条通道，见 push.ts 顶部）。 */
    notifyUsers: (userIds, projectId, note) => {
      const stamped = stamp(projectId, note);
      deps.apns.notifyUsers(userIds, projectId, stamped);
      deps.web.notifyUsers(userIds, projectId, stamped);
    },
    /**
     * T156 · **只推给提问的那几个人**（chat 回答完毕 / chat 轮引出的 ask 卡）。
     *
     * 三条口径都压在这一个漏斗里，调用方只管把 id 递进来：
     *
     * ① **认不出提问者就回全员**（Ethan 2026-08-23 拍板）—— cron 触发的轮、提问者已被移出
     *    team，都算"认不出"。宁可多推一次，也不让一条回答静默地谁都没收到。判据是
     *    "还在不在项目可见成员里"，**不是**"传没传 id"：传了个已离队的 id 同样回全员。
     * ② **静音语义不变**：`notifyUsers` 那条通道刻意绕过静音，直接拿来收窄就等于顺手把
     *    静音一起改了。这里先按"可见成员减静音"过一道，被静音的提问者与改动前一样收不到。
     * ③ 全被静音 ⇒ **谁都不推**，不退回全员 —— 那才是"静音语义不变"：他自己关的。
     */
    notifyAskers: (userIds, projectId, note) => {
      const visible = new Set(deps.visibleUserIds(projectId));
      const known = [...new Set(userIds)].filter((id) => visible.has(id));
      if (known.length === 0) {
        notifyProject(projectId, note);
        return;
      }
      const audible = new Set(deps.audibleUserIds(projectId));
      const targets = known.filter((id) => audible.has(id));
      if (targets.length === 0) return;
      const stamped = stamp(projectId, note);
      deps.apns.notifyUsers(targets, projectId, stamped);
      deps.web.notifyUsers(targets, projectId, stamped);
    },
    // 与 notifyAskers 同一口径过滤（可见 ∩ 非静音），唯一区别：**没有「认不出就回全员」那一步**。
    notifyAudience: (userIds, projectId, note) => {
      const visible = new Set(deps.visibleUserIds(projectId));
      const audible = new Set(deps.audibleUserIds(projectId));
      const targets = [...new Set(userIds)].filter((id) => visible.has(id) && audible.has(id));
      if (targets.length === 0) return;
      const stamped = stamp(projectId, note);
      deps.apns.notifyUsers(targets, projectId, stamped);
      deps.web.notifyUsers(targets, projectId, stamped);
    },
  };
}
