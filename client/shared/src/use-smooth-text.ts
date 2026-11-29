/**
 * useSmoothText — 流式文本的柔和呈现（web）。
 *
 * 服务端 delta 是 120ms 合批的"块"，直接渲染会一坨一坨往外蹦。这里做客户端防抖：
 * 目标文本只增不减时按 tick 逐步揭示，速率自适应 —— 落后越多每 tick 揭示越多
 * （gap/CATCH_UP，指数趋近），稳定态每批在几个 tick 内摊完；上限防积压狂飙，
 * 下限保证不龟速。目标被重置（新一条流 / 草稿被替换）时立即从头跟上。
 *
 * 有意用 setInterval 而非 rAF：节拍固定、与帧率无关；
 * tick 粒度由调用方选（web 33ms ≈ 30fps）。
 *
 * 揭示进度按流 key（草稿的 turnId）记在模块里：气泡在流式中途重挂载（web 开文件页签；独立草稿行换进本轮气泡）
 * 就从记下的位置接着揭示，不再从空串起步——
 * 否则已经看过的字先被吞掉，再按追赶速率快速重放一遍（Ethan 报：每切一次 tab 回复就重刷一遍）。
 */
import { useEffect, useRef, useState } from "react";

/** 每 tick 至少揭示的字符数（避免结尾几个字符拖泥带水）。 */
const MIN_STEP = 2;
/** 每 tick 至多揭示的字符数。2026-08-26（Meng：文字要"有节奏感地出来"）从 128 收到 48 ——
 *  128@33ms 意味着大段积压近乎整块倾泻，正是"网络怎么吐就怎么呈现"的观感来源；
 *  48 仍有 ~1450 字/秒 的追赶上限，不会龟速拖尾。 */
const MAX_STEP = 48;
/** 追赶系数：每 tick 揭示 gap 的 1/8（指数趋近，柔和收敛；同批把 6 放缓到 8）。 */
const CATCH_UP = 8;
/** 词边界收口的向后搜索窗（字符）：拉丁词整词露出，节奏来自词长的自然变化；
 *  CJK 无空格时窗内搜不到，退回逐字步进（中文逐字本来就顺）。 */
const WORD_SNAP_WINDOW = 12;
/** 记住揭示进度的流条数上限（按最近使用淘汰；流结束后的条目留着无害，下一条流 key 不同）。 */
const REVEALED_CAP = 16;
/** 流 key → 该流已揭示出来的文字。 */
const revealedByStream = new Map<string, string>();

function rememberRevealed(key: string, text: string): void {
  revealedByStream.delete(key);
  revealedByStream.set(key, text);
  if (revealedByStream.size > REVEALED_CAP) {
    const oldest = revealedByStream.keys().next().value;
    if (oldest !== undefined) revealedByStream.delete(oldest);
  }
}

/** `streamKey`：这条流的身份（草稿的 turnId）。给了才能在重挂载后接着揭示；不给 = 每次挂载从头揭示。 */
export function useSmoothText(target: string, active: boolean, tickMs = 33, streamKey?: string | null): string {
  const [shown, setShown] = useState(() => {
    if (!active) return target;
    // 流式中途挂载：这条流先前揭示到哪就从哪接着来（只认仍是目标前缀的那段）
    const prior = streamKey ? revealedByStream.get(streamKey) : undefined;
    return prior !== undefined && target.startsWith(prior) ? prior : "";
  });
  const shownRef = useRef(shown);
  const targetRef = useRef(target);
  targetRef.current = target;
  const keyRef = useRef(streamKey);
  keyRef.current = streamKey;

  // 目标不再是已显示内容的延伸（新流开始 / 内容被整体替换）→ 从头揭示
  if (active && !target.startsWith(shownRef.current)) {
    shownRef.current = "";
    setShown("");
  }

  useEffect(() => {
    if (!active) {
      // 非流式场景直接透传（终稿消息不经过揭示动画）
      if (shownRef.current !== targetRef.current) {
        shownRef.current = targetRef.current;
        setShown(targetRef.current);
      }
      return;
    }
    const timer = setInterval(() => {
      const full = targetRef.current;
      const cur = shownRef.current;
      const gap = full.length - cur.length;
      if (gap <= 0) return;
      const step = Math.min(MAX_STEP, Math.max(MIN_STEP, Math.ceil(gap / CATCH_UP)));
      let end = cur.length + step;
      // 词边界收口：截点落在词中间时向后找最近的空白，整词露出（节奏感 > 恒速）
      if (end < full.length && !/\s/.test(full[end] ?? "")) {
        const ws = full.slice(end, Math.min(full.length, end + WORD_SNAP_WINDOW)).search(/\s/);
        if (ws >= 0) end += ws + 1;
      }
      const next = full.slice(0, end);
      shownRef.current = next;
      if (keyRef.current) rememberRevealed(keyRef.current, next);
      setShown(next);
    }, tickMs);
    return () => clearInterval(timer);
  }, [active, tickMs]);

  return active ? shown : target;
}
