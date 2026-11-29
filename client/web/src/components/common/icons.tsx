import type { ReactNode, SVGProps } from "react";

/** 线性图标（lucide 风格，stroke=currentColor）—— 全站统一，替代 emoji。 */
type IcoProps = SVGProps<SVGSVGElement> & { size?: number };

function I({ size = 14, children, ...rest }: IcoProps & { children: ReactNode }) {
  return (
    <svg
      className="ico"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...rest}
    >
      {children}
    </svg>
  );
}

/** admin 组 */
export const IcoShield = (p: IcoProps) => (
  <I {...p}>
    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1 1 0 0 1 1.52 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z" />
  </I>
);
/** GenkiAI 主项目 */
export const IcoZap = (p: IcoProps) => (
  <I {...p}>
    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
  </I>
);
/** 房间设置（标题行右端）：Hugeicons settings-05（Ethan 2026-10-24 指定，替掉齿轮） */
export const IcoSettings = (p: IcoProps) => (
  <I {...p}>
    <path strokeLinejoin="round" d="M2.5 12c0-4.478 0-6.718 1.391-8.109S7.521 2.5 12 2.5c4.478 0 6.718 0 8.109 1.391S21.5 7.521 21.5 12c0 4.478 0 6.718-1.391 8.109S16.479 21.5 12 21.5c-4.478 0-6.718 0-8.109-1.391S2.5 16.479 2.5 12Z" />
    <path d="M8.5 10a1.5 1.5 0 1 1 0-3a1.5 1.5 0 0 1 0 3Zm7 7a1.5 1.5 0 1 0 0-3a1.5 1.5 0 0 0 0 3Z" />
    <path strokeLinecap="round" d="M10 8.5h7m-3 7H7" />
  </I>
);
/** 团队与成员 */
export const IcoUsers = (p: IcoProps) => (
  <I {...p}>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </I>
);
/** 共享域（2026-09-17）：rail 行名字前的小链环 = 这个项目属于某个共享域 */
export const IcoLink = (p: IcoProps) => (
  <I {...p}>
    <path d="M9 17H7A5 5 0 0 1 7 7h2" />
    <path d="M15 7h2a5 5 0 1 1 0 10h-2" />
    <line x1="8" x2="16" y1="12" y2="12" />
  </I>
);
/** 项目（T155 · rail 的 Project tab 在收起态用它当图标） */
export const IcoFolder = (p: IcoProps) => (
  <I {...p}>
    <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
  </I>
);
/** Library 底部「New folder」（lucide folder-plus） */
export const IcoFolderPlus = (p: IcoProps) => (
  <I {...p}>
    <path d="M12 10v6" />
    <path d="M9 13h6" />
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  </I>
);
/** Library 文件行的文件图标（lucide file-text） */
export const IcoFile = (p: IcoProps) => (
  <I {...p}>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    <path d="M16 13H8" />
    <path d="M16 17H8" />
    <path d="M10 9H8" />
  </I>
);
/** Library 底部「Upload file」：向上的箭头（duo mockup 同款） */
export const IcoUpload = (p: IcoProps) => (
  <I {...p}>
    <path d="M12 19V5" />
    <path d="m5 12 7-7 7 7" />
  </I>
);
/** 行尾的进入 / 展开指示（lucide chevron-right） */
export const IcoChevronRight = (p: IcoProps) => (
  <I {...p}>
    <path d="m9 18 6-6-6-6" />
  </I>
);
/** Library · Skills 行的图标块（lucide wand-sparkles） */
export const IcoWand = (p: IcoProps) => (
  <I {...p}>
    <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72" />
    <path d="m14 7 3 3" />
    <path d="M5 6v4" />
    <path d="M19 14v4" />
    <path d="M10 2v2" />
    <path d="M7 8H3" />
    <path d="M21 16h-4" />
    <path d="M11 3H9" />
  </I>
);
/** Library · MCP 行的图标块（lucide puzzle） */
export const IcoPuzzle = (p: IcoProps) => (
  <I {...p}>
    <path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z" />
  </I>
);
/** Library（T165 · rail 第三 tab 收起态图标：一本打开的书） */
export const IcoLibrary = (p: IcoProps) => (
  <I {...p}>
    <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
    <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
  </I>
);
/** 必须档锁定（T165 · Library 面板里 required 条目的锁形标记 —— 不是交互控件） */
export const IcoLock = (p: IcoProps) => (
  <I {...p}>
    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </I>
);
/** 退出登录 */
export const IcoLogout = (p: IcoProps) => (
  <I {...p}>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    <polyline points="16 17 21 12 16 7" />
    <line x1="21" x2="9" y1="12" y2="12" />
  </I>
);
/** 删除 */
export const IcoTrash = (p: IcoProps) => (
  <I {...p}>
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <line x1="10" x2="10" y1="11" y2="17" />
    <line x1="14" x2="14" y1="11" y2="17" />
  </I>
);
/** 关闭 / 移除 */
export const IcoX = (p: IcoProps) => (
  <I {...p}>
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </I>
);
/** 无权限 */
export const IcoBan = (p: IcoProps) => (
  <I {...p}>
    <circle cx="12" cy="12" r="10" />
    <path d="m4.9 4.9 14.2 14.2" />
  </I>
);
/** STATUS */
export const IcoActivity = (p: IcoProps) => (
  <I {...p}>
    <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
  </I>
);
/** 需求草稿（Octicons dashed circle，fill 风格） */
export const IcoDraft = ({ size = 14, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 16 16" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0M3.802 7.334a.75.75 0 0 0-1.482-.233a5.8 5.8 0 0 0 0 1.798a.749.749 0 1 0 1.482-.233a4.3 4.3 0 0 1 0-1.332M8 2.25a6 6 0 0 0-.899.07a.749.749 0 1 0 .233 1.482a4.3 4.3 0 0 1 1.332 0a.75.75 0 0 0 .233-1.482A6 6 0 0 0 8 2.25m-.666 9.948a.75.75 0 0 0-.233 1.482a5.8 5.8 0 0 0 1.798 0a.749.749 0 1 0-.233-1.482a4.3 4.3 0 0 1-1.332 0m6.346-5.097a.749.749 0 1 0-1.482.233a4.3 4.3 0 0 1 0 1.332a.75.75 0 0 0 1.482.233a5.8 5.8 0 0 0 0-1.798m-8.178-2.54a.75.75 0 0 0-.882-1.213A5.8 5.8 0 0 0 3.348 4.62a.749.749 0 1 0 1.213.882c.263-.361.58-.678.941-.941m-.941 5.937a.75.75 0 0 0-1.213.882a5.8 5.8 0 0 0 1.272 1.272a.749.749 0 1 0 .882-1.213a4.3 4.3 0 0 1-.941-.941m6.819-7.15a.749.749 0 1 0-.882 1.213c.36.263.679.58.941.941a.75.75 0 0 0 1.213-.882a5.8 5.8 0 0 0-1.272-1.272m1.272 8.032a.749.749 0 1 0-1.213-.882c-.262.36-.581.679-.941.941a.75.75 0 0 0 .882 1.213a5.8 5.8 0 0 0 1.272-1.272"
    />
  </svg>
);
/** BUG/FEATURE（Mage Icons list，fill 风格） */
export const IcoQueue = ({ size = 14, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M15.25 2h-6.5A6.76 6.76 0 0 0 2 8.75v6.5A6.75 6.75 0 0 0 8.75 22h6.5A6.75 6.75 0 0 0 22 15.25v-6.5A6.76 6.76 0 0 0 15.25 2M8.04 17.48a1.37 1.37 0 1 1 1.37-1.37a1.36 1.36 0 0 1-1.37 1.37m0-4.11A1.37 1.37 0 1 1 9.41 12a1.36 1.36 0 0 1-1.37 1.42zm0-4.11a1.37 1.37 0 1 1 1.37-1.37a1.36 1.36 0 0 1-1.37 1.37m8.15 7.6h-4.52a.75.75 0 1 1 0-1.5h4.52a.75.75 0 1 1 0 1.5m0-4.11h-4.52a.75.75 0 1 1 0-1.5h4.52a.75.75 0 1 1 0 1.5m0-4.11h-4.52a.75.75 0 0 1 0-1.5h4.52a.75.75 0 1 1 0 1.5"
    />
  </svg>
);
/** 消息排队（Siemens ix，Meng 2026-09-02 换代）—— 输入框上方 pending 队列入口；
 *  iOS QueueControl 的 QUEUE_SVG 同 glyph */
export const IcoMsgQueue = ({ size = 15, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 512 512" aria-hidden {...rest}>
    <path
      fill="currentColor"
      fillRule="evenodd"
      clipRule="evenodd"
      d="M448 64H64v384h384zm-42.667 85.333v-42.666H106.667v42.666zm0 42.667H106.667v213.333h298.666zm-192 42.667H384v42.666H213.333zm0 85.333H128v42.667h85.333z"
    />
  </svg>
);
/** New Chat / 重置（Material Symbols reset —— Ethan 2026-08-08 指定素材，T63 换掉旧 add_box；
 *  iOS ContextRow 的 RESET_SVG 同 glyph） */
export const IcoNewChat = ({ size = 20, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M12 16v-2.5q0-.625.438-1.062T13.5 12H16v1.5h-2.5V16zm1.5 6q-.625 0-1.062-.437T12 20.5V18h1.5v2.5H16V22zm7-6v-2.5H18V12h2.5q.625 0 1.063.438T22 13.5V16zM18 22v-1.5h2.5V18H22v2.5q0 .625-.437 1.063T20.5 22zm2.775-12H18.7q-.65-2.2-2.475-3.6T12 5Q9.075 5 7.037 7.038T5 12q0 1.8.813 3.3T8 17.75V15h2v6H4v-2h2.35Q4.8 17.75 3.9 15.938T3 12q0-1.875.713-3.512t1.924-2.85t2.85-1.925T12 3q3.225 0 5.663 1.988T20.775 10"
    />
  </svg>
);
/** T220 · 席位房「清空对话」（Material cleaning_services，Meng 2026-09-03 指定）—— 左栏 staff/aide 行右侧 */
export const IcoClearChat = ({ size = 20, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M5 23q-.825 0-1.412-.587T3 21v-5q0-2.075 1.463-3.537T8 11h1V3q0-.825.588-1.412T11 1h2q.825 0 1.413.588T15 3v8h1q2.075 0 3.538 1.463T21 16v5q0 .825-.587 1.413T19 23zm0-2h2v-3q0-.425.288-.712T8 17t.713.288T9 18v3h2v-3q0-.425.288-.712T12 17t.713.288T13 18v3h2v-3q0-.425.288-.712T16 17t.713.288T17 18v3h2v-5q0-1.25-.875-2.125T16 13H8q-1.25 0-2.125.875T5 16zm8-10V3h-2v8zm0 0h-2z"
    />
  </svg>
);
/** 待处理（clock）—— GenkiAI 未读消息的 pending 标 */
export const IcoClock = (p: IcoProps) => (
  <I {...p}>
    <circle cx="12" cy="12" r="10" />
    <polyline points="12 6 12 12 16 14" />
  </I>
);
/** 定时任务（全彩闹钟，Firefox OS Emoji / Mozilla —— Ethan 2026-08-05 指定）。
 *  与其余线性图标不同：自带配色，不吃 currentColor，所以不走 `I` 包装。 */
export const IcoCronClock = ({ size = 14, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 512 512" aria-hidden {...rest}>
    <path fill="#6B8DA1" d="M275.816 58.999v123.14c0 10.899-8.917 19.816-19.816 19.816s-19.816-8.917-19.816-19.816V58.999c0-10.899 8.917-19.816 19.816-19.816s19.816 8.917 19.816 19.816m91.749 103.044c7.738 7.738 20.284 7.739 28.022.001l50.586-50.586c7.738-7.738 7.738-20.285 0-28.023s-20.285-7.738-28.023 0l-50.586 50.586c-7.737 7.738-7.736 20.285.001 28.022m-223.123.001c7.738-7.738 7.739-20.284.001-28.022L93.857 83.436c-7.738-7.738-20.285-7.738-28.023 0s-7.738 20.285 0 28.023l50.586 50.586c7.738 7.737 20.284 7.737 28.022-.001m258.984 320.575c7.706-7.706 7.706-20.317 0-28.023l-87.073-87.073c-7.706-7.706-20.317-7.706-28.023 0s-7.706 20.317 0 28.023l87.073 87.073c7.706 7.706 20.317 7.706 28.023 0m-266.829 0l87.073-87.073c7.706-7.706 7.706-20.317 0-28.023s-20.317-7.706-28.023 0l-87.073 87.073c-7.706 7.706-7.706 20.317 0 28.023s20.317 7.706 28.023 0" />
    <path fill="#FFB636" d="M354.319 45.692c36.12-30.974 90.561-29.384 124.768 4.823c34.242 34.242 35.8 88.76 4.727 124.879a8.76 8.76 0 0 1-9.46.405L353.826 55.271a8.76 8.76 0 0 1 .493-9.579M37.669 175.783L158.197 55.255a8.76 8.76 0 0 0-.405-9.46c-36.12-31.073-90.637-29.515-124.879 4.727C-1.293 84.729-2.883 139.17 28.091 175.29a8.75 8.75 0 0 0 9.578.493" />
    <path fill="#FFD469" d="M477.511 108.534c-4.411 0-8.386-3.056-9.377-7.541c-2.136-9.668-6.91-18.579-13.807-25.772c-6.88-7.176-15.559-12.318-25.098-14.871c-5.128-1.372-8.173-6.643-6.801-11.771c1.373-5.128 6.643-8.173 11.771-6.801c12.934 3.461 24.693 10.425 34.005 20.137c9.338 9.739 15.805 21.818 18.702 34.931c1.145 5.184-2.129 10.314-7.313 11.46a9.7 9.7 0 0 1-2.082.228M42.749 100.38c2.553-9.539 7.695-18.218 14.871-25.098c7.193-6.897 16.105-11.671 25.772-13.807c5.184-1.145 8.458-6.276 7.313-11.46s-6.276-8.458-11.46-7.313c-13.112 2.897-25.191 9.364-34.931 18.702c-9.713 9.313-16.676 21.071-20.137 34.005a9.613 9.613 0 0 0 9.292 12.1c4.245.001 8.13-2.833 9.28-7.129" />
    <path fill="#FB5046" d="M256 64.394c-117.011 0-211.863 94.852-211.863 211.863S138.989 488.129 256 488.129s211.863-94.861 211.863-211.872S373.011 64.394 256 64.394" />
    <path fill="#F9F9F8" d="M83.765 276.261c0 94.973 77.267 172.239 172.239 172.239s172.23-77.267 172.23-172.239s-77.258-172.239-172.23-172.239S83.765 181.289 83.765 276.261" />
    <path fill="#6B8DA1" d="M256 289.451h123.172c6.11 0 11.071-4.96 11.071-11.079c0-6.11-4.961-11.07-11.071-11.07H256c-6.119 0-11.08 4.961-11.08 11.07c0 6.118 4.961 11.079 11.08 11.079" />
    <path fill="#6B8DA1" d="M256 289.451c6.119 0 11.08-4.96 11.08-11.079V157.844c0-6.119-4.961-11.08-11.08-11.08s-11.08 4.961-11.08 11.08v120.527c0 6.119 4.961 11.08 11.08 11.08" />
  </svg>
);
/** 压缩上下文（IconPark Outline compress —— Ethan 2026-08-08 指定素材，T63 换掉旧 chevrons；
 *  iOS ContextRow 的 COMPACT_SVG 同 glyph。48 视箱线性描边，不走 `I` 包装） */
export const IcoCompact = ({ size = 20, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 48 48" aria-hidden {...rest}>
    <g fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth={4}>
      <path
        strokeLinejoin="round"
        d="M8.92 8.714C8.495 7.39 9.476 6 10.867 6h26.266c1.391 0 2.372 1.39 1.947 2.714C37.9 12.4 36 19.09 36 24s1.9 11.6 3.08 15.286C39.505 40.61 38.524 42 37.133 42H10.867c-1.391 0-2.372-1.39-1.947-2.714C10.1 35.6 12 28.91 12 24S10.1 12.4 8.92 8.714M4 15c1.5 2 2 6 2 9s-.5 7-2 9"
      />
      <path d="M18 15.5h12M18 24h12m-12 8h4" />
      <path strokeLinejoin="round" d="M44 15c-1.5 2-2 6-2 9s.5 6 2 9" />
    </g>
  </svg>
);
/** 暂停 */
export const IcoPause = (p: IcoProps) => (
  <I {...p}>
    <rect x="14" y="4" width="4" height="16" rx="1" />
    <rect x="6" y="4" width="4" height="16" rx="1" />
  </I>
);
/** 停止 / 中断 */
export const IcoStop = (p: IcoProps) => (
  <I {...p}>
    <rect width="14" height="14" x="5" y="5" rx="2" />
  </I>
);
/** 刷新 / 重试 */
export const IcoRefreshCw = (p: IcoProps) => (
  <I {...p}>
    <path d="M21 12a9 9 0 0 1-9 9a9.75 9.75 0 0 1-6.74-2.74L3 16" />
    <path d="M3 21v-5h5" />
    <path d="M3 12a9 9 0 0 1 9-9a9.75 9.75 0 0 1 6.74 2.74L21 8" />
    <path d="M16 8h5V3" />
  </I>
);
/** 警告 */
export const IcoAlertTriangle = (p: IcoProps) => (
  <I {...p}>
    <path d="m21.73 18l-8-14a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </I>
);
/** 完成旗标 */
export const IcoFlag = (p: IcoProps) => (
  <I {...p}>
    <path d="M4 22V4" />
    <path d="M4 4h12l-1.5 4L16 12H4" />
  </I>
);
/** STEP（IonIcons footsteps，fill 风格） */
export const IcoSteps = ({ size = 14, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 512 512" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M130.54 358.31c-12.83 1.88-33.95 5.38-48-10.56S56.34 293.32 51 258.92c-7.88-50.7-.06-93.43 22-120.31c13-15.83 30.06-25 49.34-26.46c16.51-1.27 41.18 5.19 65 43.19c14.92 23.81 26.27 55.44 31.14 86.77c5.88 37.82 11.61 78.18-8.44 92.65c-11.31 8.17-19.43 11-38.62 15.57c-15.78 3.75-28.04 6.09-40.88 7.98m-22.82 32.53l108.89-22.46c9.2-1.9 16.58 3.16 20 18.32c11.22 49.76-4.86 109.3-55.22 109.3c-47.69 0-79.47-54.36-84.66-83.58c-2.37-13.25 1.01-19.53 10.99-21.58m232.87-136.5c-19.19-4.55-27.31-7.4-38.62-15.57c-20.05-14.47-14.32-54.83-8.44-92.65c4.87-31.33 16.22-63 31.14-86.77c23.8-38 48.47-44.46 65-43.19C408.93 17.63 426 26.78 439 42.61c22.08 26.88 29.9 69.61 22 120.31c-5.35 34.4-17.46 72.76-31.59 88.83s-35.13 12.44-48 10.56s-25.05-4.23-40.82-7.97m63.69 40.5l-108.89-22.46c-9.2-1.9-16.58 3.16-20 18.32c-11.21 49.76 4.87 109.3 55.23 109.3c47.69 0 79.47-54.36 84.66-83.58c2.36-13.25-1.02-19.53-11-21.58"
    />
  </svg>
);
/** 验收目标 */
export const IcoCircleCheck = (p: IcoProps) => (
  <I {...p}>
    <circle cx="12" cy="12" r="10" />
    <path d="m9 12 2 2 4-4" />
  </I>
);
/** 展开 / 收起 */
export const IcoChevronUp = (p: IcoProps) => (
  <I {...p}>
    <path d="m18 15-6-6-6 6" />
  </I>
);
/** 提问 */
export const IcoBell = (p: IcoProps) => (
  <I {...p}>
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </I>
);
/**
 * 开会（录音）—— 用户 2026-07-30 指定的这张 Plump 线稿（Streamline，CC-BY 4.0）。
 *
 * **两端同源**：iOS 侧那份在 `ComposerBuilder.meetingIcon`（`mobile/modules/genkiai-chat/ios/Stores/ComposerBuilder.swift`），
 * 四条路径与这里逐字一致；没有检查对拍两处，改一边要手工改另一边。
 *
 * **不走 `<I>`**：它固定 viewBox 24 / strokeWidth 2，而这张原稿是 48 视框、线宽 3，
 * 且每条路径各有自己的 linecap/linejoin —— 塞进 `<I>` 只能靠缩放硬套，线宽比例会走样。
 * 视觉尺寸仍由 `size` 控制，与其它图标同一个用法。
 */
export const IcoMeeting = ({ size = 14, ...rest }: IcoProps) => (
  <svg
    className="ico"
    width={size}
    height={size}
    viewBox="0 0 48 48"
    fill="none"
    stroke="currentColor"
    strokeWidth={3}
    aria-hidden
    {...rest}
  >
    <path d="M45.829 17.336c-.128 1.718-1.396 3.114-3.108 3.32C41.23 20.835 39.245 21 37 21s-4.229-.165-5.721-.344c-1.712-.206-2.98-1.602-3.108-3.32c-.09-1.224-.171-2.64-.171-3.836c0-4.198 3.375-7.45 7.573-7.493a142 142 0 0 1 2.854 0C42.625 6.049 46 9.302 46 13.5c0 1.195-.08 2.612-.171 3.836Z" />
    <path strokeLinecap="round" strokeLinejoin="round" d="M37 2v4m-3 7v1m6-1v1" />
    <path
      strokeLinejoin="round"
      d="M21.705 42.772c7.002-1.192 12.454-6.934 13.206-14.076c.11-1.048-.471-2.04-1.494-2.296a8.3 8.3 0 0 0-2.563-.225c-1.114.073-1.823 1.103-2.021 2.202C27.948 33.28 23.659 37 18.5 37c-5.187 0-9.496-3.762-10.347-8.706c-.183-1.06-.845-2.064-1.92-2.125a8.7 8.7 0 0 0-2.482.234c-1.106.261-1.775 1.319-1.645 2.448c.774 6.72 5.713 12.174 12.17 13.713c.062.452.135.909.221 1.381c.207 1.136 1.107 1.984 2.26 2.031a32 32 0 0 0 2.487 0c1.154-.047 2.053-.895 2.265-2.03q.112-.6.196-1.174Z"
    />
    <path strokeLinecap="round" strokeLinejoin="round" d="M18.5 37C12.701 37 8 32.299 8 26.5v-9C8 11.701 12.701 7 18.5 7c1.81 0 3.513.458 5 1.265" />
  </svg>
);
/** 声纹（麦克风）—— 成员行上的声纹控件用它替掉「Add voice / Re-record」两串文字 */
export const IcoMic = ({ size = 13, ...rest }: IcoProps) => (
  <I size={size} {...rest}>
    <rect x="9" y="2" width="6" height="12" rx="3" />
    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
    <path d="M12 19v3" />
  </I>
);
/** 附件 */
export const IcoClip = (p: IcoProps) => (
  <I {...p}>
    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </I>
);
/** 上传弹层三颗（Ethan 2026-09-12 指定，Meteor Icons · zkreations）：重试 / 取消 / 已上传。
 *  iOS `chat/uploadIcons.ts` 用**同一条路径数据**，两端观感一致（守卫 smoke:upload-queue 对拍）。 */
export const IcoUploadRetry = (p: IcoProps) => (
  <I {...p}>
    <path d="M20 18a10 10 0 1 1 1.17-10M22 4v4h-4" />
  </I>
);
export const IcoUploadCancel = (p: IcoProps) => (
  <I {...p}>
    <path d="M18 6L6 18M6 6l12 12" />
  </I>
);
export const IcoUploadDone = (p: IcoProps) => (
  <I {...p}>
    <path d="m5 12l5 5L20 7" />
  </I>
);
/** Review（天平） */
export const IcoScale = (p: IcoProps) => (
  <I {...p}>
    <path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
    <path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
    <path d="M7 21h10" />
    <path d="M12 3v18" />
    <path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" />
  </I>
);
/** BugFinder */
export const IcoBug = (p: IcoProps) => (
  <I {...p}>
    <path d="m8 2 1.88 1.88" />
    <path d="M14.12 3.88 16 2" />
    <path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1" />
    <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6" />
    <path d="M12 20v-9" />
    <path d="M6.53 9C4.6 8.8 3 7.1 3 5" />
    <path d="M6 13H2" />
    <path d="M3 21c0-2.1 1.7-3.8 3.8-4" />
    <path d="M20.97 5c0 2.1-1.6 3.8-3.5 4" />
    <path d="M22 13h-4" />
    <path d="M17.2 17c2.1.2 3.8 1.9 3.8 4" />
  </I>
);
/** 继续 */
export const IcoPlay = (p: IcoProps) => (
  <I {...p}>
    <polygon points="6 3 20 12 6 21 6 3" />
  </I>
);
/** Commit */
export const IcoCommit = (p: IcoProps) => (
  <I {...p}>
    <circle cx="12" cy="12" r="3" />
    <line x1="3" x2="9" y1="12" y2="12" />
    <line x1="15" x2="21" y1="12" y2="12" />
  </I>
);
/** 加载过渡（SVG Spinners 图形 1:1）。旋转用 CSS 而非原 SMIL：Chrome 对
 *  React 动态插入的 <animateTransform> 不启动播放（实测 CTM 恒定），
 *  CSS 按原参数复刻（0.75s/圈 · linear · 绕中心 · 无限）。 */
/** 图片附件 chip（lucide image） */
export const IcoImage = (p: IcoProps) => (
  <I {...p}>
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
  </I>
);
/** 灯箱下载按钮（lucide download） */
export const IcoDownload = (p: IcoProps) => (
  <I {...p}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" x2="12" y1="15" y2="3" />
  </I>
);
export const IcoSpinner = ({ size = 16, ...rest }: IcoProps) => (
  <svg className="ico ico-spin" width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M10.72,19.9a8,8,0,0,1-6.5-9.79A7.77,7.77,0,0,1,10.4,4.16a8,8,0,0,1,9.49,6.52A1.54,1.54,0,0,0,21.38,12h.13a1.37,1.37,0,0,0,1.38-1.54,11,11,0,1,0-12.7,12.39A1.54,1.54,0,0,0,12,21.34h0A1.47,1.47,0,0,0,10.72,19.9Z"
    />
  </svg>
);
/** 项目设置（IonIcons settings 齿轮，fill 风格） */
export const IcoGear = ({ size = 14, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 512 512" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M413.967 276.8c1.06-6.235 1.06-13.518 1.06-20.8s-1.06-13.518-1.06-20.8l44.667-34.318c4.26-3.118 5.319-8.317 2.13-13.518L418.215 115.6c-2.129-4.164-8.507-6.235-12.767-4.164l-53.186 20.801c-10.638-8.318-23.394-15.601-36.16-20.801l-7.448-55.117c-1.06-4.154-5.319-8.318-10.638-8.318h-85.098c-5.318 0-9.577 4.164-10.637 8.318l-8.508 55.117c-12.767 5.2-24.464 12.482-36.171 20.801l-53.186-20.801c-5.319-2.071-10.638 0-12.767 4.164L49.1 187.365c-2.119 4.153-1.061 10.399 2.129 13.518L96.97 235.2c0 7.282-1.06 13.518-1.06 20.8s1.06 13.518 1.06 20.8l-44.668 34.318c-4.26 3.118-5.318 8.317-2.13 13.518L92.721 396.4c2.13 4.164 8.508 6.235 12.767 4.164l53.187-20.801c10.637 8.318 23.394 15.601 36.16 20.801l8.508 55.117c1.069 5.2 5.318 8.318 10.637 8.318h85.098c5.319 0 9.578-4.164 10.638-8.318l8.518-55.117c12.757-5.2 24.464-12.482 36.16-20.801l53.187 20.801c5.318 2.071 10.637 0 12.767-4.164l42.549-71.765c2.129-4.153 1.06-10.399-2.13-13.518l-46.8-34.317zm-158.499 52c-41.489 0-74.46-32.235-74.46-72.8s32.971-72.8 74.46-72.8 74.461 32.235 74.461 72.8-32.972 72.8-74.461 72.8z"
    />
  </svg>
);
/** 置顶（Lets Icons push-pin 实心） */
export const IcoPin = ({ size = 13, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <g fill="none" stroke="currentColor" strokeWidth={2}>
      <path
        fill="currentColor"
        d="M14.636 3.91c.653-.436.98-.654 1.335-.618c.356.035.633.312 1.188.867l2.682 2.682c.555.555.832.832.867 1.188s-.182.682-.617 1.335l-1.65 2.473c-.561.843-.842 1.264-1.066 1.714a8 8 0 0 0-.427 1.031c-.16.477-.26.974-.458 1.967l-.19.955l-.002.006a1 1 0 0 1-1.547.625l-.005-.004l-.027-.018a35 35 0 0 1-8.85-8.858l-.004-.006a1 1 0 0 1 .625-1.547l.006-.001l.955-.191c.993-.199 1.49-.298 1.967-.458a8 8 0 0 0 1.03-.427c.45-.224.872-.505 1.715-1.067z"
      />
      <path strokeLinecap="round" d="m5 19l4.5-4.5" />
    </g>
  </svg>
);
/** 取消置顶（同形空心） */
export const IcoUnpin = ({ size = 13, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <g fill="none" stroke="currentColor" strokeWidth={1.4}>
      <path d="M14.636 3.91c.653-.436.98-.654 1.335-.618c.356.035.633.312 1.188.867l2.682 2.682c.555.555.832.832.867 1.188s-.182.682-.617 1.335l-1.65 2.473c-.561.843-.842 1.264-1.066 1.714a8 8 0 0 0-.427 1.031c-.16.477-.26.974-.458 1.967l-.19.955l-.002.006a1 1 0 0 1-1.547.625l-.005-.004l-.027-.018a35 35 0 0 1-8.85-8.858l-.004-.006a1 1 0 0 1 .625-1.547l.006-.001l.955-.191c.993-.199 1.49-.298 1.967-.458a8 8 0 0 0 1.03-.427c.45-.224.872-.505 1.715-1.067z" />
      <path strokeLinecap="round" d="m5 19l4.5-4.5" />
    </g>
  </svg>
);
/** git 分支（改动 tab） */
export const IcoGit = (p: IcoProps) => (
  <I {...p}>
    <line x1="6" x2="6" y1="3" y2="15" />
    <circle cx="18" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <path d="M18 9a9 9 0 0 1-9 9" />
  </I>
);
/** 账号切换（Material Symbols unfold_more，fill 风格） */
export const IcoUnfold = ({ size = 16, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <path fill="currentColor" d="m12 21l-4.5-4.5l1.45-1.45L12 18.1l3.05-3.05l1.45 1.45zM8.95 9.05L7.5 7.6L12 3.1l4.5 4.5l-1.45 1.45L12 6z" />
  </svg>
);

/** Light theme */
export const IcoSun = (p: IcoProps) => (
  <I {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2" />
    <path d="M12 20v2" />
    <path d="m4.93 4.93 1.41 1.41" />
    <path d="m17.66 17.66 1.41 1.41" />
    <path d="M2 12h2" />
    <path d="M20 12h2" />
    <path d="m6.34 17.66-1.41 1.41" />
    <path d="m19.07 4.93-1.41 1.41" />
  </I>
);

/** Dark theme */
export const IcoMoon = (p: IcoProps) => (
  <I {...p}>
    <path d="M20.99 13.38A8.5 8.5 0 1 1 10.62 3.01a7 7 0 1 0 10.37 10.37Z" />
  </I>
);

/** 设备预览：手机 */
export const IcoSmartphone = (p: IcoProps) => (
  <I {...p}>
    <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
    <path d="M12 18h.01" />
  </I>
);

/** Plugins 入口（左栏 Assistant 页签，New assistant 键的左边）：Hugeicons 三形一叉，线粗 1.5/24；iOS 是同一张路径。 */
export const IcoPlugins = ({ size = 18, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" aria-hidden {...rest}>
    <path d="M14.617 4.767c1.01-1.601 1.516-2.401 2.178-2.643a2.06 2.06 0 0 1 1.41 0c.662.242 1.168 1.042 2.178 2.643c1.137 1.801 1.706 2.702 1.606 3.445c-.069.51-.326.976-.72 1.306C20.695 10 19.63 10 17.5 10s-3.195 0-3.77-.482a2.06 2.06 0 0 1-.719-1.306c-.1-.743.469-1.644 1.606-3.445ZM2 6c0-1.667 0-2.5.424-3.084q.207-.285.492-.492C3.5 2 4.333 2 6 2s2.5 0 3.084.424q.285.207.492.492C10 3.5 10 4.333 10 6s0 2.5-.424 3.084a2.2 2.2 0 0 1-.492.492C8.5 10 7.667 10 6 10s-2.5 0-3.084-.424a2.2 2.2 0 0 1-.492-.492C2 8.5 2 7.667 2 6Z" />
    <circle cx="17.5" cy="18" r="4" />
    <path strokeLinecap="round" d="m9.5 14.5l-7 7m0-7l7 7" />
  </svg>
);

/** Mail 插件：Hugeicons 信封，线粗 1.5/24；iOS 是同一张路径。 */
export const IcoMail = ({ size = 20, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" aria-hidden {...rest}>
    <path d="m2 6l6.913 3.917c2.549 1.444 3.625 1.444 6.174 0L22 6" />
    <path d="M2.016 13.476c.065 3.065.098 4.598 1.229 5.733c1.131 1.136 2.705 1.175 5.854 1.254c1.94.05 3.862.05 5.802 0c3.149-.079 4.723-.118 5.854-1.254c1.131-1.135 1.164-2.668 1.23-5.733c.02-.986.02-1.966 0-2.952c-.066-3.065-.099-4.598-1.23-5.733c-1.131-1.136-2.705-1.175-5.854-1.254a115 115 0 0 0-5.802 0c-3.149.079-4.723.118-5.854 1.254c-1.131 1.135-1.164 2.668-1.23 5.733a69 69 0 0 0 0 2.952Z" />
  </svg>
);

/** 插件页页头的 Copy address：两张叠着的纸（lucide copy）。 */
export const IcoCopy = (p: IcoProps) => (
  <I {...p}>
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </I>
);

/** 设备预览：Home（iOS 底部横条） */
export const IcoHomeBar = (p: IcoProps) => (
  <I {...p}>
    <rect width="18" height="18" x="3" y="3" rx="4" />
    <path d="M8 17h8" />
  </I>
);

/** 设备预览：旋转 */
export const IcoRotateCw = (p: IcoProps) => (
  <I {...p}>
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </I>
);

/** 设备预览：停止（电源） */
export const IcoPower = (p: IcoProps) => (
  <I {...p}>
    <path d="M12 2v10" />
    <path d="M18.4 6.6a9 9 0 1 1-12.77.04" />
  </I>
);

/** Preview 动作区（Tabler settings-cog：六角螺母 + 圆孔） */
export const IcoSettingsCog = (p: IcoProps) => (
  <I {...p}>
    <path d="M19.875 6.27A2.23 2.23 0 0 1 21 8.218v7.284c0 .809-.443 1.555-1.158 1.948l-6.75 4.27a2.27 2.27 0 0 1-2.184 0l-6.75-4.27A2.23 2.23 0 0 1 3 15.502V8.217c0-.809.443-1.554 1.158-1.947l6.75-3.98a2.33 2.33 0 0 1 2.25 0l6.75 3.98z" />
    <path d="M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0" />
  </I>
);

/** 通知开启（System UIcons，描边铃铛）——项目栏静音开关的「响」态。 */
export const IcoBellOn = ({ size = 13, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 21 21" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...rest}>
    <path d="M15.585 15.5H5.415A1.65 1.65 0 0 1 4 13a10.5 10.5 0 0 0 1.5-5.415V6.5a4 4 0 0 1 4-4h2a4 4 0 0 1 4 4v1.085c0 1.907.518 3.78 1.5 5.415a1.65 1.65 0 0 1-1.415 2.5M13 17q-1 1.5-2.5 1.5C9 18.5 8.667 18 8 17" />
  </svg>
);

/** 通知关闭（OpenSearch UI，铃铛加斜杠）——静音态；也用于行右侧的常驻静音标记。 */
export const IcoBellOff = ({ size = 13, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" {...rest}>
    <path d="m9.5 14l-.005.15a2 2 0 0 1-3.972.153l-.018-.154L5.5 14zm5.38-12.825a.5.5 0 0 1 .008.64l-.063.065l-14 12a.5.5 0 0 1-.713-.695l.063-.065l14-12a.5.5 0 0 1 .705.055M13.036 5.51l.055.353l.048.368c.066.554.103.98.145 1.724l.08 1.491c.146 2.371.402 3.053 1.136 3.053a.5.5 0 1 1 0 1c-.603 0-1.031-.146-1.34-.499H4.185l1.182-1h7.317c-.172-.644-.264-1.528-.33-2.708l-.09-1.638c-.033-.514-.066-.87-.118-1.304l-.011-.077zM7.5 0a2 2 0 0 1 1.98 1.717q.714.17 1.292.472l-.838.71a5.7 5.7 0 0 0-1.591-.36a1 1 0 1 0-1.684 0C4.455 2.75 3.26 3.78 2.95 5.671l-.05.334l-.046.347c-.08.676-.115 1.161-.176 2.347l-.014.265l-.005.09l-1.058.897q.027-.35.05-.763l.077-1.427c.038-.626.073-1.025.134-1.528q.044-.374.102-.724c.334-2.04 1.546-3.313 3.555-3.792l.004-.019A2 2 0 0 1 7.5 0" />
  </svg>
);

/** 未读 AI 回复（Google Material Icons，实心对勾带底线）——项目行「回复完了、你还没看」的标记。
 *  fill 型，与本文件多数 stroke 图标不同源，故与 IcoBellOff 一样不套 I 包装器。 */
export const IcoUnreadCheck = ({ size = 13, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden {...rest}>
    <path d="M5 18h14v2H5zm4.6-2.7L5 10.7l2-1.9l2.6 2.6L17 4l2 2z" />
  </svg>
);

/** 加载环（SVG Spinners by Utkarsh Verma，用户指定）——自带 animateTransform，
 *  不依赖 `.ico-spin` 的 CSS keyframes，故连接遮罩这类首屏场景也能立刻转起来。 */
export const IcoLoadingRing = ({ size = 32, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden {...rest}>
    <path
      fill="currentColor"
      d="M12,1A11,11,0,1,0,23,12,11,11,0,0,0,12,1Zm0,19a8,8,0,1,1,8-8A8,8,0,0,1,12,20Z"
      opacity=".25"
    />
    <path fill="currentColor" d="M10.14,1.16a11,11,0,0,0-9,8.92A1.59,1.59,0,0,0,2.46,12,1.52,1.52,0,0,0,4.11,10.7a8,8,0,0,1,6.66-6.61A1.42,1.42,0,0,0,12,2.69h0A1.57,1.57,0,0,0,10.14,1.16Z">
      <animateTransform attributeName="transform" dur="0.75s" repeatCount="indefinite" type="rotate" values="0 12 12;360 12 12" />
    </path>
  </svg>
);

// ── 化繁为简 六调（2026-08-25 用户指令）：专家右栏六页签图标化 ─────────────────
// STATUS / ISSUE 取自 iOS 底部 tab 的素材（ISSUE 即 iOS Board tab 的 `ShellTabsBuilder.Icons.board`）；
// STEP / LIBRARY / DIFF / TASK 为用户钦定的 Material Symbols path。Easy 的两页签保留文字。
export const IcoTabStatus = ({ size = 17, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" {...rest}>
    <path d="M3 19q-.825 0-1.412-.587T1 17V7q0-.825.588-1.412T3 5h10q.825 0 1.413.588T15 7v10q0 .825-.587 1.413T13 19zm15-8q-.425 0-.712-.288T17 10V6q0-.425.288-.712T18 5h4q.425 0 .713.288T23 6v4q0 .425-.288.713T22 11zm1-2h2V7h-2zM3 17h10V7H3zm15 2q-.425 0-.712-.288T17 18v-4q0-.425.288-.712T18 13h4q.425 0 .713.288T23 14v4q0 .425-.288.713T22 19zm1-2h2v-2h-2zM3 17V7zm16-8V7zm0 8v-2zm-8.5-1q.625 0 1.063-.437T12 14.5t-.437-1.062T10.5 13t-1.062.438T9 14.5t.438 1.063T10.5 16m-4.35-.75l5.1-5.1q.275-.275.275-.7t-.275-.7t-.7-.275t-.7.275l-5.1 5.1q-.275.275-.275.7t.275.7t.7.275t.7-.275M5.5 11q.625 0 1.063-.437T7 9.5t-.437-1.062T5.5 8t-1.062.438T4 9.5t.438 1.063T5.5 11" />
  </svg>
);
export const IcoTabSteps = ({ size = 17, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" {...rest}>
    <path d="M5 11q-.825 0-1.412-.587T3 9V5q0-.825.588-1.412T5 3h14q.825 0 1.413.588T21 5v4q0 .825-.587 1.413T19 11zm0 10q-.825 0-1.412-.587T3 19v-4q0-.825.588-1.412T5 13h14q.825 0 1.413.588T21 15v4q0 .825-.587 1.413T19 21zm0-2h14v-4H5z" />
  </svg>
);
/** SCHED 页签（Meng 2026-09-02 换代）：顶栏任务按钮退役后由本图标接手 —— Siemens ix
 *  方框任务面板（与 iOS 头部任务按钮 TASK_XML 同源字形）。 */
export const IcoTabSched = ({ size = 17, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 512 512" fill="currentColor" {...rest}>
    <path
      fillRule="evenodd"
      d="M448 64v384H64V64zm-42.667 128H106.667v213.333h298.666zM192 320v42.667h-42.667V320zm85.333 0v42.667h-42.666V320zm85.334 0v42.667H320V320zM192 234.667v42.666h-42.667v-42.666zm85.333 0v42.666h-42.666v-42.666zm85.334 0v42.666H320v-42.666zm42.666-128H106.667v42.666h298.666z"
    />
  </svg>
);
// 2026-10-16 Ethan · Board 页签（原 Issue）：Hugeicons 四宫格，iOS 底栏 BOARD_ICON 同一枚。描边字形，线粗 1.5/24。
// 2026-10-16 Ethan · Board 图比 Library / Setting 大一圈：viewBox 外扩到 26，图形占框 71%，与另两枚同比
export const IcoTabBoard = ({ size = 17, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="-1 -1 26 26" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="square" strokeLinejoin="round" {...rest}>
    <path d="M13.69 19.457c-.19-.46-.19-1.042-.19-2.207s0-1.747.19-2.207a2.5 2.5 0 0 1 1.353-1.353c.46-.19 1.042-.19 2.207-.19s1.747 0 2.207.19a2.5 2.5 0 0 1 1.353 1.353c.19.46.19 1.042.19 2.207s0 1.747-.19 2.207a2.5 2.5 0 0 1-1.353 1.353c-.46.19-1.042.19-2.207.19s-1.747 0-2.207-.19a2.5 2.5 0 0 1-1.353-1.353Zm0-10.5c-.19-.46-.19-1.042-.19-2.207s0-1.747.19-2.207a2.5 2.5 0 0 1 1.353-1.353C15.503 3 16.085 3 17.25 3s1.747 0 2.207.19a2.5 2.5 0 0 1 1.353 1.353c.19.46.19 1.042.19 2.207s0 1.747-.19 2.207a2.5 2.5 0 0 1-1.353 1.353c-.46.19-1.042.19-2.207.19s-1.747 0-2.207-.19a2.5 2.5 0 0 1-1.353-1.353Zm-10.5 10.5C3 18.997 3 18.415 3 17.25s0-1.747.19-2.207a2.5 2.5 0 0 1 1.353-1.353c.46-.19 1.042-.19 2.207-.19s1.747 0 2.207.19a2.5 2.5 0 0 1 1.353 1.353c.19.46.19 1.042.19 2.207s0 1.747-.19 2.207a2.5 2.5 0 0 1-1.353 1.353c-.46.19-1.042.19-2.207.19s-1.747 0-2.207-.19a2.5 2.5 0 0 1-1.353-1.353Zm0-10.5C3 8.497 3 7.915 3 6.75s0-1.747.19-2.207A2.5 2.5 0 0 1 4.543 3.19C5.003 3 5.585 3 6.75 3s1.747 0 2.207.19a2.5 2.5 0 0 1 1.353 1.353c.19.46.19 1.042.19 2.207s0 1.747-.19 2.207a2.5 2.5 0 0 1-1.353 1.353c-.46.19-1.042.19-2.207.19s-1.747 0-2.207-.19A2.5 2.5 0 0 1 3.19 8.957Z" />
  </svg>
);
/** 2026-10-16 Ethan · 聊天卡标题行的 Notepad 键（Board 的 Notepad 列表浮层入口）：Hugeicons 风格描边便签，线粗 1.5/24。 */
export const IcoNotepad = ({ size = 22, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden {...rest}>
    <path d="M4 6.5c0-1.886 0-2.828.586-3.414S6.114 2.5 8 2.5h8c1.886 0 2.828 0 3.414.586S20 4.614 20 6.5v11c0 1.886 0 2.828-.586 3.414S17.886 21.5 16 21.5H8c-1.886 0-2.828 0-3.414-.586S4 19.386 4 17.5Z" />
    <path d="M8.5 8h7m-7 4h7m-7 4h4" />
  </svg>
);
/** 2026-10-16 Ethan · 聊天卡标题行的「收起右栏」键（Hugeicons 四角收拢，Ethan 给的原样路径）；收起态由 CSS 把图标转 180°。 */
/** 2026-10-17 Ethan · Hugeicons sidebar-left / sidebar-right（圆角方框 + 一条竖线，1.5 描边）：
 *  左款在聊天卡标题行左端开左栏抽屉（≤1180px），右款在标题行右端收起 / 展开右栏。 */
export const IcoSidebarLeft = ({ size = 22, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden {...rest}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M20.109 20.109C18.717 21.5 16.479 21.5 12 21.5c-4.478 0-6.718 0-8.109-1.391S2.5 16.479 2.5 12c0-4.478 0-6.718 1.391-8.109S7.521 2.5 12 2.5c4.478 0 6.718 0 8.109 1.391S21.5 7.521 21.5 12c0 4.478 0 6.718-1.391 8.109" />
    <path d="M9 21.5v-19" />
  </svg>
);
export const IcoSidebarRight = ({ size = 22, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden {...rest}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M3.891 3.891C5.282 2.5 7.521 2.5 12 2.5c4.478 0 6.718 0 8.109 1.391S21.5 7.521 21.5 12c0 4.478 0 6.718-1.391 8.109S16.479 21.5 12 21.5c-4.478 0-6.718 0-8.109-1.391S2.5 16.479 2.5 12c0-4.478 0-6.718 1.391-8.109" />
    <path d="M15 2.5v19" />
  </svg>
);
/** 2026-10-21 Ethan · Hugeicons 上下箭头（上箭头描边、下箭头实心；Ethan 给的原样路径，1.5 描边）：任务面顶行那条通栏收拢键的图标（ChatWorkspaceHeader TaskOverlay）。 */
export const IcoArrowUpDown = ({ size = 22, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden {...rest}>
    <path d="M10.348 10h3.304c2.03 0 3.045 0 3.298-.609c.253-.608-.465-1.325-1.9-2.757l-1.653-1.648h0C12.74 4.329 12.41 4 12 4s-.739.329-1.397.986L8.95 6.634h0C7.515 8.066 6.797 8.783 7.05 9.39s1.268.61 3.298.61" />
    <path fill="currentColor" d="M10.348 14h3.304c2.03 0 3.045 0 3.298.609c.253.608-.465 1.325-1.9 2.757l-1.653 1.648C12.74 19.671 12.41 20 12 20s-.739-.329-1.397-.986L8.95 17.366c-1.436-1.432-2.154-2.149-1.901-2.757S8.318 14 10.348 14" />
  </svg>
);
/** 2026-10-25 Ethan · TDesign stop-circle（外圈 + 实心方块；iOS TaskSheet 的 STOP_ALL_SVG 同一张路径，sched-panel-smoke R6 web 守两端一致）：
 *  任务层收拢条右端「停下全部任务」键的字形（ChatWorkspaceHeader StopAllTasksButton）。fill 走 currentColor，颜色由按钮决定。 */
export const IcoStopCircle = ({ size = 18, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden {...rest}>
    <path d="M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18M1 12C1 5.925 5.925 1 12 1s11 4.925 11 11s-4.925 11-11 11S1 18.075 1 12" />
    <path d="M8 8h8v8H8z" />
  </svg>
);
// 2026-09-20（Ethan）：Library / Setting 两枚在同一只 17px 盒子里放大 viewBox 收小字形：最长边 12px，
// 齿轮的 strokeWidth 同比放大到线粗 1.42px。viewBox 的 x 原点不居中：字形右缘留白 1.44px，图标到文字的可见间距两枚一致。
export const IcoTabLibrary = ({ size = 17, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="-3.933 -2.167 28.333 28.333" fill="currentColor" {...rest}>
    <path d="M4 20q-.825 0-1.412-.587T2 18V6q0-.825.588-1.412T4 4h6l2 2h8q.825 0 1.413.588T22 8v10q0 .825-.587 1.413T20 20z" />
  </svg>
);
export const IcoTabSetting = ({ size = 17, ...rest }: IcoProps) => (
  <IcoSettingsCog size={size} viewBox="-7.072 -4.068 32.136 32.136" strokeWidth={2.684} {...rest} />
);
export const IcoTabDiff = ({ size = 17, ...rest }: IcoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" {...rest}>
    <path d="M12.5 11h2V9h2V7h-2V5h-2v2h-2v2h2zm-2 4h6v-2h-6zM6 19V1h9l6 6v12zm-4 4V7h2v14h11v2z" />
  </svg>
);
export const IcoMaximize = (p: IcoProps) => (
  <I {...p}>
    <path d="M8 3H5a2 2 0 0 0-2 2v3" />
    <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
    <path d="M3 16v3a2 2 0 0 0 2 2h3" />
    <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
  </I>
);
export const IcoGlobe = (p: IcoProps) => (
  <I {...p}>
    <circle cx="12" cy="12" r="10" />
    <path d="M12 2a14.5 14.5 0 0 0 0 20a14.5 14.5 0 0 0 0-20" />
    <path d="M2 12h20" />
  </I>
);
// Live View 卡内工具条（2026-08-29 三改）—— lucide 同源 path
export const IcoZoomIn = (p: IcoProps) => (
  <I {...p}>
    <circle cx="11" cy="11" r="8" />
    <line x1="21" x2="16.65" y1="21" y2="16.65" />
    <line x1="11" x2="11" y1="8" y2="14" />
    <line x1="8" x2="14" y1="11" y2="11" />
  </I>
);
export const IcoZoomOut = (p: IcoProps) => (
  <I {...p}>
    <circle cx="11" cy="11" r="8" />
    <line x1="21" x2="16.65" y1="21" y2="16.65" />
    <line x1="8" x2="14" y1="11" y2="11" />
  </I>
);
export const IcoMonitor = (p: IcoProps) => (
  <I {...p}>
    <rect width="20" height="14" x="2" y="3" rx="2" />
    <line x1="8" x2="16" y1="21" y2="21" />
    <line x1="12" x2="12" y1="17" y2="21" />
  </I>
);
/** T350 · 任务 Logs 行右上角的回复键（回车形的折线箭头） */
export const IcoReply = (p: IcoProps) => (
  <I {...p}>
    <path d="m9 10-5 5 5 5" />
    <path d="M20 4v7a4 4 0 0 1-4 4H4" />
  </I>
);
export const IcoArrowLeft = (p: IcoProps) => (
  <I {...p}>
    <path d="m12 19-7-7 7-7" />
    <path d="M19 12H5" />
  </I>
);
export const IcoArrowRight = (p: IcoProps) => (
  <I {...p}>
    <path d="M5 12h14" />
    <path d="m12 5 7 7-7 7" />
  </I>
);
/** Live View：小手（拖动画面 / 捏合缩放，iOS hand.raised 同位） */
export const IcoHand = (p: IcoProps) => (
  <I {...p}>
    <path d="M18 11V6a2 2 0 0 0-4 0" />
    <path d="M14 10V4a2 2 0 0 0-4 0v2" />
    <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
    <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
  </I>
);
/** 手机画面：键盘（往手机里打字，lucide keyboard） */
export const IcoKeyboard = (p: IcoProps) => (
  <I {...p}>
    <rect width="20" height="16" x="2" y="4" rx="2" />
    <path d="M6 8h.01" />
    <path d="M10 8h.01" />
    <path d="M14 8h.01" />
    <path d="M18 8h.01" />
    <path d="M8 12h.01" />
    <path d="M12 12h.01" />
    <path d="M16 12h.01" />
    <path d="M7 16h10" />
  </I>
);

/* T244 · 席位语音通话 */
export function IcoPhone(p: IcoProps) {
  return (
    <I {...p}>
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
    </I>
  );
}
export function IcoPhoneOff(p: IcoProps) {
  return (
    <I {...p}>
      <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
      <line x1="23" y1="1" x2="1" y2="23" />
    </I>
  );
}
export function IcoMicOff(p: IcoProps) {
  return (
    <I {...p}>
      <line x1="1" y1="1" x2="23" y2="23" />
      <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
      <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23" />
      <line x1="12" y1="19" x2="12" y2="23" />
      <line x1="8" y1="23" x2="16" y2="23" />
    </I>
  );
}

/** 席位房动作三枚（2026-09-24 Ethan · 与 iOS `RoomActionIcon` 同一套 Hugeicons 路径、同一顺序 clean → pin → mute）：
 *  从 Assistant 行搬到设置弹窗右上角。stroke 1.5 与 iOS 同款，不套 I 包装器（那是 2px）。 */
const RoomIco = ({ size = 16, children, ...rest }: IcoProps & { children: ReactNode }) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden {...rest}>
    {children}
  </svg>
);
export const IcoRoomClean = (p: IcoProps) => (
  <RoomIco {...p}>
    <path d="M6.3 2.751c-1.04.194-1.804.536-2.409 1.14c-.604.605-.946 1.37-1.14 2.409M17.7 2.751c1.04.194 1.804.536 2.409 1.14c.604.605.946 1.37 1.14 2.409M13.9 2.505q-.875-.006-1.9-.005q-1.025-.001-1.9.005M21.495 10.1q.006.875.005 1.9q.001 1.025-.005 1.9m-18.99-3.8q-.006.875-.005 1.9q-.001 1.025.005 1.9m.246 3.8c.194 1.04.536 1.804 1.14 2.409c.605.604 1.37.946 2.409 1.14M21.249 17.7c-.194 1.04-.536 1.804-1.14 2.409c-.605.604-1.37.946-2.409 1.14m-3.8.246q-.875.006-1.9.005q-1.024.001-1.9-.005" />
  </RoomIco>
);
export const IcoRoomPin = (p: IcoProps) => (
  <RoomIco {...p}>
    <path d="M2.5 12c0-4.478 0-6.718 1.391-8.109S7.521 2.5 12 2.5c4.478 0 6.718 0 8.109 1.391S21.5 7.521 21.5 12c0 4.478 0 6.718-1.391 8.109S16.479 21.5 12 21.5c-4.478 0-6.718 0-8.109-1.391S2.5 16.479 2.5 12Z" />
    <path d="M9.486 12.507c.53-.532 1.82-2.511 2.566-2.502c.738.08 1.917 2 2.438 2.505m-2.518 4.494l.004-6.993m4.017-3.008l-7.992-.005" />
  </RoomIco>
);
export const IcoRoomMute = (p: IcoProps) => (
  <RoomIco {...p}>
    <path d="M15.5 18.5a3.5 3.5 0 1 1-7 0m10.5-7v1.256a3 3 0 0 0 .879 2.121l.603.603a1.77 1.77 0 0 1-1.25 3.02H4.768a1.769 1.769 0 0 1-1.25-3.02l.602-.603A3 3 0 0 0 5 12.756V10a7 7 0 0 1 7-7" />
    <path d="m15.5 3.5l4 4m1.5-2a3.5 3.5 0 1 0-7 0a3.5 3.5 0 0 0 7 0" />
  </RoomIco>
);

/** 朗读播放条（2026-11-26 Ethan · Assistant 回复的 Read aloud）用的五枚 Hugeicons（朗读键本身是 `IcoReadAloud`）：路径与描边属性照 icones.js.org 原样抄（线粗 1.5/24，
 *  圆头 / 圆角只在原图标注了的地方有），iOS 是同一组路径。外框只给 fill none + currentColor + 1.5，其余由各条路径自己带。 */
const HugeIco = ({ size = 22, children, ...rest }: IcoProps & { children: ReactNode }) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden {...rest}>
    {children}
  </svg>
);
/** 回复下方的朗读键：TDesign 人像加声波（实心，Ethan 2026-11-26 给的 SVG 原样抄） */
export const IcoReadAloud = ({ size = 22, ...rest }: IcoProps) => (
  <svg className="ico" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden {...rest}>
    <path d="M3.5 7a5 5 0 1 1 10 0a5 5 0 0 1-10 0m17.073-1.352l.497.867a7 7 0 0 1-.002 6.975l-.499.867l-1.733-.997l.498-.867a5 5 0 0 0 .002-4.982l-.498-.867zM17.538 7.39l.497.868a3.5 3.5 0 0 1 0 3.487l-.5.867l-1.733-.997l.498-.867a1.5 1.5 0 0 0 0-1.495l-.497-.867zM0 19a5 5 0 0 1 5-5h7a5 5 0 0 1 5 5v2H0z" />
  </svg>
);
/** play：播放条的播放键 */
export const IcoPlayHuge = (p: IcoProps) => (
  <HugeIco {...p}>
    <path strokeLinejoin="round" d="M18.89 12.846c-.353 1.343-2.023 2.292-5.364 4.19c-3.23 1.835-4.845 2.752-6.146 2.384a3.25 3.25 0 0 1-1.424-.841C5 17.614 5 15.743 5 12s0-5.614.956-6.579a3.25 3.25 0 0 1 1.424-.84c1.301-.37 2.916.548 6.146 2.383c3.34 1.898 5.011 2.847 5.365 4.19a3.3 3.3 0 0 1 0 1.692Z" />
  </HugeIco>
);
/** pause：播放条的暂停键 */
export const IcoPauseHuge = (p: IcoProps) => (
  <HugeIco {...p}>
    <path d="M4 7c0-1.414 0-2.121.44-2.56C4.878 4 5.585 4 7 4s2.121 0 2.56.44C10 4.878 10 5.585 10 7v10c0 1.414 0 2.121-.44 2.56C9.122 20 8.415 20 7 20s-2.121 0-2.56-.44C4 19.122 4 18.415 4 17zm10 0c0-1.414 0-2.121.44-2.56C14.878 4 15.585 4 17 4s2.121 0 2.56.44C20 4.878 20 5.585 20 7v10c0 1.414 0 2.121-.44 2.56c-.439.44-1.146.44-2.56.44s-2.121 0-2.56-.44C14 19.122 14 18.415 14 17z" />
  </HugeIco>
);
/** go-backward-10-sec：后退 10 秒 */
export const IcoGoBackward10 = (p: IcoProps) => (
  <HugeIco {...p}>
    <g strokeLinecap="round">
      <path strokeLinejoin="round" d="m12 5l-1.104-1.545c-.41-.576-.617-.864-.487-1.13c.13-.268.46-.283 1.12-.314Q11.763 2 12 2c5.523 0 10 4.477 10 10s-4.477 10-10 10S2 17.523 2 12a9.99 9.99 0 0 1 4-8" />
      <path d="M7.992 11.004C8.52 10.584 9 9.891 9.3 10.02s.204.552.204 1.212v4.776m6.498-3.408c0-1.38.066-1.752-.198-2.196s-.924-.406-1.584-.406s-1.14-.038-1.458.322c-.39.42-.222 1.2-.27 2.28c.108 1.44-.186 2.58.264 3.06c.324.396.9.336 1.584.348c.68-.008 1.092.024 1.428-.36c.372-.336.192-1.668.234-3.048Z" />
    </g>
  </HugeIco>
);
/** go-forward-10-sec：前进 10 秒 */
export const IcoGoForward10 = (p: IcoProps) => (
  <HugeIco {...p}>
    <g strokeLinecap="round">
      <path strokeLinejoin="round" d="m12 5l1.104-1.545c.41-.576.617-.864.487-1.13c-.13-.268-.46-.283-1.12-.314Q12.237 2 12 2C6.477 2 2 6.477 2 12s4.477 10 10 10s10-4.477 10-10a9.99 9.99 0 0 0-4-8" />
      <path d="M7.992 11.004C8.52 10.584 9 9.891 9.3 10.02s.204.552.204 1.212v4.776m6.498-3.408c0-1.38.066-1.752-.198-2.196s-.924-.406-1.584-.406s-1.14-.038-1.458.322c-.39.42-.222 1.2-.27 2.28c.108 1.44-.186 2.58.264 3.06c.324.396.9.336 1.584.348c.68-.008 1.092.024 1.428-.36c.372-.336.192-1.668.234-3.048Z" />
    </g>
  </HugeIco>
);
/** cancel-01：关掉播放条 */
export const IcoCancel01 = (p: IcoProps) => (
  <HugeIco {...p}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M19 19L5 5.001M19 5L5 18.999" />
  </HugeIco>
);
