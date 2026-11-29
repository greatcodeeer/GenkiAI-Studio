import type { LibraryEntryView } from "./types.js";

/** 自定义组优先，内置组里系统必须档优先；不改服务端的生效判定。 */
export function filterLibraryEntries(entries: readonly LibraryEntryView[], query: string): LibraryEntryView[] {
  const q = query.trim().toLowerCase();
  const rank = (e: LibraryEntryView) => e.source === "custom" ? 0 : e.tier === "required" ? 1 : 2;
  return entries.filter((e) => !q || [e.name, e.slug, e.description, e.source].some((s) => s.toLowerCase().includes(q)))
    .sort((a, b) => rank(a) - rank(b));
}
