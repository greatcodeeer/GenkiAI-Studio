/**
 * T318 B1 · 席位换新进程时「哪几格变了」。
 *
 * 病灶（10-17 18:25 / 20:04 / 20:42、10-18 01:25 JST，genkiai-main）：四条 `CLI closed {reason:"model_rebuild"}`，model / effort 新旧相同，
 * 却走了 fresh 分支。对话席（chat/assistant.ts `ensureChatStream`）与引擎席（engine/project-session.ts）的复用判据各有十来格，算完折成一个布尔值，
 * cancel 只拿到 reason 字符串 —— 变的是 Library 勾选、Review 设置、权限还是共享域，收尾行读不出来。
 *
 * 这里只做一件事：两份同键快照逐格比，变了的格名按快照的键序列出；model / effort / provider 变了另带 from→to（其余格是修订号 / 指纹，
 * 新旧值本身读不出含义，名字就够）。结果经 `cancel(…, { rebuild })` 并进那只进程的收尾行（cli-session.ts `CancelFacts`）。
 */

export interface RebuildFacts {
  changed: string[];
  model?: { from: string; to: string };
  effort?: { from: string; to: string };
  provider?: { from: string; to: string };
}

/** 一格的快照值：字符串 / 数字 / 布尔 / null（指纹与修订号都是这几种）。 */
export type SeatSnapshot = Record<string, string | number | boolean | null>;

const FROM_TO = ["model", "effort", "provider"] as const;

export function rebuildFacts(prev: SeatSnapshot, next: SeatSnapshot): RebuildFacts {
  const changed = Object.keys(next).filter((k) => prev[k] !== next[k]);
  const out: RebuildFacts = { changed };
  for (const k of FROM_TO) {
    if (changed.includes(k)) out[k] = { from: String(prev[k]), to: String(next[k]) };
  }
  return out;
}
