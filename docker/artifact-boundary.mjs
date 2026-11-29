/**
 * 发布边界的两张表（零依赖）：release 树里带哪些内置 skills、带哪些路径。
 *
 * 读它的有两处，必须是同一份：
 *   · docker/check-context.mjs —— 镜像构建上下文（根 .dockerignore 的白名单）逐项对拍这两张表；
 *   · 托管侧的产物发布脚本 —— 用同一张 pathspec 出 release 包。
 * 依赖方向只许从外往这里指：本文件不 import 任何别的东西。表在这里，构建镜像就不需要这个目录以外的发布工具。
 */

/**
 * release 树携带的内置 skills **白名单**。
 * 默认封闭：仓里新增的 skill 不自动进 release（把不该带的内容静默带出去，比漏带一个更糟），要带就显式加进这张表，
 * 同时在根 .dockerignore 加一行 `!skills/<名>`（check-context.mjs ① 对拍，两边不一致 ⇒ 退 1）。
 * 运行时由 server 启动时的 seedBuiltinSkills（client/server/src/library/seed.ts）镜像进 skills 根。
 */
export const TENANT_SKILLS = [
  "algorithmic-art", "brand-guidelines", "bugfinder", "canvas-design", "claude-api",
  "cloak-browser", "code-simplifier", "doc-coauthoring", "docx", "elevenlabs", "frontend-design",
  "generate-images-in-cli", "genkiai-notify", "html-panel", "hyperframes", "internal-comms", "mail", "matlab-connect", "mcp-builder", "motion", "pdf", "pptx",
  "protego", "remote-assist", "remote-iphone", "remotion", "review", "skill-creator", "slack-gif-creator", "theme-factory",
  "ui-ux-pro-max", "web-artifacts-builder", "webapp-testing", "xlsx",
];

/** 进 release 包的 pathspec（git archive 的 `-- <path>…`；`:(exclude)` 是 git 的 pathspec magic）。 */
export const ARTIFACT_PATHSPEC = [
  "client/package.json",
  "client/pnpm-lock.yaml",
  "client/pnpm-workspace.yaml",
  "client/tsconfig.base.json",
  "client/shared",
  // 接入端包：package.json（workspace 形状）+ bin/（席位侧工具、unit-helper、pty 中继，原样发）。
  // release 包里**不带源码**（src / tsconfig）：本体与 ask-user-server 预构建后另行加进包。镜像则带源码现场构建（check-context.mjs 的 EXTRA_PATHS）。
  "client/agent/package.json",
  "client/agent/bin",
  // bin 里不发的（与接入端打包脚本的 BIN_NOT_SHIPPED 同一张表）：tsc 的类型声明；ask-user-server 源码（发的是 dist 里捆好的那份）
  ":(exclude)client/agent/bin/*.d.mts",
  ":(exclude)client/agent/bin/ask-user-server.mjs",
  "client/server",
  "client/web",
  // workspace 形状：这两个包只留 package.json（pnpm --frozen-lockfile 的 importer 校验）
  "client/mobile/package.json",
  "client/relay/package.json",
  // 主机脚本（备份 / 还原 / 构建 release / cron 模板）+ 开通脚本
  "client/scripts/host",
  "client/scripts/provision/provision-team-host.sh",
  // 内置 skills 白名单（见上）；cloak-browser 里一台个人机的运维目录按 pathspec magic 收回
  ...TENANT_SKILLS.map((n) => `skills/${n}`),
  ":(exclude)skills/cloak-browser/walle-watchdog",
];
