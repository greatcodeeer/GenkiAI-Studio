/**
 * 共享域模块入口（2026-09-17 Ethan 拍板直改）：目录 / 可见性判据 / 提示段 / 三席上下文，一处导出。
 * 三席（engine/project-session、chat/assistant、cron/cron-seat）只需 `domainSeatContext` + `domainSeatSettingsJson`（1-8：`--settings` 只渲染内容，会话 spawn 前写进席位临时区）；
 * http / ws-hub / studio 用目录与文件操作；smoke 用纯构造 `buildDomainPromptSection`。
 * 2026-09-17 review 后跨模块钉死的两枚：`listSharedRootDirs`（dir.ts：sharedRoot 下非成员 / 封存 / 杂散目录的全集，
 * 三席 deny 与 staff invisible 同源）与 `domainVisibleTo`（audience.ts：域可见性唯一判据，ws-hub.assembleDomains
 * 与 staff/manager.domainRootsFor 共用）—— 都经下面的 `export *` 出口。
 */
export * from "./dir.js";
export * from "./audience.js";
export * from "./prompt.js";
export * from "./seat.js";
