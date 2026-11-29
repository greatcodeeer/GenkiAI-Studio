import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { ProgressPie } from "../common/ProgressPie.js";
import { useIsDemo } from "../common/DemoBand.js";
import { api, attachmentHref, chatQueueEntry, chatSeatActiveInRoom, composerAttachLocked, composerDraftKey, composerInputsLocked, composerSendState, interruptTurn, parseStaffRoom, projectDataPending, dequeueChat, pendingChatMessages, runActiveInRoom, sendChat, sendTyping, stopRun, stripLeadingGenkiAIMention, turnActiveInRoom, useActiveProjectStore, useAuthStore, useOverlayState, useProjectsStore, meetBotLive, useStaffStore, useToastStore, AUTO_INPUT_TITLE, applyAutoInput, autoInputQueryAt, filterAutoInputs, refreshAutoInput, useAutoInputPresets, cancelUpload, enqueueUploads, retryUpload, subscribeUploads, uploadItems, uploadProgress, uploadsPending, UPLOAD_MAX_BYTES } from "@genkiai-studio/shared";
import type { AttachmentRef, UploadItem } from "@genkiai-studio/shared";
import { IcoClip, IcoFile, IcoGear, IcoImage, IcoMeeting, IcoMic, IcoMsgQueue, IcoPhone, IcoSpinner, IcoUploadCancel, IcoUploadDone, IcoUploadRetry, IcoX } from "../common/icons.js";
import { attachmentKind, DocLightbox, extOf, fmtSize, ImageLightbox, openAuthedFile, previewable, THUMB_MAX_BYTES, useAuthedObjectUrl } from "./attachment-viewers.js";
import { AutoInputSettings } from "./AutoInputSettings.js";
import { DictationField } from "./DictationField.js";
import { cancelDictation, dictationSnapshot, registerDictationHost, startDictation, subscribeDictation } from "../../lib/dictation.js";
import { SendButton } from "./SendButton.js";
import { startMeetingRecording } from "../../lib/meeting-recorder.js";
import { MeetBotCardHost, MeetBotJoinDialogHost, MeetingPickMenu } from "./MeetBot.js";
import { startVoiceCall, subscribeVoiceCall, voiceCallActive } from "../../lib/voice-call.js";
import { isImeComposing, isSubmitEnter } from "../common/keyboard.js";
import { t } from "../../i18n.js";
import { appendDraftAttachment, getComposerDraft, joinDraftText, mergeAttachmentsById, setComposerDraft, subscribeDraftAppend, subscribeDraftText } from "../../lib/composer-draft.js";

export interface ComposerHandle {
  addFiles: (files: FileList | File[]) => void;
  /** 化繁为简 P1：空态建议 chip 预填输入框（不直接发送——chip 是开场白起手） */
  setText: (text: string) => void;
}

/** 输入框上方附件托盘的一格（2026-10-29 Ethan：比从前的小 chip 大一号、点开即预览；iOS Composer 的 TrayItem 同形）。
 *  图片 = 76px 方缩图（鉴权取回 → blob URL，`THUMB_MAX_BYTES` 以上或取不回只画图标）；其余 = 76px 高的文件卡（图标 + 两行文件名 + 后缀 · 大小）。
 *  点一下：图片进 `ImageLightbox`，PDF / 文本进 `DocLightbox`（取回都走 uploads 区的 `attachmentHref`，与气泡同一条 —— 上传已到岸，服务端有这份）；
 *  超过 `VIEW_CAP_BYTES`（或大小未知）的文本不进灯箱，点一下按原名下载（`openAuthedFile`；review #7 minor：托盘里也要有文档写明的下载出口）。
 *  其余类型暂不预览、格子不响应点击（Ethan：先只做图片与文档）。右上角 × 移除，mousedown 上 preventDefault 不让输入框失焦。 */
