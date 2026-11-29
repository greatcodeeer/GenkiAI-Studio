/**
 * 「翻译」按钮的两端共用状态（2026-09-21 Ethan）：混语 team 里，chat 消息 / ask 卡 / Issue 卡都挂一颗
 * 「翻译」按钮 —— 点一下把这一条翻成**我的** Output Lang，再点回原文。译文只是显示稿：
 * 作答、编辑、@ 解析一律仍走原文。
 *
 * 挂不挂只看一道闸：team 里出现了不止一种语言（`ProjectInfo.teamLangs`）。不判内容、不自动翻；
 * 译文只活在这一条自己的组件状态里（没有跨消息的会话缓存，服务端有落盘缓存兜重复请求）。
 *
 * 聊天消息按**组**翻（2026-09-27 Ethan，归组见 ./translate-group.ts）：同一位发言人被折叠的连发共用一颗钮（人类气泡在组头、AI 回复在组尾），
 * 组里的行订阅同一格状态 —— 一次点击、一次请求、整组同一次提交里翻面。这一格随组里最后一行卸载而清掉，同样不是缓存。
 * 组里又来了一条（同一位发言人接着发）：已经翻好的那几条照旧显示译文，新来的先显示原文，钮回到「翻译」——
 * 再点一次只翻新来的。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, useAuthStore, useProjectsStore } from "./stores.js";
import { isMixedLangTeam, translateLabel } from "./text-lang.js";
import type { TranslateGroup } from "./translate-group.js";
import type { AskRequest } from "./types.js";

/** 这个项目的 team 里是否出现了不止一种语言（staff 房 / 老服务端 ⇒ false）。 */
export function useMixedLangTeam(projectId: string | null | undefined): boolean {
  const teamLangs = useProjectsStore((s) => (projectId ? s.projects.find((p) => p.id === projectId)?.teamLangs : undefined));
  return isMixedLangTeam(teamLangs);
}

export interface TranslateToggle {
  /** 挂不挂钮 */
  available: boolean;
  /** 此刻显示的是译文，且这一份正文都翻过了（钮上写「原文」）。组变长后已有的译文还显示着、新来的没翻 ⇒ false */
  on: boolean;
  busy: boolean;
  /** 上一次点击请求失败 —— 钮留着，可再点 */
  failed: boolean;
  /** 钮上的字：「翻译 / Translate」，显示译文时是「原文 / Original」 */
  label: string;
  toggle: () => void;
  /** 显示用取词：译文开着且这段有译文 ⇒ 译文，否则原文 */
  tr: (text: string) => string;
}

/** 一颗钮的状态。`done` = 译文（原文 → 译文），连同它对应的那份原文；正文变了（编辑 / 续写）就作废。
 *  成组的例外：组只是**变长**了（原来那份正文是现在这份的前缀）⇒ 已有的译文照旧算数，只差新来的那几条 */
interface ToggleState {
  shown: boolean;
  busy: boolean;
  /** 上一次点击请求失败 */
  failed: boolean;
  done: { source: string; map: Map<string, string> } | null;
}
const IDLE: ToggleState = { shown: false, busy: false, failed: false, done: null };

/** 同组的行共用的那一格：`项目 \u0000 组 key` → 状态 + 订阅它的行。有行订阅才有这一格，最后一行退订即删。 */
interface GroupCell {
  state: ToggleState;
  rows: Set<() => void>;
}
const groupCells = new Map<string, GroupCell>();
const readGroupCell = (id: string | null): ToggleState => (id ? (groupCells.get(id)?.state ?? IDLE) : IDLE);
function watchGroupCell(id: string | null, row: () => void): () => void {
  if (!id) return () => undefined;
  const cell: GroupCell = groupCells.get(id) ?? { state: IDLE, rows: new Set() };
  groupCells.set(id, cell);
  cell.rows.add(row);
  return () => {
    cell.rows.delete(row);
    if (cell.rows.size === 0 && groupCells.get(id) === cell) groupCells.delete(id);
  };
}
/** 这一格已经没人订阅（组里的行都卸载了）⇒ 不写：晚到的译文不把一格空状态立回来。
 *  `only` = 请求发出时的那一格：行都卸载之后同一组又挂载出来的是同名的**新**一格，晚到的译文同样不写进去
 *  （否则人没点、这组却自己翻成了译文）。 */
