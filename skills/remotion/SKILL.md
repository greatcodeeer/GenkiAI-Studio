---
name: remotion
description: Remotion 官方 Agent Skills 整包（React/TSX 组件 → MP4）。凡要用 React 写视频、动效片头、数据动画、字幕、地图动画并渲染成 MP4 或静帧时，先读本文件，再按路径表进上游 skill。
---

# Remotion（React 组件 → 视频）

本目录是 Remotion 官方 Agent Skills 的原样整包。上游是 `@remotion/skills` 4.0.537，仓库 `github.com/remotion-dev/skills`（镜像自 monorepo `packages/skills`）。
上游用 `npx skills add remotion-dev/skills` 分发。这里把它的全集路由包 `remotion-best-practices/` 整个放进来，席位离线也能读。

## 入口

1. 先读 `remotion-best-practices/SKILL.md`。它是上游路由，按任务把你带到子 skill。
2. 子 skill 的正文是 `remotion-best-practices/<name>/REFERENCE.md`。上游的 `/remotion-xxx` 斜杠名按下表换成路径。

| 上游名 | 路径 | 用途 |
| --- | --- | --- |
| `/remotion-best-practices` | `remotion-best-practices/SKILL.md` | 路由。不确定用哪个时从这里进 |
| `/remotion-create` | `remotion-best-practices/remotion-create/REFERENCE.md` | 新建项目或合成 |
| `/remotion-markup` | `remotion-best-practices/remotion-markup/REFERENCE.md` | React 标记：动画、布局、字体、媒体、音频、时序、特效 |
| `/remotion-studio` | `remotion-best-practices/remotion-studio/REFERENCE.md` | 起 Studio 预览 |
| `/remotion-render` | `remotion-best-practices/remotion-render/REFERENCE.md` | 渲染视频或静帧 |
| `/remotion-captions` | `remotion-best-practices/remotion-captions/REFERENCE.md` | 转写、导入、显示字幕 |
| `/remotion-maps` | `remotion-best-practices/remotion-maps/REFERENCE.md` | 地图、路线、Mapbox / MapLibre / CesiumJS |
| `/remotion-multimedia` | `remotion-best-practices/remotion-multimedia/REFERENCE.md` | 浏览器内裁剪、取元数据（Mediabunny） |
| `/remotion-interactivity` | `remotion-best-practices/remotion-interactivity/REFERENCE.md` | 让元素在 Studio 里可编辑并写回代码 |
| `/remotion-saas` | `remotion-best-practices/remotion-saas/REFERENCE.md` | `<Player>`、Lambda / Vercel / Cloudflare 渲染架构 |
| `/remotion-docs` | `remotion-best-practices/remotion-docs/REFERENCE.md` | 检索并读取 Remotion 文档（URL 加 `.md`） |
| `/remotion-upgrade` | `remotion-best-practices/remotion-upgrade/REFERENCE.md` | 升级 Remotion 与相关包 |

## 席位里的工作流

1. 在用户的项目目录里建视频项目。不要在 GenkiAI 主仓库里建。主项目席位不装依赖。
2. 项目能跑后先起预览：`npx remotion studio --no-open`。把它打印的 URL 用 cloak-browser 的 `--lan` 开到发起人的云浏览器，让人边看边提意见。
3. 按 `remotion-markup` 的规则写 React 标记。动画只用 `useCurrentFrame()` + `interpolate()`，不用 CSS transition / animation。
4. 用户明确要 MP4 时才 `npx remotion render`。默认只给预览。
5. 交付文件走 attachments 工作流（genkiai-attach 块）。源码留在项目里，改字、改数、改时长只改代码。

## 前置条件

- Node.js 18+、npm、git。首次渲染时 Remotion 自动下载 Chrome Headless Shell，需要联网。
- 本机不需要单独装 FFmpeg。Remotion 4 自带编码器。

## 许可

Remotion 是双轨许可，不是 MIT。个人、3 人以内的营利组织、非营利组织免费。更大的营利组织需要 company license。
给客户或租户做商用视频前，先核对 `remotion.dev/license`。本目录的文档随上游 monorepo 同一许可。

## 与 HyperFrames 怎么分工

- 用户项目已有 React / TSX 组件要复用，或要把 `<Player>` 嵌进产品：用本 skill。
- 纯 HTML + GSAP、不要构建步骤、要离线钉版本：用 `hyperframes` skill。
- 要把 Remotion 源迁到 HTML：用 `hyperframes` 里的 `remotion-to-hyperframes`。
- 要做 Claude Motion 那种"报告 → 30 秒解说动画"：先读 `motion` skill 选模板。

## 更新上游

1. `git clone --depth 1 https://github.com/remotion-dev/skills` 到临时目录。
2. `rsync -a --delete <clone>/skills/remotion-best-practices/ skills/remotion/remotion-best-practices/`。
3. 把 `skill.json` 的 `version` 改成上游 `package.json` 的版本。
