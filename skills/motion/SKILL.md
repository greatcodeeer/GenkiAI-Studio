---
name: motion
description: Motion 动画模板。用户要把报告、数据、图表、产品走查、发布说明做成短动画或"动起来的 PPT"、要片头、KPI 数字动画、动画图表时用，哪怕没说"视频"。按 Claude Motion 的方式做：写代码而不是生成视频，默认 HyperFrames 渲染 MP4。
---

# Motion 动画模板

## 这是什么

Claude Motion 是 Anthropic 在 claude.ai 上的功能（Team / Enterprise，beta）。用法是在聊天框选 Output → Motion，或在 Artifacts 页选一个 Motion 模板，再描述要什么。
Claude 把文字、图表、形状、图片写成一段代码动画。它不用视频生成模型，不产生实拍画面或人物。因为是代码，改一个字、一个数或一处时长，其余不动。做好后导出 MP4 或分享链接。

席位环境没有 claude.ai 的 artifact 运行时。本 skill 用同一套方法在本地做：选模板，写简报，由 `hyperframes` skill（默认）或 `remotion` skill 渲染出 MP4。

## 何时用

- 用户要"把这份报告做成 30 秒解说""把这张图表动起来""做个产品走查动画""做个片头 / KPI 数字动画"。
- 用户要给全员会、董事会、客户 onboarding、发布公告配一段短动画。
- 不用于实拍、人物生成、3 分钟以上的长片。长片走 `hyperframes` 的 `general-video`。

## 简报

先收齐这几项。缺项最多用 ask_user 问一次，其余按默认。

| 项 | 默认 |
| --- | --- |
| 观众与播放场合 | 内部会议，投屏 |
| 时长 | 30 秒 |
| 画幅 | 16:9，1920×1080。社交竖版用 9:16 |
| 素材 | 用户附的报告、数据、图片。没附就用用户给的文字 |
| 品牌色与字体 | 项目里已有的品牌规范。没有就用中性配色 |
| 旁白 | 无。要旁白时用 `media-use` 的 TTS |

先在聊天里收齐答案，不要先建文件。`BRIEF.md` 在下游工作流跑完 `hyperframes init` 之后作为第一步写进项目目录（`init` 拒绝非空目录），格式按 `skills/hyperframes/skills/hyperframes/references/brief-format.md`。HyperFrames 的工作流只读这一份简报。

## 模板

| 模板 | 适用 | 时长 | 默认落点（HyperFrames） |
| --- | --- | --- | --- |
| 解说（explainer） | 全员会、季度总结、政策说明 | 30–90 秒 | `faceless-explainer`（有旁白）或 `general-video` |
| 动画图表 | 董事会 deck、数据汇报、趋势 | 8–20 秒 | `motion-graphics` 的 `charts` |
| KPI 数字 | 单个关键数字 count-up | 5–10 秒 | `motion-graphics` 的 `stat` |
| 产品走查 | onboarding、功能演示、网站导览 | 30–60 秒 | `product-launch-video`（有网址）或 `general-video`（有截图） |
| 片头 / Logo | 标题卡、logo 片头、品牌锁定 | 3–8 秒 | `motion-graphics` 的 `logo-reveal` / `kinetic-type` |
| 金句 / 引用 | 一句话、一条评价 | 5–10 秒 | `motion-graphics` 的 `kinetic-type` |
| 时间线 / 路线图 | 里程碑、版本计划 | 20–40 秒 | `general-video`，多场景 |
| 幻灯 deck | 发布会、pitch、可翻页讲稿 | 按页数 | `slideshow` |
| 代码变更解说 | 一个 PR 或一次重构 | 30–90 秒 | `pr-to-video` |

## 工作流

1. 对照模板表选一行。拿不准就走 `hyperframes` 入口让它路由。
2. 按上面的简报表在聊天里收齐答案。
3. 读 `hyperframes` skill 的 `SKILL.md`，按它的插件模式规则进上游入口，再进模板对应的工作流。工作流自己跑 `init` 建项目。`init` 之后的第一步是把收齐的答案写成项目里的 `BRIEF.md`。
4. 图表类模板的配色与图形规则：Claude Code CLI 自带 `dataviz` skill（CLI 内置，不在 `skills/` 目录里）时按它来。没有它时读 `skills/hyperframes/skills/hyperframes-creative/references/data-in-motion.md` 和 `motion-graphics` 的 `charts` 模块。
5. 先预览，再渲染。把预览 URL 开到发起人的云浏览器，确认后才渲染 MP4。
6. 交付 MP4 走 attachments 工作流。源 HTML 和 `BRIEF.md` 留在项目里，后续改字、改数只改代码。

## 走 Remotion 的情况

用户项目已经是 React / TSX，或要把动画用 `<Player>` 嵌进产品时，用 `remotion` skill。模板表照用，落点换成 `remotion-create` + `remotion-markup`。

## 接入 Claude Motion 导出的 HTML

成员在 claude.ai 里做好的 Motion 可以导出 HTML。导出文件是 `film-runner` 播放器，用 `appifact-film:` 消息协议驱动场景模块。
HyperFrames 运行时提供 `createFilmBridge`，把它当作一个帧源：按帧请求画面、逐帧截屏、可在时间线上拆成场景并排列。
做法见 `references/imported-film-html.md`（复制自上游 `docs/guides/imported-film-html.md`，Apache-2.0）。

限制：这条路只控制时序与排布。要改文字、颜色、单个动画，仍要改导出的场景模块。它不做音频混合，也不把场景内部暴露为 Studio 图层。

## 不做的事

- 不说本 skill 就是 Anthropic 的 Claude Motion。它是本地等价做法。
- 不生成实拍或人物画面。
- 不在 GenkiAI 主仓库里建视频项目。主项目席位不装依赖。