function patchGroupCell(id: string, patch: Partial<ToggleState>, only?: GroupCell): void {
  const cell = groupCells.get(id);
  if (!cell || (only && cell !== only)) return;
  cell.state = { ...cell.state, ...patch };
  for (const row of [...cell.rows]) row();
}

/** `group`（聊天消息行才传）：这一行所属的翻译组 —— 翻的是整组的正文（`texts` 不再参与），状态与同组的行共用。 */
export function useTranslateToggle(projectId: string | null | undefined, texts: readonly string[], group?: TranslateGroup | null): TranslateToggle {
  const mixed = useMixedLangTeam(projectId);
  const myLang = useAuthStore((s) => s.user?.lang);
  // 单语 team（绝大多数）在这里就收工：消息列表每个流式增量都会重渲染全部行，不为用不上的钮去拼长字符串
  const source = !mixed ? "" : group ? group.source : texts.join("\u0000");
  const cellId = mixed && projectId && group ? `${projectId}\u0000${group.key}` : null;
  const [own, setOwn] = useState(IDLE);
  const watch = useCallback((row: () => void) => watchGroupCell(cellId, row), [cellId]);
  const shared = useSyncExternalStore(watch, () => readGroupCell(cellId), () => IDLE);
  const { shown, busy, failed, done } = cellId ? shared : own;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const patch = useCallback(
    (next: Partial<ToggleState>, only?: GroupCell) => {
      if (cellId) patchGroupCell(cellId, next, only);
      else if (alive.current) setOwn((state) => ({ ...state, ...next }));
    },
    [cellId],
  );

  const ready = done?.source === source;
  // 组变长了（只看成组的；单条的正文变了 = 编辑 / 续写，照旧作废）：已有的译文留着用
  const have = cellId && done && source.startsWith(`${done.source}\u0000`) ? done.map : null;
  const on = shown && ready;
  const showing = shown && (ready || have !== null);

  const toggle = useCallback(() => {
    if (busy || !projectId || !source.trim()) return;
    if (on) return patch({ shown: false });
    if (ready) return patch({ shown: true });
    const wanted = [...new Set(source.split("\u0000"))].filter((text) => text.trim() && !have?.has(text));
    // 新来的那几条与已翻的字面相同 ⇒ 没有要请求的
    if (have && wanted.length === 0) return patch({ done: { source, map: have }, shown: true });
    const cell = cellId ? groupCells.get(cellId) : undefined;
    if (cellId && !cell) return;
    patch({ busy: true, failed: false });
    api
      .translate(projectId, wanted)
      .then((res) => {
        const map = new Map<string, string>(have ?? []);
        wanted.forEach((text, i) => {
          const out = res.texts[i];
          if (typeof out === "string" && out.trim()) map.set(text, out);
        });
        patch({ busy: false, done: { source, map }, shown: true }, cell);
      })
      .catch(() => patch({ busy: false, failed: true }, cell));
  }, [busy, cellId, have, on, patch, projectId, ready, source]);

  const tr = useCallback((text: string): string => (showing ? (done?.map.get(text) ?? text) : text), [done, showing]);
  return { available: mixed && source.trim().length > 0, on, busy, failed, label: translateLabel(myLang, on), toggle, tr };
}

/** ask 卡整张一颗钮：问题 / 小标题 / 每个选项的 label 与说明（含多问卡的各小题）一起翻。
 *  **作答仍用原文 label** —— 引擎按原文认选项，译文只是显示稿。 */
export function useAskTranslateToggle(ask: AskRequest): TranslateToggle {
  const texts = [ask.question, ask.header ?? ""];
  for (const o of ask.options) texts.push(o.label, o.description ?? "");
  for (const q of ask.questions ?? []) {
    texts.push(q.question, q.header ?? "");
    for (const o of q.options) texts.push(o.label, o.description ?? "");
  }
  return useTranslateToggle(ask.projectId, texts);
}
