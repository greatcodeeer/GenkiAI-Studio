import { useEffect, useRef, useState } from "react";
import { api, compactSessionFor, startNewChatFor, useActiveProjectStore, useProjectsStore } from "./stores.js";
import { parseStaffRoom } from "./protocol.js";
import type { ProjectContextView, ProjectInfo } from "./types.js";

/**
 * 项目设置里「会话上下文」行的数据源（2026-09-29 Ethan：任意项目的设置都能看 Context、按 Compact / New Chat）。
 *
 * 两条路，调用方不用分：
 * - **活跃项目**：ctx / session / turn / aiTyping 就在 `useActiveProjectStore` 里（服务端只给订阅者推这几种帧），直接读实时值，恒 loaded。
 * - **别的项目**：`GET /api/projects/:id/context` 拉一次；之后项目列表帧里它的 activity / busy / lastActiveAt 一变就重拉 ——
 *   compact 起止、New Chat、普通轮起落服务端都会 `broadcastProjects`，不用轮询。重拉期间保留上一份，不回菊花。
 *
 * 动作一律带项目 id 发帧（`compactSessionFor` / `startNewChatFor`），按下去作用的就是标题上那个项目 —— 活跃项目也一样：
 * 不用 `compactSession` / `startNewChat`（它们在**按下时**才读活跃房，New Chat 的确认框开着时切了房就会打错项目）。
 * 弹窗开着时它从活跃变成非活跃：拿最后一份实时值垫着等 GET 回来，不回到空行 / 菊花。
 * 别的项目按 Compact 时先乐观置 compacting，1.5s 后兜底重拉一次：服务端前置校验拒掉（busy / no_session）时
 * 只回一条 err 吐司、不发列表帧，没有这次兜底乐观态会一直挂着。
 */
export interface ProjectContextState extends ProjectContextView {
  /** null = 没有可显示的项目（未选 / 席位房），整行不画 */
  projectId: string | null;
  /** 数据到了没有：活跃项目恒 true；别的项目首拉返回（成功或失败）才 true */
  loaded: boolean;
  /** 别的项目首拉失败：行照画 "—"、动作键禁用 */
  failed: boolean;
  compact: () => void;
  newChat: () => void;
}

const EMPTY_VIEW: ProjectContextView = {
  ctx: { usedTokens: null, windowTokens: null, percent: null, compacting: false, updatedAt: null, lastCompact: null },
  session: { hasSession: false },
  turn: { activity: "idle" },
  aiTyping: false,
};

/** 列表帧里「这个项目的会话状态可能变了」的指纹。activity 只取忙 / 闲两态：一轮里 thinking → tool → writing 翻很多次、
 *  每次都广播，逐次重拉纯属空转；compact 起止、轮次起落、New Chat（lastActiveAt）这几个真正的转折都还在。 */
const listKeyOf = (p: ProjectInfo | undefined): string => (p ? `${p.activity === "idle" ? "idle" : "on"}|${p.busy}|${p.lastActiveAt ?? 0}` : "");

const RECHECK_MS = 1500;

export function useProjectContext(projectId: string | null): ProjectContextState {
  const activeId = useActiveProjectStore((s) => s.projectId);
  const ctx = useActiveProjectStore((s) => s.ctx);
  const session = useActiveProjectStore((s) => s.session);
  const turn = useActiveProjectStore((s) => s.turn);
  const aiTyping = useActiveProjectStore((s) => s.aiTyping);
  // 席位房不是项目：没有引擎会话可看，也不该往 `staff:<id>` 发 compact
  const target = projectId && !parseStaffRoom(projectId) ? projectId : null;
  const live = !!target && target === activeId;
  const fetchId = target && !live ? target : null;
  const listKey = useProjectsStore((s) => (fetchId ? listKeyOf(s.projects.find((p) => p.id === fetchId)) : ""));
  const [remote, setRemote] = useState<{ id: string | null; view: ProjectContextView | null; failed: boolean }>({ id: null, view: null, failed: false });
  const [tick, setTick] = useState(0);
  const recheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLive = useRef<{ id: string; view: ProjectContextView } | null>(null);

  useEffect(() => {
    if (!live || !target) return;
    lastLive.current = { id: target, view: { ctx, session, turn, aiTyping } };
    // 活跃期间手上那份远端数据已经过时：丢掉，离开活跃时改由 lastLive 垫着
    setRemote((r) => (r.id === target ? { id: null, view: null, failed: false } : r));
  }, [live, target, ctx, session, turn, aiTyping]);

  useEffect(() => {
    if (!fetchId) return;
    // 过期响应守卫：列表帧连着来时只让最后一发落地
    let alive = true;
    api.getProjectContext(fetchId).then(
      (view) => {
        if (alive) setRemote({ id: fetchId, view, failed: false });
      },
      () => {
        // 重拉失败保留手上那份（含刚离开活跃时垫的那份）；两样都没有才落 failed 终态（否则菊花永远转）
        if (!alive) return;
        const seed = lastLive.current?.id === fetchId ? lastLive.current.view : null;
        setRemote((r) => (r.id === fetchId && r.view ? r : seed ? { id: fetchId, view: seed, failed: false } : { id: fetchId, view: null, failed: true }));
      },
    );
    return () => {
      alive = false;
    };
  }, [fetchId, listKey, tick]);

  useEffect(
    () => () => {
      if (recheckTimer.current) clearTimeout(recheckTimer.current);
    },
    [],
  );

  const recheck = () => {
    if (recheckTimer.current) clearTimeout(recheckTimer.current);
    recheckTimer.current = setTimeout(() => setTick((n) => n + 1), RECHECK_MS);
  };

  if (live && target) {
    return {
      projectId: target,
      loaded: true,
      failed: false,
      ctx,
      session,
      turn,
      aiTyping,
      compact: () => void compactSessionFor(target),
      newChat: () => void startNewChatFor(target),
    };
  }
  const mine = !!fetchId && remote.id === fetchId;
  const seeded = !mine && fetchId && lastLive.current?.id === fetchId ? lastLive.current.view : null;
  const view = (mine ? remote.view : null) ?? seeded ?? EMPTY_VIEW;
  return {
    projectId: target,
    loaded: (mine && (remote.view !== null || remote.failed)) || !!seeded,
    failed: mine && remote.view === null && remote.failed,
    ...view,
    compact: () => {
      if (!fetchId || !compactSessionFor(fetchId)) return;
      setRemote((r) => (r.id === fetchId && r.view ? { ...r, view: { ...r.view, ctx: { ...r.view.ctx, compacting: true } } } : r));
      recheck();
    },
    newChat: () => {
      if (fetchId && startNewChatFor(fetchId)) recheck();
    },
  };
}