function AttachTile({ projectId, a, onRemove }: { projectId: string | null; a: AttachmentRef; onRemove: () => void }) {
  const push = useToastStore((s) => s.push);
  const [open, setOpen] = useState(false);
  const kind = attachmentKind(a.name);
  const href = projectId ? attachmentHref(projectId, a) : null;
  const canPreview = !!href && previewable(a.name, a.size);
  const downloadOnly = !!href && !canPreview && kind === "text";
  const thumb = useAuthedObjectUrl(kind === "image" && href && !(typeof a.size === "number" && a.size > THUMB_MAX_BYTES) ? href : null);
  const meta = [extOf(a.name).toUpperCase(), typeof a.size === "number" ? fmtSize(a.size) : ""].filter(Boolean).join(" · ");
  const actionLabel = canPreview ? t("composer.attachPreview", { name: a.name }) : downloadOnly ? t("composer.attachDownload", { name: a.name }) : a.name;
  const activate = canPreview
    ? () => setOpen(true)
    : downloadOnly
      ? () => {
          if (href) openAuthedFile(href, a.name, push);
        }
      : undefined;
  return (
    <div className={`attach-tile ${kind === "image" ? "image" : "file"}${canPreview ? " previewable" : downloadOnly ? " downloadable" : ""}`} data-testid="attach-tile" data-kind={kind}>
      <div
        className="at-body"
        role={activate ? "button" : undefined}
        tabIndex={activate ? 0 : undefined}
        title={actionLabel}
        aria-label={actionLabel}
        onClick={activate}
        onKeyDown={
          activate
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  activate();
                }
              }
            : undefined
        }
      >
        {kind === "image" ? (
          thumb ? (
            <img className="at-thumb" src={thumb} alt={a.name} draggable={false} />
          ) : (
            <span className="at-icon">
              <IcoImage size={22} />
            </span>
          )
        ) : (
          <>
            <span className="at-icon">
              <IcoFile size={22} />
            </span>
            <span className="at-name">{a.name}</span>
            <span className="at-meta">{meta}</span>
          </>
        )}
      </div>
      <button
        type="button"
        className="at-x"
        title={t("composer.attachRemove", { name: a.name })}
        aria-label={t("composer.attachRemove", { name: a.name })}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onRemove}
      >
        <IcoX size={10} />
      </button>
      {open && href && kind === "image" ? <ImageLightbox href={href} name={a.name} onClose={() => setOpen(false)} /> : null}
      {open && href && (kind === "pdf" || kind === "text") ? <DocLightbox href={href} name={a.name} kind={kind} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** 上传弹层（2026-09-12 Ethan）：上传中点回形针位弹出 —— 每个文件一行：进度饼 / 打勾、名字、状态行 + 细进度条；
 *  行尾重试（仅失败行）+ 取消（未完成行）。行数据 / 动作全在 shared `upload-queue`，这里只渲染。 */
function UploadPopover({ rows, popRef }: { rows: UploadItem[]; popRef: RefObject<HTMLDivElement | null> }) {
  return (
    <div className="uploads-pop" ref={popRef} role="dialog" aria-label={t("upload.title")}>
      <div className="upload-title">
        {t("upload.title")} · {rows.length}
      </div>
      {rows.map((it) => {
        const frac = it.size > 0 ? Math.min(1, it.loaded / it.size) : 0;
        const sub = it.status === "done" ? t("upload.done") : it.status === "failed" ? (it.error ?? t("upload.failed")) : it.status === "queued" ? t("upload.waiting") : t("upload.uploading", { pct: Math.round(frac * 100) });
        return (
          <div key={it.id} className={`upload-row ${it.status}`} data-status={it.status}>
            {it.status === "done" ? (
              <span className="upload-done" title={t("upload.done")}>
                <IcoUploadDone size={16} />
              </span>
            ) : (
              <ProgressPie frac={frac} size={16} title={sub} />
            )}
            <div className="upload-body">
              <div className="upload-name" title={it.name}>
                {it.name}
              </div>
              {it.status === "uploading" ? (
                <div className="upload-bar">
                  <i style={{ width: `${Math.round(frac * 100)}%` }} />
                </div>
              ) : null}
              <div className="upload-sub">{sub}</div>
            </div>
            {it.status === "failed" && (
              <button type="button" className="ghost upload-act retry" title={t("upload.retry")} aria-label={t("upload.retry")} onClick={() => retryUpload(it.id)}>
                <IcoUploadRetry size={15} />
              </button>
            )}
            {it.status !== "done" && (
              <button type="button" className="ghost upload-act cancel" title={t("upload.cancel")} aria-label={t("upload.cancel")} onClick={() => cancelUpload(it.id)}>
                <IcoUploadCancel size={15} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export const Composer = forwardRef<ComposerHandle>(function Composer(_props, ref) {
  // 初值直接取存储：切到 preview/history 会把本组件卸载，再回来时靠这一步复原（成因 A）。
  // 惰性初始化（传函数）而不是每次 render 都读 —— 读的是 sessionStorage。
  // 2026-09-01（Meng）：草稿键 = 项目 × 标签页（composerDraftKey）——同项目切 tab
  // 各页各留各的未发文字，初值也按当前页取。
  const initialDraftKey = composerDraftKey(useActiveProjectStore.getState().projectId, useActiveProjectStore.getState().activeChatRoom);
  const [text, setText] = useState(() => getComposerDraft<AttachmentRef>(initialDraftKey).text);
  const [attachments, setAttachments] = useState<AttachmentRef[]>(() => getComposerDraft<AttachmentRef>(initialDraftKey).attachments);
  /** 在飞的上传批次数按项目分桶，且**活在组件外**（review #1 major）：本组件会被卸载
   *  （切 preview/history），计数放 state 的话切回来就归零 —— 「还有附件在传，先别发」
   *  这道 T8 的闸门在那条路径上会整个消失。计数（而非布尔）本身是 T8 review#1 的既有
   *  加固：paste / drop / 选择器可并发起批，布尔会被先完成的那批提前清零。 */
  // 2026-09-17（Ethan）：输入框的 `@` 不再是「@ 人物」，而是 **Auto-Input 预设词语** —— 光标停在 `@token` 上就弹预设列表
  // （标题 Auto-Input + 设置键，最多显示 5 行、可滑动），`token` 是「包含」过滤串；点选把预设正文填到光标处、`@` 一并去掉。
  // 判据 / 过滤 / 回填 / 列表本身全在 shared `auto-input.ts`（两端同一份）；设置键进全屏的 AutoInputSettings（可加可删）。
  const [auto, setAuto] = useState<{ query: string; index: number } | null>(null);
  const [autoSettings, setAutoSettings] = useState(false);
  const presets = useAutoInputPresets();
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectId = useActiveProjectStore((s) => s.projectId);
  // 当前 Chat 标签页（2026-08-30 起忙态/挂卡都按页收窄；2026-09-01 起草稿键也含它）
  const activeChatRoom = useActiveProjectStore((s) => s.activeChatRoom);
  /** 本页草稿的存储键（项目 × 标签页，shared 单点拼法）。 */
  const draftKey = composerDraftKey(projectId, activeChatRoom);
  // 化繁为简 P1：占位符按房间类型说人话——席位房间 "Message {name}..."（bot 对话，双模式同）；
  // Easy 的项目房间讲明全自动读；Expert 项目房间维持原文案。
  const staffId = projectId ? parseStaffRoom(projectId) : null;
  const staffName = useStaffStore((s) => (staffId ? (s.staffs.find((x) => x.id === staffId)?.name ?? null) : null));
  // 2026-09-08（Ethan）：Assistant 房记忆不可达 ⇒ 发送键橙色菊花（staff 帧 runtime.memoryUnreachable；项目聊天房恒 false）
  const memoryDegraded = useStaffStore((s) => (staffId ? s.staffs.find((x) => x.id === staffId)?.runtime?.memoryUnreachable === true : false));
  // T244 · 席位语音通话：只有**主人**在自己的席位房才有这颗；服务端没配 OpenAI key（capabilities.voice）⇒ 置灰 + 提示
  const meId = useAuthStore((s) => s.user?.id ?? null);
  const voiceCap = useAuthStore((s) => s.capabilities.voice === true);
  const staffOwned = useStaffStore((s) => (staffId ? s.staffs.find((x) => x.id === staffId)?.ownerUserId === meId : false));
  const callActive = useSyncExternalStore(subscribeVoiceCall, voiceCallActive);
  // 2026-10-28 · 演示账号：单人通话（/voice/session、voice.*）与会议录音（meeting.submit；席位房的「录一段发给它」走的也是它）服务端都拒 ⇒ 两颗不画；口述、附件照常
  const demo = useIsDemo();
  // 口述进行中（录音 / 识别中 / 失败待决）发送键一律禁用。录音与失败待决时输入区就地变成 DictationField（录音：红点 + 计时 +
  // 随声音变化的频谱 + 停止 / 取消；失败：原因 + 重试 / 取消），第二行左边的几颗不渲染。识别中（2026-10-14 Ethan）输入框照常在场、
  // 可以接着打字，只有口述那颗键换成菊花（点它或按 Esc 取消），识别结果由 joinDraftText 接在当前输入末尾。状态仍活在 lib/dictation.ts；
  // 本实例挂载即把根元素登记为宿主 —— 有**可见**宿主时 App 顶层的 DictationBar 不出现，Composer 被卸载（文件页签）或被藏起
  // （窄窗切到 Workspace 页只是把 .chat display:none、Composer 不卸载，audit @ 7ef2c5bd #1）的那段它才兜底；可见与否由 dictation.ts 判。
  const dict = useSyncExternalStore(subscribeDictation, dictationSnapshot);
  const dictating = dict.phase !== "idle";
  const transcribing = dict.phase === "transcribing";
  /** 输入区此刻是不是 DictationField（录音 / 失败待决）。识别中不是：textarea 回来了。 */
  const dictField = dictating && !transcribing;
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => registerDictationHost(hostRef.current), []);
  // 识别中 Esc 取消（audit @ dc775de2 #1；录音 / 失败待决时由 DictationField 自己监听）。别处先处理掉的 Esc（preventDefault，如 @ 补全弹层）不算。
  useEffect(() => {
    if (!transcribing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) cancelDictation();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [transcribing]);
  const placeholder = staffName
    ? t("composer.staffPlaceholder", { name: staffName })
    : t("composer.easyPlaceholder");
  const push = useToastStore((s) => s.push);

  // 自适应高度。录音结束时 textarea 是重新挂载的：识别中 / 取消时 text 不变，也要按已打的字重算一次
  // 2026-10-17 Ethan · 量内容高度前先把输入区外壳锁在当前高度：height:auto 那一瞬 textarea 缩回一行、消息区随之变高，贴底的 scrollTop
  // 会被浏览器夹小 —— 这一下不经 ResizeObserver（量完就改回去，帧末尺寸没变），只剩一个「往上滚」的 scroll 事件把贴底解掉 ⇒ 多行输入时
  // 每敲一个字列表就上移一截、「回到最新」弹出。锁住外壳，消息区只看到旧高 → 新高这一次变化：长高时 ResizeObserver 照常钉底，
  // 变矮时夹回去的正好就是底。
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    const host = hostRef.current;
    if (host) host.style.height = `${host.offsetHeight}px`;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(220, ta.scrollHeight)}px`;
    if (host) host.style.height = "";
  }, [text, dictField]);

  // 草稿按项目留存（2026-07-28 用户拍板，语义与 mobile 对齐）：切走时把当前草稿存回**旧**
  // 项目，再载入新项目的；切回来原样恢复。附件一并搬（ref 是项目作用域的上传产物，
  // 串项目就是脏数据）。存的是「切换那一刻的 state」：projectId 变了这一帧 text/attachments
  // 还是旧项目的，正是要落库的内容，所以 deps 只有 projectId；读值走 ref 避免闭包取到陈旧快照。
  //
  // **此前是「切走即弃」**（effect 里直接 setText("")），并配了一套「草稿代次 genRef」判断
  // 在飞上传该不该落地 —— 代次的存在理由是「A→B→A 往返后 projectId 又相等，但那已是另一份
  // 草稿」。**语义反转后代次就不再成立**：现在往返回来的就是同一份草稿，迟到的上传落回原项目
  // 正是想要的行为。判据因此改回**归属项目 id**（与 mobile `draftProjectRef` 同形）——
  // 只加持久化而不改这条判据，会让传完的附件掉进另一个项目的草稿。
  // 卸载后到岸的上传没有 local state 可写（React 会静默丢弃 setState），必须改写存档草稿
  const mountedRef = useRef(true);
  useEffect(() => {
    // setup 里必须重新置 true（review #5 minor）：dev 的 `<React.StrictMode>` 会
    // 「挂载 → 跑 effect → 清理 → 再跑 effect」，只在 cleanup 里置 false 的话，
    // 组件明明还活着，标志却停在 false —— 到岸的上传会走"已卸载"分支。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // 2026-09-01（Meng）：键从裸 projectId 换成 项目×标签页（draftKey）——切 tab 与切项目
  // 走同一条存回/载入路径，同项目里各页的未发文字各留各的。判据与机制原样保留。
  const draftKeyRef = useRef<string | null>(draftKey);
  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef<AttachmentRef[]>(attachments);
  attachmentsRef.current = attachments;
  useEffect(() => {
    const prev = draftKeyRef.current;
    if (prev === draftKey) return;
    setComposerDraft<AttachmentRef>(prev, { text: textRef.current, attachments: attachmentsRef.current });
    draftKeyRef.current = draftKey;
    const next = getComposerDraft<AttachmentRef>(draftKey);
    textRef.current = next.text;
    setText(next.text);
    setAttachments(next.attachments);
    setAuto(null);
  }, [draftKey]);

  // 认领「从组件外并进存档的附件」（review #2 major）：上传起飞后如果切走过、又在落地前
  // 切回来，到岸的那一发写的是**存档**（旧实例已卸载），新实例的 local state 对此一无所知 ——
  // UI 上看不见 chip、发送键还会放行、随便敲个字更会把存档一起覆盖掉。订阅广播把它接回来。
  // 只认属于当前项目的那条；文本仍以本地为准（用户可能正在打字，存档里的是较旧的快照）。
  useEffect(() => {
    // 两条路，各管各的一段（review #3 + #4 两轮 major 的合并结论）：
    //
    // ① **广播** —— 到岸那一发直接把**附件本身**递过来，按 `path` 去重后精确追加。
    //    不整份重读存档替换：那样会把用户刚点掉的 chip 从存档里复活回来。
    //    也不比长度：`prev` 与存档完全可能**等长而内容不同**（本地刚拖进来 F2 还没落盘，
    //    旧的在飞上传 F1 读到旧存档写成 [F1]）—— 比长度就当"没变化"，F1 当场丢。
    // ② **装完订阅立刻对账一次** —— 初值是 render 阶段的快照，订阅要等 passive effect
    //    才装上，落在两者之间的广播谁都收不到。这一次对账按 `path` 取并集补回来；
    //    它只在挂载/切项目后紧接着跑，那时本地刚从存档载入，并集不会复活任何东西。
    const unsub = subscribeDraftAppend<AttachmentRef>((changed, att) => {
      if (changed !== draftKey) return;
      setAttachments((prev) => (prev.some((a) => a.path === att.path) ? prev : [...prev, att]));
    });
    setAttachments((prev) => mergeAttachmentsById(prev, getComposerDraft<AttachmentRef>(draftKey).attachments));
    return unsub;
  }, [draftKey]);

  // **每次变更都落存储**（不是只在切项目时落）：web 的 `ChatPane` 是三选一渲染，切到
  // preview / history 会把 `<Composer>` 整个卸载，React state 当场销毁 —— 只在切项目时
  // 落库救不了这条路径。写的是 sessionStorage，量极小且同步，不做防抖：防抖会让卸载
  // 前最后几个字来不及落盘，而卸载是同步发生的。
  //
  // **deps 里刻意没有 draftKey，落库的键也取自 `draftKeyRef`**（自查修复，实测坐实）：
  // 切项目/切 tab 那一帧，draftKey 已经是新的，而 text/attachments 还是**旧页**的
  // （切换 effect 的 setState 要到下一帧才生效）。若 deps 含 projectId，这一帧就会以
  // 「新 id + 旧内容」写库 —— 把 A 的整份草稿种进 B。实测写入日志逐条抓到：
  //   N   : {a:{…}, b:{text:"A文字", attachments:[A的附件]}}   ← 种进去
  //   N+1 : {a:{…}, b:{text:"",      attachments:[A的附件]}}   ← 文本被清成 B 的，附件留下
  // 而上面那个 adopt() 会读到 B 里这份脏数据、把它**扶正**进 B 的本地状态，两个错叠加。
  // 去掉 projectId 之后：切换帧 text/attachments 未变 → effect 不跑 → 不写；下一帧状态
  // 换成 B 的了，此时 draftKeyRef 也已是 B，写的就是 B 自己的内容。
  useEffect(() => {
    setComposerDraft<AttachmentRef>(draftKeyRef.current, { text, attachments });
  }, [text, attachments]);

  // 在飞上传（2026-09-12 直改㉗）：状态活在 shared `upload-queue`（按项目分桶、逐个顺序传、失败行带重试 / 取消；
  // 失败行也算「上传中」锁发送键）。仍在组件外（三选一渲染会卸载本组件，T8 闸门不能跟着归零）。
  const uploading = useSyncExternalStore(subscribeUploads, () => uploadsPending(projectId));
  // 2026-09-08 Ethan：上传中不只转圈——与 Library 同一颗进度饼（多文件按整批字节折算）
  const uploadFrac = useSyncExternalStore(subscribeUploads, () => uploadProgress(projectId));
  const uploadRows = useSyncExternalStore(subscribeUploads, () => uploadItems(projectId));
  const [upOpen, setUpOpen] = useState(false);
  const upRef = useRef<HTMLDivElement>(null);
  const attachBtnRef = useRef<HTMLButtonElement>(null);
  // 2026-09-16 · web 口述到岸：文本从组件外并进草稿（存档已写），挂载中的本实例认领属于本页的那一段
  useEffect(() => subscribeDraftText((key, spoken) => {
    if (key !== draftKeyRef.current) return;
    setText((prev) => joinDraftText(prev, spoken));
    requestAnimationFrame(() => taRef.current?.focus());
  }), []);
  // 点外关闭（与 chatq 弹层同一手法）；按钮本身不算「外」——否则 mousedown 先关、click 再开，永远关不上
  useEffect(() => {
    if (!upOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (attachBtnRef.current?.contains(target)) return;
      if (upRef.current && !upRef.current.contains(target)) setUpOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [upOpen]);
  // 行都没了（整批清掉 / 全取消）或切了项目 ⇒ 收弹层
  useEffect(() => {
    if (uploadRows.length === 0) setUpOpen(false);
  }, [uploadRows.length]);
  useEffect(() => setUpOpen(false), [projectId]);
  // T351 · 项目房的会议键：这台 Studio 能发起 Teams 参会时，点它先出二选一菜单（录音 / Teams 参会）；席位房、不能参会的项目照旧直接录音
  const canMeetBot = useProjectsStore((s) => (projectId && !parseStaffRoom(projectId) ? s.projects.find((p) => p.id === projectId)?.meetbot === true : false));
  const meetBotBusy = useActiveProjectStore((s) => meetBotLive(s.meetbot));
  const [meetMenuOpen, setMeetMenuOpen] = useState(false);
  const [meetJoinOpen, setMeetJoinOpen] = useState(false);
  const meetMenuRef = useRef<HTMLDivElement>(null);
  // 点外关闭；会议键本身不算「外」（同上传弹层的手法）。Esc 也关
  useEffect(() => {
    if (!meetMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (hostRef.current?.querySelector('.talk-btn[data-kind="group"]')?.contains(target)) return;
      if (meetMenuRef.current && !meetMenuRef.current.contains(target)) setMeetMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMeetMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [meetMenuOpen]);
  // 换房即收菜单与对话框
  useEffect(() => {
    setMeetMenuOpen(false);
    setMeetJoinOpen(false);
  }, [projectId]);

  /** 当前过滤后的预设（不截断——列表只**显示** 5 行，多的滑动看）。 */
  const candidates = auto ? filterAutoInputs(presets, auto.query) : [];
  /** 弹层出现的判据：在 `@token` 上，且要么有命中、要么刚敲完 `@`（空过滤串时哪怕一条预设都没有也弹——设置键得让人找得到）。 */
  const autoOpen = auto !== null && (candidates.length > 0 || auto.query === "");
  // 2026-09-17 · 列表跟人走（服务端正本）：弹层一打开就向服务端刷新一次（≥ 3 s 间隔），别的设备加的这次就能选到
  useEffect(() => {
    if (autoOpen) refreshAutoInput();
  }, [autoOpen]);
  const autoListRef = useRef<HTMLDivElement>(null);
  /** 高亮行刚被鼠标滑动挪过（不是键盘 / 过滤串变化）：这一次不滚列表，免得行在指针下面跳。 */
  const autoHoverRef = useRef(false);
  /** 上一次 mousemove 的指针坐标：列表滚动时 Chromium 会补发坐标不变的 mousemove，那不算人在滑鼠标。 */
  const autoMouseRef = useRef<{ x: number; y: number } | null>(null);
  // 键盘上下移动高亮行时把它滚进可视区（列表只显示 5 行）
  useEffect(() => {
    if (!auto) return;
    if (autoHoverRef.current) {
      autoHoverRef.current = false;
      return;
    }
    autoListRef.current?.querySelector<HTMLElement>(".ai-row.on")?.scrollIntoView?.({ block: "nearest" });
  }, [auto]);

  /** 光标处若是 @token 则打开预设列表（过滤串变了高亮回到第一行；没变就把高亮夹回命中范围内）。 */
  const detectAuto = (v: string, caret: number) => {
    const query = autoInputQueryAt(v, caret);
    if (query === null) {
      setAuto(null);
      return;
    }
    setAuto((prev) => {
      if (!prev || prev.query !== query) return { query, index: 0 };
      const count = filterAutoInputs(presets, query).length;
      return { query, index: Math.min(prev.index, Math.max(0, count - 1)) };
    });
  };

  /** 点选一条预设：`@query` 整段换成预设正文（`@` 去掉），光标落在正文之后。 */
  const pickAuto = (preset: string) => {
    const ta = taRef.current;
    if (!ta || !auto) return;
    const applied = applyAutoInput(text, ta.selectionStart, preset);
    if (!applied) return;
    setText(applied.text);
    setAuto(null);
    requestAnimationFrame(() => {
      ta.focus();
      ta.selectionStart = ta.selectionEnd = applied.caret;
    });
  };

  const openAutoSettings = () => {
    setAuto(null);
    setAutoSettings(true);
  };

  const submit = () => {
    // 提交闸门走 shared 同源谓词（T8）。守卫放在 submit 里而非只禁按钮——Enter 是第二条
    // 提交路径，只禁按钮会让回车照样发出去，把还没拿到 ref 的附件漏在本条消息外。
    // T145 review#1 · 这道闸必须与按钮**同一份判定**：只改按钮、而这道闸仍用 composerCanSend 的话，
    // 面板等数据时按钮转着且点不动，回车却照样发得出去 —— 正是上面这条注释警告的那件事。
    if (composerSendState({ text, attachmentCount: attachments.length, uploading, dataPending, connBusy, memoryDegraded }).disabled) return;
    // 口述识别中输入框在场（可以接着打字），发送键禁用 —— 回车走同一道闸，识别结果到岸前不发出半截
    if (dictating) return;
    const t = text.trim();
    // **发不出去就一个字都别清**（review #3 @ `90a7eac`）：断线时 send 返回 false、只弹一条
    // toast，而下面这几行会把 state 与 sessionStorage 草稿一起抹掉 —— 用户打的内容凭空消失，
    // 正是 B3 那整条草稿线要防的事。失败时原样留在输入框，连上后重按 Enter 即可。
    if (!sendChat(t, attachments.length ? attachments : undefined)) return;
    setText("");
    setAttachments([]);
    setAuto(null);
    // 存储条目一并清（空草稿 → setComposerDraft 自己删条目）。不能只清 state：
    // 那条 sessionStorage 记录会活过卸载，切走再回来草稿就"诈尸"了。
    setComposerDraft<AttachmentRef>(draftKey, { text: "", attachments: [] });
    sendTyping(false);
    taRef.current?.focus();
  };

  const onType = (v: string) => {
    setText(v);
    detectAuto(v, taRef.current?.selectionStart ?? v.length);
    sendTyping(true);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => sendTyping(false), 2500);
  };

  // 2026-09-12 直改㉗：批次进 shared 上传队列（逐个顺序传、一行失败不拖累别的、失败行带重试 / 取消，
  // 失败行也算「上传中」锁发送键 —— Ethan 拍板，不让消息发出去却悄悄少一个附件）。
  // 从前这里是一段 `for await` + 在飞计数；现在只剩四条入口的咽喉 + 平台驱动。
  const uploadFiles = useCallback((files: FileList | File[]) => {
    // **先快照再做任何异步的事**（根因）：文件选择框传进来的是**活的 FileList**，onChange 紧接着
    // `input.value = ""`，Chromium 会把同一个对象就地清空 —— 从前 `for (const f of files)` 第一个文件
    // await 完一看长度已是 0 就退出，多选只传了一个（Chromium 151 headless 实测 1/3；快照 3/3）。
    const list = Array.from(files);
    // 归属在发起时钉死：上传是异步的，期间用户可能已经切走，而 ref 是**项目作用域**的
    // 产物；附件落回**发起时所在的那一页**的草稿（draftKey 钉在行上）。
    const owner = projectId;
    if (!owner || list.length === 0) return;
    const ownerKey = draftKeyRef.current ?? owner;
    // **锁挂在入口而不是按钮上**（review #1 minor）：按钮变灰只挡住"点"，而粘贴、拖拽、
    // 以及 imperative 的 `addFiles` 都直接落到这里 —— 这里是四条入口的唯一咽喉，堵它就全堵住了。
    if (lockedRef.current) {
      push({ tone: "error", text: t("meeting.pipelineBusy") });
      return;
    }
    // 超限的当场提示并筛掉，队列只认能传的
    const accepted: Array<{ name: string; size: number; payload: File }> = [];
    for (const f of list) {
      // 2026-09-12 Ethan：上限 200MB → 2GB（shared 常量，服务端同值）；File 是磁盘背书的惰性 Blob，分片时每片才切，不整份进内存
      if (f.size > UPLOAD_MAX_BYTES) {
        push({ tone: "error", text: t("common.fileTooLarge", { name: f.name }) });
        continue;
      }
      accepted.push({ name: f.name, size: Math.max(1, f.size), payload: f });
    }
    enqueueUploads<File>(owner, ownerKey, accepted, {
      upload: (item, onProgress, signal) => api.upload(owner, item.name, item.payload, item.payload.type || "application/octet-stream", (_frac, loaded, total) => onProgress(loaded, Math.max(1, total)), signal),
      // 三种到岸情形，判据是「**组件还活着** 且 还停在发起页」（review #1 major 补上前半句）：
      //  ① 活着且没切走 → 进 local state（persist effect 会同步落盘）
      //  ② 已切到别的项目 / 别的页 → 并进那一页的存档草稿，切回来就在
      //  ③ **组件已被卸载**（切了 preview/history）→ 同样只能并进存档：此时
      //     setAttachments 会被 React 静默丢弃，附件就这么凭空消失，只剩"文字在图没了"
      landed: (item, ref) => {
        if (mountedRef.current && draftKeyRef.current === item.draftKey) {
          setAttachments((prev) => [...prev, ref]);
        } else {
          appendDraftAttachment<AttachmentRef>(item.draftKey, ref);
        }
      },
      failed: (item, err) => push({ tone: "error", text: t("composer.uploadItemFailed", { name: item.name, reason: err instanceof Error && err.message ? err.message : t("common.uploadFailed") }) }),
    });
  }, [projectId, push]);

  useImperativeHandle(ref, () => ({
    addFiles: (files) => void uploadFiles(files),
    setText: (v) => {
      setText(v);
      taRef.current?.focus();
    },
  }), [uploadFiles]);

  // 会议流水线在跑（转写/总结/等勾选/写队列）→ 开会按钮转圈且不可再点：一场没走完就
  // 起第二场，服务端也会拒（每项目单场），提前在入口拦住比让人点了才被拒更清楚。
  const meetingStage = useActiveProjectStore((s) => s.meeting.stage);
  const meetingBusy = meetingStage !== "idle";
  const chatPending = useActiveProjectStore((s) => s.chatPending);
  const messages = useActiveProjectStore((s) => s.messages);
  const turn = useActiveProjectStore((s) => s.turn);
  // T145 · 右侧面板此刻在不在等数据 —— 与四个面板同一个事实源，发送键只是接上它
  const dataPending = useActiveProjectStore(projectDataPending);
  // 2026-08-28 · 连接层在忙（syncing/重连中）—— 判据与（硬相位仍在用的）遮罩同源；
  // 软相位不再全屏盖，只压这一颗发送键（disabled + 三柱动画），输入不被打断
  const connBusy = useOverlayState().connBusy;
  /**
   * 开会键的忙 = AI 在跑 或 会议流水线在处理（用户 2026-07-30 拍板"两种都算"，shared `composerInputsLocked`）。
   * 附件键另读 shared `composerAttachLocked`（T337，Ethan 2026-10-31）：回合在跑时发出的话会排队或并入当前轮，附件跟文字一样能发，
   * 所以附件只在会议流水线在处理时锁。
   */
  const inputsLocked = composerInputsLocked({ turnActivity: turn.activity, meetingStage });
  const attachLocked = composerAttachLocked({ meetingStage });
  // 会议在处理或连接在路上时收起上传进度弹层：附件键此时禁用（见下），弹层不能留在一颗点不了的键上
  useEffect(() => {
    if (attachLocked || connBusy) setUpOpen(false);
  }, [attachLocked, connBusy]);
  // 三颗对话入口的可用性**各算一次**：按钮的 disabled / title / data-state 读的是同一个对象，判据不会两处漂开。
  // 2026-09-16（Ethan）：单人通话只存在于**自己的 Assistant 房**——别的房间它永远不可用，直接不渲染（`hidden`）；
  // 无 key / 通话中是临时状态，仍置灰带原因。
  // 发送位显示三柱联网态（connBusy）时第二行左边几颗全部禁用、照常在场（2026-10-14 Ethan；此前整组隐藏。iOS 2026-10-20 起同样禁用不隐藏）。
  const soloNoRoom = !staffId || !staffOwned;
  const syncingText = t("composer.auxSyncing");
  // 识别中这颗是菊花，点它取消这次口述（audit @ dc775de2 #1：识别中 DictationField 不在，它的取消键也不在；Esc 见上方 transcribing 那个 effect）。
  const talkDictate = {
    onPick: () => (transcribing ? cancelDictation() : void startDictation()),
    disabled: (dictating && !transcribing) || connBusy || !projectId,
    reason: connBusy ? syncingText : undefined,
    hint: transcribing ? t("dictation.transcribing") : t("talk.dictateHint"),
    state: transcribing ? "transcribing" : connBusy ? "syncing" : "on",
  };
  const talkSolo = {
    onPick: () => staffId && void startVoiceCall(staffId),
    disabled: soloNoRoom || !voiceCap || callActive || connBusy,
    hidden: soloNoRoom || demo,
    reason: !voiceCap ? t("voice.noKey") : callActive ? t("voice.busy") : connBusy ? syncingText : undefined,
    hint: t("talk.soloHint", { name: staffName ?? "Assistant" }),
    state: soloNoRoom ? "noroom" : !voiceCap ? "nokey" : callActive ? "busy" : connBusy ? "syncing" : "on",
  };
  const talkGroup = {
    onPick: () => (canMeetBot ? setMeetMenuOpen((v) => !v) : void startMeetingRecording()),
    disabled: inputsLocked || connBusy || !projectId,
    reason: meetingBusy ? t("meeting.pipelineBusy") : inputsLocked ? t("composer.turnBusy") : connBusy ? syncingText : undefined,
    // 席位房的录音不是"开会"，是把说的话转成一条发给它的消息 —— 提示词照实说
    hint: staffId ? t("talk.groupHintStaff", { name: staffName ?? "Assistant" }) : t("talk.groupHint"),
    state: meetingBusy ? "busy" : inputsLocked || !projectId ? "locked" : connBusy ? "syncing" : "on",
    expanded: canMeetBot ? meetMenuOpen : undefined,
  };
  // 会议键变得不可点（AI 开跑 / 会议在处理 / 断线）⇒ 菜单一起收
  useEffect(() => {
    if (talkGroup.disabled) setMeetMenuOpen(false);
  }, [talkGroup.disabled]);

  // 五调（Meng 2026-08-29）：ask/gate 卡在场时整个输入区 disabled —— 挂卡覆盖层已把
  // composer 盖住（.ask-wrap 底部 absolute），这里是键盘焦点面的双保险。
  // 2026-09-16（Ethan）：这个房间的卡不分来源、不分 room 全弹在聊天窗口（AskCards 一条队），
  // 所以只要还有卡挂着，输入区就是被盖住的。
  const asksUp = useActiveProjectStore((s) => s.asks.some((a) => a.projectId === s.projectId));
  // 2026-08-27（向 iOS 对齐）：回合在跑且无草稿 ⇒ 发送位整个变「停止」。Easy 模式
  // 藏掉整条 chat-head 后，这里是急停的唯一落点。
  // 2026-08-30（Meng）：按**当前标签页**收窄（shared turnActiveInRoom）——别页在跑时
  // 本页显示正常发送键（发送照旧排队），停止键只在轮所在页出现、只打断本页的轮。
  // 2026-09-01（Meng）：Auto-Run 的宿主闸窗口（reviewer 独立管线，最长 45 分钟）
  // 里引擎轮是 idle 的——只看 turn 会让 run 明明在本页持续输出、发送键却回常规态。
  // 忙态补上 run 半边（runActiveInRoom，room 由服务端 peekTaskRoom 盖章、宁缺勿猜）；
  // 停止键相应分派：本页有在跑的轮就打断轮，否则（宿主闸窗口）等价于面板的 Stop Auto-Run。
  const run = useActiveProjectStore((s) => s.run);
  const turnBusyHere = turnActiveInRoom(turn, activeChatRoom);
  // 2026-10-26（Ethan 报：定时任务占道时只读降级的聊天轮在跑，发送键没变停止键）：降级的聊天轮不占引擎道、没有 turn 帧，
  // 忙态只有本页的 aiTyping ⇒ 发送位也认它（shared chatSeatActiveInRoom）；停止键带上本页，服务端只停这一页上的轮（iOS Composer 同款）
  const chatBusyHere = useActiveProjectStore((s) => chatSeatActiveInRoom(s, activeChatRoom));
  const busy = turnBusyHere || chatBusyHere || runActiveInRoom(run, activeChatRoom);
  const stop = () => (turnBusyHere || chatBusyHere ? interruptTurn(activeChatRoom) : stopRun());
  // uploadFiles 是 useCallback（imperative handle 挂在它上面）——用 ref 读最新的附件锁，
  // 免得把 attachLocked 塞进依赖数组、让它每翻一次就重建一次回调与 handle。
  const lockedRef = useRef(attachLocked);
  lockedRef.current = attachLocked;
  const aiTyping = useActiveProjectStore((s) => s.aiTyping);
  const [qOpen, setQOpen] = useState(false);
  const qRef = useRef<HTMLDivElement>(null);
  // 清单客户端自导（与 pending 计数同谓词，msg 帧一到即同步）；未点亮=空
  const qItems = useMemo(() => pendingChatMessages({ chatPending, messages, turn, aiTyping }), [chatPending, messages, turn, aiTyping]);
  // 入口形态双端同源走 shared 的 chatQueueEntry（2026-08-27 暂停阀门整体下线：
  // 各条路由同一语义——忙时静默持有、放出时合并成一轮，入口不再分 pausable）
  const { usable: showQueue } = chatQueueEntry({ chatPending, itemCount: qItems.length });

  // 点外关闭
  useEffect(() => {
    if (!qOpen) return;
    const onDown = (e: MouseEvent) => {
      if (qRef.current && !qRef.current.contains(e.target as Node)) setQOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [qOpen]);

  // 切项目收起弹层
  useEffect(() => setQOpen(false), [projectId]);

  // 入口退场时同步收弹层——否则"Auto 已关 + 播完最后一项"后入口消失而 qOpen
  // 残留 true，下次重开 Auto 旧弹层会自己蹦出来
  useEffect(() => {
    if (!showQueue) setQOpen(false);
  }, [showQueue]);

  const attachTitle = attachLocked ? t("meeting.pipelineBusy") : connBusy ? syncingText : uploading ? t("composer.uploadsShow", { count: uploadRows.length }) : t("composer.uploadAttachment");
  /** 一颗对话入口：只画图标，名字进 aria-label（可访问名），名字 + 说明 / 不可用原因进 title（悬停可见，读屏作为描述读出）。
   *  `busyNow`（识别中 / 通话中 / 会议流水线在跑）着主色，禁用时也不淡出 —— 菊花要看得清。 */
  const talkButton = (kind: "dictate" | "solo" | "group", icon: ReactNode, label: string, opt: { onPick: () => void; disabled: boolean; reason?: string; hint: string; state: string; expanded?: boolean }, busyNow: boolean) => (
    <button
      type="button"
      className={`icon-btn ghost talk-btn${busyNow ? " busy" : ""}`}
      data-kind={kind}
      data-state={opt.state}
      disabled={opt.disabled}
      title={`${label} · ${opt.disabled && opt.reason ? opt.reason : opt.hint}`}
      aria-label={label}
      aria-haspopup={opt.expanded !== undefined ? "menu" : undefined}
      aria-expanded={opt.expanded}
      onClick={opt.onPick}
    >
      {icon}
    </button>
  );

  return (
    <div className="composer-wrap" ref={hostRef}>
      {autoSettings && <AutoInputSettings onClose={() => setAutoSettings(false)} />}
      {meetJoinOpen && projectId && <MeetBotJoinDialogHost projectId={projectId} onClose={() => setMeetJoinOpen(false)} />}
      <div className="composer-inner">
        {showQueue && (
        <div className="chatq-anchor" ref={qRef}>
          {qOpen && (
            <div className="chatq-pop">
              <div className="chatq-title">
                {staffName ? t("composer.queueHeaderFor", { name: staffName.toUpperCase() }) : t("composer.queueHeader")}
                {qItems.length > 0 ? ` · ${qItems.length}` : ""}
              </div>
              {qItems.length === 0 && <div className="chatq-empty">{t("composer.queueEmpty")}</div>}
              {qItems.map((q) => (
                <div key={q.id} className="chatq-row">
                  {/* 队列里每条按定义都带 @GenkiAI，而列表标题本身就是「QUEUED FOR
                      GENKIAI」——原样印一遍纯属噪音，与气泡走同一条剥离（T10） */}
                  <span className="chatq-text">
                    {stripLeadingGenkiAIMention(q.text) || t("composer.queueAttachment", { count: ((q.meta?.["attachments"] as unknown[] | undefined) ?? []).length })}
                  </span>
                  <button className="ghost chatq-x" title={t("composer.queueRemove")} onClick={() => dequeueChat(q.id)}>
                    <IcoX size={12} />
                  </button>
                </div>
              ))}
              {/* 忙时静默持有（B8 起）：@ 不进时间线、当前这轮答完才放出来，压着的几条合成一轮（合并投递，2026-11-15）。
                  文案说的就是这件事——三条路由同一语义（暂停阀门 2026-08-27 已整体下线） */}
              {qItems.length > 0 && <div className="chatq-note">{staffName ? t("composer.queueHoldNoteFor", { name: staffName }) : t("composer.queueHoldNote")}</div>}
            </div>
          )}
          {/* 2026-08-27（Meng 拍板）：入口收成纯图标——「icon+Queued 文字」太冗长；
              有活账才出现（usable 判据），条数细节进 title/aria，点开弹层看清单。 */}
          <button
            className={`chatq-fab ${qOpen ? "on" : ""}`}
            title={`${t("composer.queueFabTitle")}${qItems.length > 0 ? ` (${qItems.length})` : ""}`}
            aria-label={`${t("composer.queueFabTitle")}${qItems.length > 0 ? ` (${qItems.length})` : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setQOpen(!qOpen)}
          >
            <IcoMsgQueue size={15} />
            {qItems.length > 0 && <span className="chatq-fab-badge">{qItems.length > 99 ? "99+" : qItems.length}</span>}
          </button>
        </div>
        )}
        {/* T351 · Teams 参会状态卡（只在项目房；席位房那一格恒 null）。和录音 HUD 互不排斥 */}
        {!staffId && <MeetBotCardHost />}
        {attachments.length > 0 && (
          <div className="attach-tray" data-testid="attach-tray">
            {attachments.map((a, i) => (
              <AttachTile key={`${a.path}-${i}`} projectId={projectId} a={a} onRemove={() => setAttachments((p) => p.filter((_, j) => j !== i))} />
            ))}
          </div>
        )}
        <div className="composer-shell">
          <div className={`composer${dictating ? " dictating" : ""}`}>
            {autoOpen && auto && (
              <div className="ai-pop" data-testid="auto-input-pop" role="dialog" aria-label={AUTO_INPUT_TITLE}>
                <div className="ai-head">
                  <span className="ai-title">{AUTO_INPUT_TITLE}</span>
                  {/* mousedown 上 preventDefault：别让 textarea 失焦（与行点选同款） */}
                  <button
                    type="button"
                    className="ghost ai-gear"
                    title={t("autoInput.settings")}
                    aria-label={t("autoInput.settings")}
                    data-testid="auto-input-settings"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      openAutoSettings();
                    }}
                  >
                    <IcoGear size={14} />
                  </button>
                </div>
                {candidates.length > 0 ? (
                  <div className="ai-list" role="listbox" ref={autoListRef}>
                    {candidates.map((p, i) => (
                      <div
                        key={`${i}:${p}`}
                        role="option"
                        aria-selected={i === auto.index}
                        className={`ai-row ${i === auto.index ? "on" : ""}`}
                        title={p}
                        onMouseMove={(e) => {
                          // 鼠标真的滑动了才把高亮挪到指针所在行（默认那条随之灭掉，任何时候只亮一行）；
                          // 坐标没变的是列表滚动后补发的假事件，键盘刚选的行不能被它抢走
                          const m = autoMouseRef.current;
                          if (m && m.x === e.clientX && m.y === e.clientY) return;
                          autoMouseRef.current = { x: e.clientX, y: e.clientY };
                          if (i === auto.index) return;
                          autoHoverRef.current = true;
                          setAuto((prev) => (prev ? { ...prev, index: i } : prev));
                        }}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pickAuto(p);
                        }}
                      >
                        {p}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="ai-empty">{t("autoInput.empty")}</div>
                )}
              </div>
            )}
            {/* 录音 / 失败待决：输入区整个换成 DictationField（textarea 卸下，识别中或结束后重挂、草稿原样回来 —— text 活在 state / 存档里） */}
            {dictField ? (
              <DictationField dict={dict} />
            ) : (
            <textarea
              ref={taRef}
              rows={1}
              disabled={asksUp}
              placeholder={placeholder}
              value={text}
              onChange={(e) => onType(e.target.value)}
              onKeyUp={(e) => {
                // Esc 在 keydown 里已收起弹层；keyup 再重判会因为光标仍停在 @token 上立刻把它重开（audit @ 0199111f #1 补漏 N1）
                if (e.key !== "Escape") detectAuto(e.currentTarget.value, e.currentTarget.selectionStart);
              }}
              onKeyDown={(e) => {
                if (autoOpen && auto) {
                  if (e.key === "Escape") {
                    // 标记已处理：识别中挂在 window 上的 Esc 监听看到 defaultPrevented 就不取消口述
                    e.preventDefault();
                    setAuto(null);
                    return;
                  }
                  if (candidates.length > 0) {
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const d = e.key === "ArrowDown" ? 1 : -1;
                      setAuto((prev) => (prev ? { ...prev, index: (prev.index + d + candidates.length) % candidates.length } : prev));
                      return;
                    }
                    if ((e.key === "Enter" || e.key === "Tab") && !isImeComposing(e)) {
                      e.preventDefault();
                      pickAuto(candidates[auto.index] ?? candidates[0]!);
                      return;
                    }
                  }
                }
                if (isSubmitEnter(e) && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
              onPaste={(e) => {
                const files = [...e.clipboardData.files];
                if (files.length) {
                  e.preventDefault();
                  void uploadFiles(files);
                }
              }}
            />
            )}
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                // 先快照：`e.target.files` 是活的 FileList，下一行清空 input 它就跟着变空（见 uploadFiles）
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = "";
                if (files.length) uploadFiles(files);
              }}
            />
            {/* 2026-10-14（Ethan）：输入框改成两行卡片后第二行放得下，对话入口不再是「一颗键 + 弹出横排」，三颗直接摆出：
                口述、单人通话（只在自己的 Assistant 房）、会议录音，后面是附件。打字时照常在场（iOS 2026-10-20 起同样两行同形、同样在场）。
                只在输入区是 DictationField（录音 / 失败待决）时不渲染。口述识别中只把口述那颗换成菊花（点它取消），其余照常。
                发送位显示三柱联网态（connBusy）时四颗全部禁用、照常在场（2026-10-14 Ethan）。
                会议键忙（inputsLocked = AI 在跑 或 会议流水线在处理）时禁用；附件键只在会议流水线在处理时禁用（attachLocked，T337：
                回合在跑时附件跟文字一样能发，排队或并入当前轮），上传中也不例外。 */}
            {!dictField && (
              <>
              {talkButton("dictate", transcribing ? <IcoSpinner size={16} /> : <IcoMic size={16} />, transcribing ? t("dictation.cancelTranscribing") : t("talk.dictate"), talkDictate, transcribing)}
              {!talkSolo.hidden && talkButton("solo", <IcoPhone size={16} />, t("talk.solo"), talkSolo, callActive)}
              {!demo && talkButton("group", meetingBusy ? <span className="spinner" /> : <IcoMeeting size={16} />, t("talk.group"), talkGroup, meetingBusy)}
              {!demo && meetMenuOpen && canMeetBot && (
                <MeetingPickMenu
                  popRef={meetMenuRef}
                  botLive={meetBotBusy}
                  onRecord={() => {
                    setMeetMenuOpen(false);
                    void startMeetingRecording();
                  }}
                  onJoin={() => {
                    setMeetMenuOpen(false);
                    setMeetJoinOpen(true);
                  }}
                />
              )}
              {/* 2026-09-12（Ethan）· 上传中这颗键显示进度饼，不忙时可点开上方弹层看每个文件的进度、重试 / 取消。 */}
              <button
                ref={attachBtnRef}
                className={`icon-btn ghost attach-btn ${upOpen ? "on" : ""}`}
                type="button"
                title={attachTitle}
                aria-label={attachTitle}
                aria-expanded={uploading ? upOpen : undefined}
                onClick={() => (uploading ? setUpOpen((v) => !v) : fileRef.current?.click())}
                disabled={attachLocked || connBusy}
              >
                {uploading ? <ProgressPie frac={uploadFrac} size={15} title={`${Math.round(uploadFrac * 100)}%`} /> : <IcoClip size={15} />}
              </button>
              {upOpen && uploadRows.length > 0 && <UploadPopover rows={uploadRows} popRef={upRef} />}
              </>
            )}
            <SendButton text={text} attachmentCount={attachments.length} uploading={uploading} dataPending={dataPending} connBusy={connBusy} busy={busy} memoryDegraded={memoryDegraded} dictating={dictating} onSend={submit} onStop={stop} />
          </div>
        </div>
      </div>
    </div>
  );
});
