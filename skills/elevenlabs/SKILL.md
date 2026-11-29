---
name: elevenlabs
description: 给视频、动画或产品配音乐、音效、旁白，克隆声音，转写音频时用。内置的 elevenlabs MCP（官方 elevenlabs-mcp）提供这些工具。工具列表里没有 mcp__elevenlabs__* 时先 genkiai-elevenlabs status。没配 key 就问人拿 key 并 set，下一轮工具即出现。
---

# elevenlabs — 本 Space 的 ElevenLabs 音频能力

## 什么时候用

用户要给视频（hyperframes / motion / remotion 做的短片）配 BGM、音效、旁白，要克隆一个声音，或要把音频转成文字。
先看工具列表有没有 `mcp__elevenlabs__*`：

- 有 → 直接用，见下面「工具」。
- 没有 → 跑 `genkiai-elevenlabs status`：
  - `configured` → key 已在，工具会出现在**下一次会话**里。告诉用户下一条消息再发一次请求（本轮不会长出新工具）。
  - `not configured` → 按下面的流程配 key。

背景：ElevenLabs 的托管 MCP 只认 OAuth 登录，无头席位用不了。Studio 内置的是官方本地版 `elevenlabs-mcp`（PyPI，API key 版），
由席位用 `uvx` 起。key 是 **Space 级**的：一个 Space 一把，Space 里所有项目共用。谁的 Space 谁出 key。

## 配 key（每步做完再进下一步）

### 1. 问用户拿 key

用 `mcp__genkiai-ask-user__ask_user` 问。问题要把拿 key 的路径写全，用户大概率没弄过：

- 登录 https://elevenlabs.io → 左下角 Developers → API Keys → Create Key。名字随意，`Restrict Key` 关掉（或至少放行
  Text to Speech、Sound Effects、Music Generation、Voices、Models、User）。创建后 key 只显示一次，形如 `sk_…`。
- 没有账号就先注册（免费档即可）。
- 让用户把 key 贴在卡片的输入框里。

在多人房间里提醒一句：卡片的回答房间里的人都看得见，介意就让用户去 Library → MCP 看说明、换一把专用 key。

### 2. 写入并核验

把卡片答案原样喂给 CLI 的 stdin，**不要**写在命令行参数里：

```bash
printf %s "<卡片答案>" | genkiai-elevenlabs set
```

`set` 会先用 ElevenLabs 的订阅接口核一次真伪（打印档位与本期用量），再写入，然后把 `elevenlabs-mcp` 包暖进本席位用户的
uv 缓存（首次下载 CPython 3.12 和依赖，可能一两分钟）。`set` 需要在你自己的活轮里跑，环境里已有所需 nonce。

- 报 `ElevenLabs rejected this key` → key 抄错或已吊销，让用户重新建一把。
- 这台机器没有 uv 时 `set` 会先把钉死版本的 uv 装进本席位用户的 `~/.local/bin`（不要 root），再暖缓存。报 `uv could not be installed`
  → 如实告诉用户这台机器起不了这个 server，不要假装能跑。
- 在 Assistant 里（没有自己的项目）：加 `--project <你看得见的项目 id>`，而且只能在主人自己发起的轮里跑。

### 3. 收尾

告诉用户：key 已配好，ElevenLabs 工具从**下一条消息**开始可用（Library → MCP 里 elevenlabs 条目会显示已配 key）。
**不要**在本轮谎称已经能生成音频。

别的项目或 Assistant 第一次用时，启动器会给那个席位用户自己装 uv 并下载依赖，可能超过 CLI 的 MCP 连接超时，那一轮工具缺席；
再发一次就正常。看到 `mcp__elevenlabs__*` 缺席而 `genkiai-elevenlabs status` 是 configured，就这样解释，不要重复要 key。

## 工具（下一轮起可用）

| 工具 | 用途 | 注意 |
| --- | --- | --- |
| `text_to_sound_effects` | 音效 | `duration_seconds` 0.5–22，免费档可用 |
| `compose_music` / `create_composition_plan` | 配乐 | **要付费档**（免费档 API 返回 402），`music_length_ms`，`force_instrumental` |
| `text_to_speech` | 旁白、配音 | 先 `search_voices` 选声音；中文用 `eleven_v3` 或 `eleven_multilingual_v2` |
| `voice_clone` / `text_to_voice` | 克隆、设计声音 | 克隆要付费档 |
| `speech_to_text` / `isolate_audio` / `speech_to_speech` | 转写、人声分离、变声 | 输入文件要在产物根之内 |
| `check_subscription` | 看档位与剩余额度 | 不花额度 |

产物根缺省是席位的 cwd（项目目录），输出模式 `files`。给工具的 `output_directory` 传项目内的绝对路径
（例如 `<项目>/exports/elevenlabs`），之后走 attachments 工作流交付；别让文件落到项目外。
配乐和音效做完，混音（淡入淡出、ducking、人声让位）按 `hyperframes` 的 `hyperframes-audio` 做，不要在这里手调。

额度：免费档每月 1 万 credits，音效约每次 100–200，TTS 按字符计；用完会 401 / 402，如实报给用户。

## 边界

- 换 key / 吊销：`genkiai-elevenlabs clear` 后重走流程。
- key 永远不写进聊天以外的任何文件（记忆、知识库、项目文件都不行）；只经 stdin 交给 CLI。
- 这个 MCP 还带 agents、电话外呼等工具，与音频无关，不要调。
