import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  addNote,
  clampNoteRows,
  confirmDeleteNote,
  confirmDialog,
  issueTargetProjectId,
  NOTES_MAX,
  noteRows,
  noteStamp,
  removeNote,
  setNoteDraft,
  statusDataPending,
  updateNote,
  useActiveProjectStore,
  type ProjectNote,
  useConnectionStore,
} from "@genkiai-studio/shared";
import { Loading } from "../common/loading.js";
import { t } from "../../i18n.js";

/** 停手多久落盘（每击键都发帧太吵，离开输入框 / 卸载也会立即 flush）。 */
const SAVE_DEBOUNCE_MS = 600;
/** 点了「新建」之后等广播回来的窗口；过了就不再认领（否则光标会扣在别人后来新建的那条上）。 */
const NEW_NOTE_WAIT_MS = 8_000;

/**
 * T258 · Notepad —— Issue 的第一个子 tab。
 *
 * 产品口径（Ethan 2026-09-20 三问拍板）：
 *  - 归属：**项目内全员共享一份**，谁都能改，卡片署的是最后改的那个人；
 *  - 形态：多条便签，正文最少 3 行、最多 10 行（按实际显示的行算，自动折行也算），再多在框内滚动；
 *    左上记录人、右上更新时间；
 *  - 冲突：**最后保存者胜**，但**正在打字的一端不被覆盖** —— 后者由 shared 的
 *    `noteDrafts` + `mergeNotes` 保证，本组件只负责把击键写进草稿、把停手写回服务端。
 *
 * 多端同步不在这里做：`note.*` 帧 → 服务端落库 → `notes` 广播 → store，两端同一条路。
 */
export function NotepadPanel() {
  const notes = useActiveProjectStore((s) => s.notes);
  const pending = useActiveProjectStore(statusDataPending);
  const hasTarget = !!useActiveProjectStore(issueTargetProjectId);
  // 2026-10-10 Ethan（直改）· 与 QueuePanel 同一判据：没选项目 ⇒ 盖「Please select a project」，不转菊花
  const ready = useConnectionStore((s) => s.ready);
  const noTarget = !hasTarget && (ready || !pending);
  const loading = pending && !noTarget;
  // 新建的那条刚从服务端广播回来时把光标放进去（便签是"随手记"，多按一次才能打字就废了）。
  // **认的是"冒出来一条我点之前没有的 id"**，不是"列表非空"（review#1 minor）：项目里本来就有
  // 便签时，后者在广播回来之前就把光标扣进了**已有的第一条**，还顺手把这次请求销了账。
  const [awaiting, setAwaiting] = useState<{ ids: Set<string>; at: number } | null>(null);
  const firstRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (!awaiting) return;
    const fresh = notes.find((n) => !awaiting.ids.has(n.id));
    if (!fresh) {
      if (Date.now() - awaiting.at > NEW_NOTE_WAIT_MS) setAwaiting(null);
      return;
    }
    if (notes[0]?.id === fresh.id) firstRef.current?.focus();
    setAwaiting(null);
  }, [awaiting, notes]);

  const full = notes.length >= NOTES_MAX;
  return <div className="notepad-wrap">
    <div className="q-list notepad">
      {noTarget && <div className="q-empty">{t("queue.selectProject")}</div>}
      {loading && <Loading className="pad" />}
      {!pending && hasTarget && notes.length === 0 && <div className="q-empty">{t("notepad.empty")}</div>}
      {!pending && notes.map((note, i) => <NoteCard key={note.id} note={note} inputRef={i === 0 ? firstRef : undefined} />)}
    </div>
    {/* 新建钮钉在页面右下角（Ethan 2026-09-20）：便签是"随手记"，它不该占掉列表顶部一整行 ——
        列表底部因此留出钮的高度，最后一条便签不会被压在下面。 */}
    <button className="notepad-fab" disabled={!hasTarget || full} aria-label={t("notepad.add")}
      title={full ? t("notepad.full") : t("notepad.add")}
      onClick={() => { const ids = new Set(notes.map((n) => n.id)); if (addNote("")) setAwaiting({ ids, at: Date.now() }); }}>
      <span aria-hidden="true">+</span>
    </button>
  </div>;
}

function NoteCard({ note, inputRef }: { note: ProjectNote; inputRef?: React.MutableRefObject<HTMLTextAreaElement | null> }) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** **还没发出去**的那份正文（null = 没有未落盘的改动）。判据必须是它，不能拿 `note.text`
   *  去比——每次击键 `setNoteDraft` 已经把 `note.text` 换成同一串字，那等于自己跟自己比，
   *  结论永远是"没变"，于是失焦把没发的编辑连同草稿一起丢掉（review#1 major①）。 */
  const unsaved = useRef<string | null>(null);
  /** 失焦、以及卸载（切 tab / 这条被删）时把欠的那一帧补上；没欠就什么都不做。 */
  const flush = () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const text = unsaved.current;
    unsaved.current = null;
    if (text !== null) updateNote(note.id, text);
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => flushRef.current(), []);

  /** 输入框高度跟**实际显示的行数**走（Ethan 2026-09-21）：`rows={noteRows()}` 只数硬换行，一段不带
   *  回车的长文字折成 8 行它仍只给 3 行。这里先放开高度量出内容自己的 `scrollHeight`，÷ 行高得显示
   *  行数，夹到 [3, 10] 再写回；量不到（无布局环境）就什么都不做，留给 `rows` 兜底。 */
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const fit = () => {
    const el = areaRef.current;
    if (!el) return;
    const lineH = parseFloat(getComputedStyle(el).lineHeight);
    if (!(lineH > 0)) return;
    // 放开高度的那一瞬框会变矮：列表若正滚在底部，外层 scrollTop 会被夹一下，每次击键整列跳动 —— 存下来写回去
    const list = el.closest<HTMLElement>(".q-list");
    const top = list?.scrollTop ?? 0;
    el.style.height = "auto";
    el.style.height = `${clampNoteRows(el.scrollHeight / lineH) * lineH}px`;
    if (list && list.scrollTop !== top) list.scrollTop = top;
  };
  const fitRef = useRef(fit);
  fitRef.current = fit;
  useLayoutEffect(() => { fitRef.current(); }, [note.text]);
  // 面板被拖宽 / 拖窄时折行会变：只认**宽度**变化重量一次（高度是自己写的，跟着它转会成环）
  useEffect(() => {
    const el = areaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitRef.current();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return <div className="note-card">
    <div className="note-head">
      {/* 左上：记录人 = **最后改的那个人**（Ethan 的"记录人"就是这条现在归谁） */}
      <span className="note-author">{note.updatedByName || note.createdByName}</span>
      <span className="note-time">{noteStamp(note.updatedAt)}</span>
      <button className="note-del" title={t("notepad.delete")} aria-label={t("notepad.delete")}
        onClick={async () => {
          // 空便签没有可丢的内容，问一句只是噪声；写过字的是全项目共享的那份，必须确认
          if (note.text.trim() && !(await confirmDialog(confirmDeleteNote()))) return;
          removeNote(note.id);
        }}>×</button>
    </div>
    <textarea
      ref={(el) => { areaRef.current = el; if (inputRef) inputRef.current = el; }}
      className="note-text"
      rows={noteRows(note.text)}
      value={note.text}
      placeholder={t("notepad.placeholder")}
      onChange={(e) => {
        const text = e.target.value;
        setNoteDraft(note.id, text);
        unsaved.current = text;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => { timer.current = null; unsaved.current = null; updateNote(note.id, text); }, SAVE_DEBOUNCE_MS);
      }}
      onBlur={() => flush()}
    />
  </div>;
}
