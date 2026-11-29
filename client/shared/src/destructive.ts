/**
 * **破坏性操作的确认文案 —— 单一事实源**（bugfind #1 @ `3034a276`）。
 *
 * ## 这个文件为什么存在
 * 用户报的是"iOS 的 cron 删除没有二次确认"。但根因不是"cron 少了个确认"，而是
 * **全仓没有「破坏性操作必须确认」这条可执行的规则**：`不可撤销` / `不可逆` / `破坏性`
 * 这些词在代码里到处都是，**每一处都是局部注释，没有一条是约束**。
 * 于是加不加确认全凭写那行的人当时的判断 ——
 *
 * | 有确认 | 无确认（bugfind 扫出来的） |
 * |---|---|
 * | 删 team、删项目、移出成员、丢弃会议录音、Restart services、放弃变更 | 删 cron、删声纹、删队列条目、重置模拟器 |
 *
 * 这正是本仓最近几轮 review 反复栽的形态：**原则只写在注释里，没落到代码上**。
 * 这个文件把它变成一件**做得到的事**。
 *
 * ## 为什么文案也要收敛在这里，而不是各端各写
 * 两端（web / iOS）是两份手写实现。同一个动作各写一份文案，必然漂开 ——
 * 一边说"确定删除吗"、另一边说"这将永久删除且无法恢复"，同一件事两种口径、两种严重程度。
 * 本仓已经为「两端各拼一份必然漂开」付过好几次代价（mcp-config、cron schedule 档位……）。
 *
 * ## 文案的写法：**说代价，不说"你确定吗"**
 * "Are you sure?" 训练人闭着眼点确认。每一条都要答出"点下去之后我失去什么、能不能拿回来"。
 */

import type { ConfirmSpec } from "./stores.js";

/**
 * 删除一条定时任务。
 *
 * **这一条的代价与其他几处不在一个量级**：声纹能重录、队列条目能重提，
 * 而定时任务是"你以为它每天在跑"的东西 —— 误删之后**不会有任何东西提醒你它没了**，
 * 你只会在某天发现某件事很久没发生过。`ws-hub.ts` 里那句
 * "明确报错而不是静默丢：定时任务是'你以为它在跑'的东西，静默失败最伤"说的是同一件事，
 * 只不过当时说的是写入侧。
 */
export function confirmDeleteCronJob(title: string): ConfirmSpec {
  return {
    title: `Delete "${title}"?`,
    body: "This scheduled task stops running immediately and cannot be restored — nothing will remind you later that it is gone.",
    confirmLabel: "Delete",
    danger: true,
  };
}

/** 任务面的「停下全部任务」（2026-10-25）。代价：Auto-Run 当前轮被打断、它正做的那一项下次从头重跑；在途的定时任务轮被取消，
 *  这一发的结果不会再有。排队条目与定时计划本身都不动 —— 文案把这两头都说清，免得人以为连队列 / 定时也被清了。 */
export function confirmStopAllTasks(): ConfirmSpec {
  return {
    title: "Stop every running task?",
    body: "Auto-Run stops now; the item it is working on restarts from scratch next time. A scheduled-task turn in flight is cancelled and this run's result is lost. Queued items and the schedules themselves stay as they are.",
    confirmLabel: "Stop all",
    danger: true,
  };
}

/** 删除某个成员的声纹。可以重录，但重录要本人再念一遍，不是零成本。 */
export function confirmDeleteVoicePrint(memberName: string): ConfirmSpec {
  return {
    title: `Delete ${memberName}'s voice sample?`,
    body: "Meetings will stop matching them by voice until someone records a new sample for them.",
    confirmLabel: "Delete",
    danger: true,
  };
}

/** 删掉自己的复刻音色（Teams 参会的「我的声音」）。可以重录，重录要本人再念一遍。 */
export function confirmRemoveMyVoice(): ConfirmSpec {
  return {
    title: "Remove your voice?",
    body: "You can record it again later.",
    confirmLabel: "Remove",
    danger: true,
  };
}

/** 删除一个队列条目（Feature / Bug）。它带着 detail 与 runLog 一起没。 */
export function confirmDeleteQueueItem(title: string): ConfirmSpec {
  return {
    title: `Delete "${title}"?`,
    body: "The item and its run history are removed from the queue. This cannot be undone.",
    confirmLabel: "Delete",
    danger: true,
  };
}

/** 删除一条便签（T258 · Notepad）。它是**项目内共享**的那一份：删掉，别人屏幕上也当场没了。
 *  空便签不走这条（没有内容可丢，问一句只是噪声）—— 调用方自己判。 */
export function confirmDeleteNote(): ConfirmSpec {
  return {
    title: "Delete this note?",
    body: "The note disappears for everyone on this project. This cannot be undone.",
    confirmLabel: "Delete",
    danger: true,
  };
}

/**
 * 重置模拟器。**这一条不是"删一行记录"，是抹掉整台设备的内容** ——
 * 装好的 App、登录态、本地数据全没。iOS 那边此前只把它标成红色按钮
 * （`destructiveButtonIndex`），**红色是提示，不是确认**。
 */
export function confirmResetSimulator(): ConfirmSpec {
  return {
    title: "Reset the simulator?",
    body: "Everything on the simulated device is erased — installed apps, signed-in state and local data. The device is restored to a clean state.",
    confirmLabel: "Reset",
    danger: true,
  };
}

/**
 * 重置 web 预览的访问凭证（2026-10-23 Ethan）。凭证跨 dev server 重启保留、只有这一下才换：
 * 发出去的链接、开着的标签页、浏览器里的 cookie 当场全部失效 —— 收不回来，所以先问。
 */
export function confirmResetPreviewAccess(): ConfirmSpec {
  return {
    title: "Reset preview access?",
    body: "Preview links shared earlier and tabs that are open now lose access at once. Open the preview again from this menu to get the new link.",
    confirmLabel: "Reset",
    danger: true,
  };
}
