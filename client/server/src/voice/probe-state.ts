/**
 * 平台语音面探针的**当前**结论（2026-09-20，audit @ c5e6df71 #1 major 之后从 `studio.ts` 的闭包里提出来）。
 *
 * 为什么要单独一个对象：原先两个位（`platformMeetingOk` / 「探针答过没有」）散在 `startStudio` 的闭包里，
 * 既没法从外面驱动状态迁移、也就写不出行为级用例——那一版只能拿源码正则当锚，而锚证明不了「成功之后再断」
 * 会不会退回错话（那条恰恰是 audit 点出来的真 bug）。提成一个几十行的纯状态对象之后，四种迁移
 * （启动扑空→成功、成功→掉线、平台可达但没配 key、老 relay 挡路）都能在冒烟里真跑一遍。
 *
 * 判据只有一条要守住：这里存的是**此刻**问到的结论，不是「曾经成功过」。写成单向置位的那一版，
 * 首次成功之后隧道掉线就会把「通道断了」说成「你没配 key」——pioneer Space 撞见的正是这句错话的另一半。
 */
export interface VoiceProbeHealth {
  /** 这一发探针**问到平台了没有**（恰好 401 = 请求真到了平台；传输异常 / 非-401 一律 false）。 */
  ok: boolean;
  /** 平台说会议 diarize 代理可用（配了 OpenAI key 且 `/voice/meeting` 那条路真通）。 */
  meeting: boolean;
  /** T351 · 平台说 Teams 参会按场的火山 key 可用（配了火山账号密钥且 `/voice/meetbot` 那条路真通）。老调用方不给 ⇒ 按没有。 */
  meetbot?: boolean;
  /** 平台说 Assistant 回复朗读能合成（配了火山 key 且 `/voice/speech` 那条路真通）。老调用方不给 ⇒ 按没有。 */
  speech?: boolean;
}

/** 会议代理此刻的三态：问不到平台 ⇒ 未知；问到了且平台说有 ⇒ 可用；问到了但平台说没有 ⇒ 确认没有。 */
export type MeetingProbeVerdict = "unknown" | "available" | "absent";

export class VoiceProbeState {
  private reachableNow = false;
  private meetingNow = false;
  private meetbotNow = false;
  private speechNow = false;

  /** 每一发探针都改写（不是单向闸）。回「会议这一位翻了没有」，让调用方决定要不要打日志。 */
  apply(h: VoiceProbeHealth): { meetingFlipped: boolean; meetbotFlipped: boolean } {
    const before = this.meetingOk;
    const meetbotBefore = this.meetbotOk;
    this.reachableNow = h.ok;
    this.meetingNow = h.meeting;
    this.meetbotNow = h.meetbot === true;
    this.speechNow = h.speech === true;
    return { meetingFlipped: before !== this.meetingOk, meetbotFlipped: meetbotBefore !== this.meetbotOk };
  }

  /** 此刻问得到平台没有。启动快速重试循环读它（问到一次就回落常规周期）。 */
  get reachable(): boolean {
    return this.reachableNow;
  }

  /** 会议代理此刻可用 —— **闸门**读它（不可用照旧拒，录音留「重新处理」把手）。 */
  get meetingOk(): boolean {
    return this.reachableNow && this.meetingNow;
  }

  /** T351 · Teams 参会此刻能不能经平台拿 key。问不到平台 ⇒ false（入口不出现；已经在场的那一场不受影响，它手里有 key）。 */
  get meetbotOk(): boolean {
    return this.reachableNow && this.meetbotNow;
  }

  /** 朗读此刻能不能合成。问不到平台 ⇒ false（两端不画朗读键；缓存里有的声音照样能放，只是入口不出现）。 */
  get speechOk(): boolean {
    return this.reachableNow && this.speechNow;
  }

  /** **拒收时说哪一句**读它：`unknown` ⇒「还没就绪，等一下再点」；`absent` ⇒「去配 key / 更新 relay」。 */
  get meeting(): MeetingProbeVerdict {
    if (!this.reachableNow) return "unknown";
    return this.meetingNow ? "available" : "absent";
  }
}
