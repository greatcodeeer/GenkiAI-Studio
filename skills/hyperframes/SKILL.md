---
name: hyperframes
description: HeyGen HyperFrames 官方 skills 整包（HTML + GSAP / Lottie / Three.js 等 → 逐帧渲染 MP4）。凡要从 HTML 写视频、动画、动效图形、幻灯、字幕、产品发布视频、PR 解说视频时，先读本文件，再进上游入口 skills/hyperframes/SKILL.md。
---

# HyperFrames（HTML + 动画库 → 帧渲染）

HyperFrames 是 HeyGen 开源的视频框架（Apache-2.0）。一个视频就是一个 HTML 文件：DOM 用 `data-start` / `data-duration` / `data-track-index` 声明时序，动画运行时可按帧定位（默认 GSAP，也支持 Lottie、CSS、Three.js、Anime.js、WAAPI、TypeGPU），渲染器在 headless Chrome 里逐帧 seek，再由 FFmpeg 编码。同一输入永远得到同一视频。

本目录是上游仓库 `github.com/heygen-com/hyperframes` 的 `skills/` 原样整包，版本 0.8.181（commit `f440db9`）。它与 Claude 插件市场的 `hyperframes@hyperframes` 是同一套内容。

## 入口

先读 `skills/hyperframes/SKILL.md`。它是上游的强制入口：读项目状态、问简报、选工作流、再按需加载领域 skill。
上游用 `/name` 指代各 skill。按下表换成本目录里的路径。

| 上游名 | 路径 | 用途 |
| --- | --- | --- |
| `/hyperframes` | `skills/hyperframes/SKILL.md` | 入口路由、简报、分镜、评审、生产流程 |
| `/hyperframes-core` | `skills/hyperframes-core/SKILL.md` | 合成契约：`data-*` 时序、`class="clip"`、轨道、子合成、变量、确定性规则 |
| `/hyperframes-animation` | `skills/hyperframes-animation/SKILL.md` | 动画规则、场景蓝图、转场、七种运行时适配器 |
| `/hyperframes-keyframes` | `skills/hyperframes-keyframes/SKILL.md` | 推拉、变焦、Ken Burns、2D/3D 关键帧、GSAP / CSS / Anime.js 诊断 |
| `/hyperframes-creative` | `skills/hyperframes-creative/SKILL.md` | 设计规范、配色、字体、旁白、节拍规划、分镜格式 |
| `/hyperframes-audio` | `skills/hyperframes-audio/SKILL.md` | 混音：淡入淡出、ducking、人声让位、自动化包络 |
| `/hyperframes-cli` | `skills/hyperframes-cli/SKILL.md` | init、lint、check、snapshot、preview、render、publish、doctor |
| `/hyperframes-registry` | `skills/hyperframes-registry/SKILL.md` | 检索并接入 registry 区块与组件。做任何有名字的效果前先查 |
| `/hyperframes-studio` | `skills/hyperframes-studio/SKILL.md` | 在 Studio 里和人协作改片 |
| `/media-use` | `skills/media-use/SKILL.md` | BGM、音效、图片、图标、logo、配音、调色、LUT 的解析与台账 |
| `/figma` | `skills/figma/SKILL.md` | 从 Figma 导入素材、品牌 token、分镜 |
| `/general-video` | `skills/general-video/SKILL.md` | 其它自定义视频、多场景、品牌片、混剪 |
| `/motion-graphics` | `skills/motion-graphics/SKILL.md` | 10 秒内无旁白的动效：动态字、数字 count-up、图表、logo 片头、字幕条、地图 |
| `/slideshow` | `skills/slideshow/SKILL.md` | 演示文稿、pitch deck、可交互 deck |
| `/product-launch-video` | `skills/product-launch-video/SKILL.md` | 从网址或简报做产品发布 / 推广视频 |
| `/faceless-explainer` | `skills/faceless-explainer/SKILL.md` | 把文章、笔记、主题做成无真人解说视频 |
| `/pr-to-video` | `skills/pr-to-video/SKILL.md` | 把 GitHub PR 做成代码变更解说视频 |
| `/music-to-video` | `skills/music-to-video/SKILL.md` | 以音乐节拍驱动的歌词视频、幻灯、促销片 |
| `/embedded-captions` | `skills/embedded-captions/SKILL.md` | 给已有口播视频加字幕，不改画面 |
| `/talking-head-recut` | `skills/talking-head-recut/SKILL.md` | 给口播、访谈、播客加设计过的叠加卡片 |
| `/remotion-to-hyperframes` | `skills/remotion-to-hyperframes/SKILL.md` | 把 Remotion（React）源迁成 HyperFrames HTML。只在用户明确要迁移时用 |

## 插件模式（本目录自带 plugin.json）

本目录根上的 `plugin.json` 让上游 skill 自动进入它定义的"插件模式"。规则见 `skills/hyperframes/references/plugin-installation.md`。要点：

