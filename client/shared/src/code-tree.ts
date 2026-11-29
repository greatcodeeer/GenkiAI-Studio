import { useState } from "react";
import type { LibraryTreeNodeView } from "./types.js";

/**
 * 2026-09-19 Ethan 直改 · Code 树「默认全收起 + 检索」的共用件。
 *
 * web（rail/LibraryPane）与 iOS（shell/Sidebar）的 Code 树是同一套语义，之前两边各抄了一份
 * 遍历/匹配代码——review#2 的每条修复都得改两处，这里收成一份纯函数 + 一个覆盖层 hook。
 * 只放**与平台无关**的部分：折叠态存哪、行怎么画，仍旧各自管。
 */

/** 树里所有目录路径（含嵌套，深度优先）。Code 树「没见过的目录一律先收起」靠它点名。 */
export function collectCodeDirs(nodes: readonly LibraryTreeNodeView[] | null | undefined): string[] {
  const out: string[] = [];
  const scan = (list: readonly LibraryTreeNodeView[]) => {
    for (const n of list) {
      if (n.type !== "dir") continue;
      out.push(n.path);
      if (n.children?.length) scan(n.children);
    }
  };
  scan(nodes ?? []);
  return out;
}

/**
 * 查询归一：去空白 + 转小写；带 "/" 的查询按整条路径匹配，
 * 而从编辑器/报错栈粘出来的路径常带前导斜杠、服务端的 path 没有，先削掉。
 */
export function normalizeCodeQuery(raw: string): string {
  const q = raw.trim().toLowerCase();
  return q.includes("/") ? q.replace(/^\/+/, "") : q;
}

export interface CodeTreeFilter {
  /** 过滤后的树（q 为空 = 原样返回，连引用都不换） */
  nodes: LibraryTreeNodeView[];
  /** 子孙有命中的「通路目录」：检索期默认展开这些；只有自己命中的目录不在内 */
  expand: Set<string> | null;
  /** 命中条数（目录与文件同计） */
  hits: number;
}

/**
 * 目录与文件都按名字子串匹配（带 "/" 的查询改按整条路径匹配）。
 * 通路目录（子孙命中）进 expand 自动展开；**只有目录自己命中**则原样留着收起态——
 * 点开才是它的完整内容，否则搜一个目录名就会把它那一堆不匹配的孩子一起端出来。
 */
export function filterCodeTree(nodes: LibraryTreeNodeView[] | null | undefined, q: string): CodeTreeFilter {
  if (!q) return { nodes: nodes ?? [], expand: null, hits: 0 };
  const expand = new Set<string>();
  let hits = 0;
  const pick = (list: readonly LibraryTreeNodeView[]): LibraryTreeNodeView[] => {
    const out: LibraryTreeNodeView[] = [];
    for (const n of list) {
      const hit = (q.includes("/") ? n.path : n.name).toLowerCase().includes(q);
      if (hit) hits += 1;
      if (n.type === "dir") {
        const kids = pick(n.children ?? []);
        if (kids.length) {
          expand.add(n.path);
          out.push({ ...n, children: kids });
        } else if (hit) out.push(n);
      } else if (hit) out.push(n);
    }
    return out;
  };
  const picked = pick(nodes ?? []);
  return { nodes: picked, expand, hits };
}

const NO_OVERRIDE: ReadonlyMap<string, boolean> = new Map();

/**
 * 检索期的展开**覆盖层**：只活在当前这条查询里，全程不碰持久折叠态。
 * 默认展开命中通路（{@link filterCodeTree} 的 expand），人手点开/收起的写进这层盖掉它；
 * 查询一变（含清空）整层作废——人手摆的折叠态原样回来，不需要「替谁展开过再塞回去」的账本，
 * 那本账正是 review#2 里「搜了还能看见不匹配项」的来源。
 *
 * 作废是**渲染期**按 q 对账，不是 effect：换词后不会还有一帧照着上一条查询的手点状态画。
 */
export function useCodeSearchOpen(q: string): {
  /** 这条查询里人手把 path 摆成了什么（没碰过 = undefined，交给 expand 兜底） */
  openAt: (path: string) => boolean | undefined;
  setOpenAt: (path: string, open: boolean) => void;
} {
  const [state, setState] = useState<{ q: string; open: ReadonlyMap<string, boolean> }>({ q, open: NO_OVERRIDE });
  const open = state.q === q ? state.open : NO_OVERRIDE;
  return {
    openAt: (path) => open.get(path),
    setOpenAt: (path, next) =>
      setState((prev) => ({ q, open: new Map(prev.q === q ? prev.open : NO_OVERRIDE).set(path, next) })),
  };
}
