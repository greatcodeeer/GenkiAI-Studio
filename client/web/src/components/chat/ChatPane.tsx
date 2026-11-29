import { useEffect, useRef, useState, type DragEvent } from "react";
import { aiActiveInRoom, DEFAULT_CHAT_ROOM, parseStaffRoom, useActiveProjectStore, useAuthStore, useFileViewerStore, useProjectsStore } from "@genkiai-studio/shared";
import { FileTabsBar, FileViewerBody } from "../library/FileViewer.js";
import { IcoClip } from "../common/icons.js";
import { MessageList } from "./MessageList.js";
import { Composer, type ComposerHandle } from "./Composer.js";
import { AskCards } from "./AskCard.js";
import { ChatWorkspaceHeader } from "./ChatWorkspaceHeader.js";
import { SpeechBarDock } from "./SpeechBar.js";
import { speechRoomKey } from "../../lib/speech-player.js";
import { t, joinNames } from "../../i18n.js";

function isFileDrag(e: DragEvent<HTMLElement>): boolean {
  return Array.from(e.dataTransfer.types).includes("Files");
}

export function ChatPane() {
  const fileActive = useFileViewerStore((s) => s.active);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const composerRef = useRef<ComposerHandle>(null);
  const dragDepthRef = useRef(0);
  const activeId = useProjectsStore((s) => s.activeId);
  // T109 面A：staff 房间 —— 席位名/徽标由 MessageList 的 staff-hello 与左栏承担；preview/history 对席位无意义。
  const staffId = activeId ? parseStaffRoom(activeId) : null;
  // 朗读（2026-11-26 Ethan）归属的那一页：Assistant 房 + 页签；别的房 = null（播放条据此停下关掉）
  const activeRoom = useActiveProjectStore((s) => s.activeChatRoom);
  const speechRoom = activeId && staffId ? speechRoomKey(activeId, activeRoom) : null;
  // 2026-10-17 Ethan · 席位房不再铺壁纸（Day Classic 矢量 tile 已删）：三房的聊天区都是页面底色，输入区透明坐在其上。
  useEffect(() => {
    dragDepthRef.current = 0;
    setDraggingFiles(false);
  }, [activeId, fileActive]);

  if (!activeId) {
    return (
      <main className="chat">
        {/* 2026-10-17 Ethan · 没选房间也挂标题行：901–1180px 只有它左端的侧栏键能打开左栏抽屉去选房；右端只留收起 / 展开右栏那一颗键（≤900px 也藏掉），其余动作键不画（RoomHeader） */}
        <ChatWorkspaceHeader />
        <div className="chat-no-project">{t("chat.selectProject")}</div>
      </main>
    );
  }

  return (
    <main className="chat">
      <ChatWorkspaceHeader />
      <FileTabsBar />
      {fileActive ? <FileViewerBody /> : (
        <section
          className={`chat-drop-zone ${staffId ? "staff-room" : ""} ${draggingFiles ? "is-file-dragging" : ""}`}
          onDragEnter={(e) => {
            if (!isFileDrag(e)) return;
            e.preventDefault();
            dragDepthRef.current += 1;
            setDraggingFiles(true);
          }}
          onDragOver={(e) => {
            if (!isFileDrag(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={() => {
            if (!draggingFiles) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDraggingFiles(false);
          }}
          onDrop={(e) => {
            if (!isFileDrag(e)) return;
            e.preventDefault();
            dragDepthRef.current = 0;
            setDraggingFiles(false);
            if (e.dataTransfer.files.length) composerRef.current?.addFiles(e.dataTransfer.files);
          }}
        >

          <MessageList onSuggest={(text) => composerRef.current?.setText(text)} />
          {/* 朗读播放条：盖在消息流顶端（标题行正下方），不推动列表 */}
          <SpeechBarDock roomKey={speechRoom} />
          <AskCards />
          {/* pending 条不再展示：composer 右上角队列按钮的角标已承载同一信息（用户拍板，与 iOS 一致） */}
          <TypingStrip />
          <Composer ref={composerRef} />
          {draggingFiles && (
            <div className="chat-drop-overlay" aria-hidden="true">
              <div className="chat-drop-prompt">
                <IcoClip size={22} />
                <strong>{t("composer.dropFiles")}</strong>
                <span>{t("composer.dropFilesHint")}</span>
              </div>
            </div>
          )}
        </section>
      )}
    </main>
  );
}

function TypingStrip() {
  const presence = useActiveProjectStore((s) => s.presence);
  const turn = useActiveProjectStore((s) => s.turn);
  const aiTyping = useActiveProjectStore((s) => s.aiTyping);
  const aiTypingRoom = useActiveProjectStore((s) => s.aiTypingRoom);
  const asks = useActiveProjectStore((s) => s.asks);
  const activeRoom = useActiveProjectStore((s) => s.activeChatRoom);
  const me = useAuthStore((s) => s.user);
  const [genkiaiVisible, setGenkiAIVisible] = useState(false);
  // 二调（多标签页）：typing 条只在活动归属的那一页亮——aiTypingRoom / turn.room 按页判，
  // 新建的空白页不再挂着 "GenkiAI is typing"。等卡占位：2026-09-16 起这个房间的卡不分 room 全弹在
  // 聊天窗口（AskCards 一条队），所以「卡还没到」= 一张都没有。
  const waitingForAskCard =
    turn.activity === "waiting_user" && (turn.room ?? DEFAULT_CHAT_ROOM) === activeRoom && asks.length === 0;
  // 已接单在等引擎道也算 GenkiAI 在场（aiActiveInRoom 内含 engineBusyOrQueued，双端同源）
  // ——否则等锁那一段顶部条同样是死的（bugfind #1）
  const genkiaiActive = aiActiveInRoom({ turn, aiTyping, aiTypingRoom }, activeRoom) || waitingForAskCard;

  useEffect(() => {
    if (!genkiaiActive) {
      setGenkiAIVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setGenkiAIVisible(true), 1000);
    return () => window.clearTimeout(timer);
  }, [genkiaiActive]);

  const names = [
    ...(genkiaiVisible ? ["GenkiAI"] : []),
    ...presence.filter((p) => p.typing && p.id !== me?.id).map((p) => p.name),
  ].filter(Boolean);
  const label = names.length ? t("messages.typing", { names: joinNames(names), verb: names.length === 1 ? "is" : "are" }) : "";

  return (
    <div className={`typing-strip ${names.length ? "on" : ""}`} aria-live="polite">
      {/* 文案末尾的静态 "..." 换成与消息流三点气泡同款的动画点（typing-dots 光影波浪） */}
      {label.replace(/\.{3}$/, "")}
      {names.length > 0 && (
        <span className="typing-dots">
          <span />
          <span />
          <span />
        </span>
      )}
    </div>
  );
}
