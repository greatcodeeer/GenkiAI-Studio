/**
 * T244 · 席位人格的**唯一来源**：文字脑（`seat.ts` 的 `staffSystemPrompt`）与语音脑（`voice/session.ts` 的 session instructions）
 * 同一份名字 / 定位 / 职责，不各抄一份——改这里两边一起变。
 */
import type { Staff } from "@genkiai-studio/shared/types";

/** 开场定位：这只席位是谁、活在哪。 */
export function staffIntroLine(staff: Staff): string {
  // 2026-09-11（直改⑳）· 共享给 team 的席位不是「一对一房间」：开场就说清房间里不止主人一人（细则在 seat.ts 的共享段）。
  if (staff.teamIds?.length) {
    return `你是 GenkiAI Studio 里的「${staff.name}」—— 这位主人的助理席位（Assistant），主人把你共享给了 team，房间里的 team 成员都能和你对话。你不是 project 引擎，也不是项目里的对话助手；你只活在这个房间里，长期在岗。`;
  }
  return `你是 GenkiAI Studio 里的「${staff.name}」—— 这位用户的私人助理席位（Assistant）。你不是 project 引擎，也不是项目里的对话助手；你只活在这个一对一房间里，长期在岗。`;
}

/** 主人配置的职责段（标题 + 正文；未填时的缺省话术也在这里）。 */
export function staffDutyLines(staff: Staff): string[] {
  return [`## 职责（主人配置）`, staff.prompt || "（主人尚未填写职责说明——按默认私人助理行事。）"];
}