- 不要运行 `npx hyperframes skills update`、`skills check`、`npx skills add`。本包是钉版本的，缺哪个 skill 就报告，不要去下载别的版本。
- 所有命令示例里的 `npx hyperframes <cmd>` 换成启动器。`<SKILL_ROOT>` 是本目录的绝对路径：

  ```bash
  node "<SKILL_ROOT>/skills/hyperframes/scripts/plugin-cli.mjs" <cmd> <args...>
  ```

  在用户的项目目录里运行，不要在本目录里运行。启动器从 `plugin.json` 取版本，首次调用会通过 npx 下载 `hyperframes@0.8.181`。下载失败就是错误，不要改用 latest。
- 本目录只读。产物、临时文件都放用户项目里。
- 上游已知限制：`media-use` 的 `tts.mjs`、`transcribe.mjs` 和 `pr-to-video` 的 `preflight.mjs` 内部直接调 `npx hyperframes`，不读启动器的 `HYPERFRAMES_PLUGIN_VERSION`。它们以用户的视频项目为 cwd，`init` 装在项目里的本地版本优先，所以通常仍是钉住的版本。没有本地安装时它们会取 latest。更新上游时核对这一条。
- 本仓对上游文件的唯一改动：`skills/media-use/audio/scripts/lib/heygen.mjs` 的 `.env` 加载器加了 `isHostOnlyKey`。项目 `.env` 不能设 `NODE_OPTIONS`、`NODE_PATH`、`npm_config_*`、`PATH`、`HOME`、`LD_PRELOAD`、`PYTHONPATH`、代理、`HYPERFRAMES_PYTHON`、`HYPERFRAMES_PARAKEET` 等决定子进程执行什么的键（不分大小写，npm 与 Windows 都不分），因为 `tts.mjs` 用继承的环境起 `npx`、`python.mjs` 会执行 `HYPERFRAMES_PYTHON`（review#5 @ 3f5d2a80、review#6 @ 483619a2）。`heygen.test.mjs` 带测试，根 `prebuild` 的 `scripts/check-vendored-patches.mjs` 守着这一处：用 `rsync --delete` 更新上游后要重新打上，否则根 build 红。其余上游文件不改。
- 本仓根 `tsconfig.json` 把 `skills/hyperframes` 与 `skills/remotion` 排除在根 `tsc` 之外。上游带的 Remotion 测试语料与 Cesium 示例是 `.ts`，不属于本仓构建。

## 前置条件

- Node.js 22+、FFmpeg、能跑 headless Chrome 的环境。先跑 `doctor` 检查。
- 母舰当前有 Node 24 与 FFmpeg 8。租户 Space 工作机以 `doctor` 的结果为准。

## 席位里的约定

- 在用户的项目目录里建视频项目。不要在 GenkiAI 主仓库里建。主项目席位不装依赖。
- `preview` / Studio 监听本机端口。把它打印的 URL 用 cloak-browser 的 `--lan` 开到发起人的云浏览器，让人边看边提意见。
- 上游在创作开始时跑 `usage --json`、素材接入前跑 `auth status`。这两条对应 HeyGen 云账号。未登录就按上游规则报"未知"并走离线 provider，不要为此去申请或索要 key。
- 上游 CLI 与 `media-use` 脚本默认向 PostHog（us.i.posthog.com）发送粗粒度用量事件（不含文本、文件名、路径）。席位里跑之前设 `HYPERFRAMES_NO_TELEMETRY=1`（`DO_NOT_TRACK=1` 也认）。
- 上游 `motion-graphics` 工作流把合成写到 `compositions/index.html`，而 `check` / `snapshot` / `render` 默认读项目根的 `index.html`。渲染前确认根 `index.html` 用 `data-composition-src` 挂载了那份合成，或者直接把合成写在根 `index.html`。
- 渲染出的 MP4 走 attachments 工作流交付。源 HTML 留在项目里，改字、改数、改时长只改 HTML。
- 用户没说要哪个框架时，视频类需求默认走本 skill。用户项目已经是 React / Remotion 时用 `remotion` skill。

## 更新上游

1. 下载 `https://api.github.com/repos/heygen-com/hyperframes/tarball/main` 并解包到临时目录。仓库用 Git LFS，直接 clone 需要装 git-lfs。
2. `rsync -a --delete --exclude 'python-encoding.test.mjs' <解包目录>/skills/ skills/hyperframes/skills/`。然后给 `skills/embedded-captions/.gitignore` 末尾补回 `!scripts/fixtures/**/transcript.json`。上游自己的忽略规则会藏掉这个 fixture。
3. 用解包目录的 `plugin.json` 覆盖本目录的 `plugin.json`，把 `skill.json` 的 `version` 改成同一版本。
4. 把 `docs/guides/imported-film-html.md` 覆盖到 `skills/motion/references/`。
