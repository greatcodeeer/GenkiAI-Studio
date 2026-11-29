/**
 * 朗读的原文：Assistant 房里每条 AI 回复一份，挂在回复**最末一行**（组尾）的消息 id 上。
 * 与 iOS 复制键的原文同一口径（`ChatRowsBuilder.copySources`）：同一位发言人折叠成的连发算一条回复，
 * 各行参与显示的正文段（交织消息逐段正文，工具总结行不算）按顺序以 `\u0000` 连起来；面板块与别人的话切断。
 * 服务端拿这份字再剥掉代码 / 链接 / 表格等不该念的（shared `speechText`）。
 * 席位房不是混语 team（`useMixedLangTeam` 恒 false），没有译文这一层。
 */
import { chatFaceOf, panelMetaOf, translateTextsOf, type ChatMessage } from "@genkiai-studio/shared";

/** `continues(i)` = 第 i 条正文是不是折叠续行（MessageList 的折叠判据，屏上看到的分组与这里一致）。 */
export function replySpeechSources(msgs: readonly ChatMessage[], continues: (index: number) => boolean): Map<string, string> {
  const out = new Map<string, string>();
  let chain: { tail: ChatMessage; texts: string[] } | null = null;
  const close = () => {
    if (chain) {
      const texts = chain.texts.filter((text) => text.trim());
      if (texts.length) out.set(chain.tail.id, texts.join("\u0000"));
    }
    chain = null;
  };
  msgs.forEach((m, i) => {
    // 工具 / 系统 / ask 这些提示行不进原文，也不在这里切断（续行判据自己会看到它们）
    if (m.kind !== "text") return;
    if (chatFaceOf(m) !== "ai" || panelMetaOf(m.meta)) {
      close();
      return;
    }
    const open = chain as { tail: ChatMessage; texts: string[] } | null;
    if (open && open.tail.authorId === m.authorId && continues(i)) {
      open.texts.push(...translateTextsOf(m));
      open.tail = m;
      return;
    }
    close();
    chain = { tail: m, texts: [...translateTextsOf(m)] };
  });
  close();
  return out;
}
