# Review

让项目设置中选定的 Review 模型独立审核当前项目的未提交改动，然后由你复核报告、给出最终判定。

**模型选择**：Review 与 Design/Dev/Chat 共用完整模型目录，目录里的每个 provider 都有跑手。CLI 按 `--model/--effort` → `GENKIAI_REVIEW_MODEL/EFFORT` → 目录默认值取设置；所有 primary/angle/refuter/sweep pass 使用同一设置，勿自行换成固定的某个模型。没有档位的模型 effort 是空串，跑手不传 effort 旗标。切换模型/provider 后自动新建主审会话；同模型可继续，辅助 pass 不留会话。

- **Claude 模型**走 Claude CLI：仅开放 Read/Glob/Grep，禁写工具、MCP、hooks 和交互审批。
- **Codex 模型**走 Codex CLI：read-only 沙箱。
- **自建端点的模型**（provider `custom`）走 Claude CLI，工具限制同上。端点来自席位环境：`GENKIAI_REVIEW_BASE_URL`、`GENKIAI_REVIEW_AUTH_TOKEN`（端点不要 key 时为空）、`GENKIAI_REVIEW_MAX_CONTEXT_TOKENS`（可缺）。这一趟只带端点的 key，不带账号令牌，也不走平台额度。环境里的端点是 `GENKIAI_REVIEW_MODEL` 那个模型的：用 `--model=` 换成另一个自建模型时它在这里没有端点，不会拿第一个模型的端点与 key 去跑。缺端点地址（含这种情形）⇒ `{ok:false, error:"review_transport_missing"}`，什么都不起。会话认端点：session 表里随会话记端点地址的一个哈希（`reviewerEndpoint`，不含 key），管理员把模型挪到另一个端点后主审会话自动全新。
- **Gemini 模型**走 Antigravity CLI（`agy`）的无头模式，以 `GENKIAI_AGY_HOME` 指向的家目录为 HOME（工作机上在用的 Gemini 账号的家目录。UID 隔离的 Space 上是单元专用的 `agy` 家目录 `<租户根>/units/<单元>/gemini`，里面是那个账号令牌的副本），prompt 走 stdin。reviewer 只读得到项目目录与本轮证据目录，没有 shell（`git log` / `git blame` 这类做不了）、不能联网。
  - 读文件用 `agy` 自己的 `read_file`（按路径读一个文件）。`agy` 不给模型目录列表与搜索工具，这三样由跑手代答：reviewer 在回复末尾提一个 `<lookups>` 块（`list` 列目录、`find` 按文件名找、`grep` 按内容找，一块最多 8 条），跑手在自己进程里只读地查，再续接同一条会话把结果带回去。只查项目目录与证据目录，不跟符号链接，跳过 `.git` 与 `node_modules`，`grep` 是字面匹配；Gemini 账号自己的状态目录（令牌、会话）不列、不读，按目录在盘上的身份认，换一种大小写的写法也一样。一趟最多 12 轮，每轮多起一次 `agy`，所以 Gemini 的 pass 比别家慢。
  - 它自己报出做不了的检查，复核时照常补。
  - 环境里没有 `GENKIAI_AGY_HOME`、它指向的家目录里没有登录令牌（指针悬空也算）⇒ 不起 `agy`，`codexError` 是 `Gemini review needs a signed-in Gemini account on this host.`：请用户在 Subscription 里登录 Gemini，或给 Review 行换模型。
  - 项目（一直到仓库根）的 `.agents/`、`.agent/`、`_agents/`、`_agent/` 下有 `hooks.json`、`mcp_config.json`、`plugins` 或 `plugins.json` ⇒ Gemini reviewer 不起（`agy` 会不经询问执行它们），`codexError` 写明是哪个路径：请用户移走它，或给 Review 行换模型。这一趟挂上的每个目录都查（证据目录与跑手自己的临时目录的上级目录也算），每次起 `agy` 之前都查一遍；不在项目里的那种以 `The folder` 开头。
  - 项目或这一趟挂上的目录，往上走到的任何一层是别的用户写得了的（谁都能写，或者同组能写而组不是本进程的）⇒ Gemini reviewer 不起：别人随时能往里放一份定制。`codexError` 以 `Other users of this host can write to`（项目）或 `The folder … lies in …, which other users of this host can write to`（挂上的目录）开头。请用户给 Review 行换模型，或把项目挪到别人写不了的目录。
  - 跑手自己的临时目录与证据目录的父目录按这个次序取第一个别人写不了的：`GENKIAI_REVIEW_EVIDENCE_PARENT`、系统临时目录、缓存目录（`$XDG_CACHE_HOME/genkiai-review`，没有这个变量时 `~/.cache/genkiai-review`）。UID 隔离的 Space 上单元的临时目录在 `/var/tmp` 下面，所以那里用的是缓存目录。
  - UID 隔离的 Space 上，Gemini 的家目录是单元自己写得了的。落令牌的一方给席位环境设 `GENKIAI_AGY_HOME_RESET=1`，跑手看到它就在每次起 `agy` 之前（审查的每一轮，以及清理旧会话的那条命令）把 `<家目录>/.gemini/config/`（`agy` 的全局定制目录）整个删掉。删不掉 ⇒ 不起，`codexError` 以 `The global configuration folder` 开头。母舰这类主机上的账号家目录没有这个变量，跑手不动它。
  - 「别的用户写得了」还包括：那一层的属主是这台主机上的另一个单元（只读挂进来的兄弟项目目录），不论属主那一位写权限开没开。
  - `agy` 每次都把会话存进账号家目录。辅助 pass 跑完由跑手删掉自己那条；被宿主超时或 Stop 杀掉的 pass 来不及删，它的会话 ID 记在账号家目录的 `.genkiai-review-conversations/` 里，这台机器上下一趟 Gemini pass 开始时清掉。只删这本账里记着、且属主进程已经不在的会话。主审新开的会话在 session 表写成之前也一直记在账里：写成了账才放手；没写成（coverage 没认证、或写表失败）这条会话谁也续不上，CLI 当场删掉。
  - Gemini 账号的家目录落在项目或这一趟挂上的目录里面，或者项目或挂上的目录落在账号的状态目录（`.gemini`）里面 ⇒ Gemini reviewer 不起，`codexError` 以 `The Gemini account home` 或 `The folder` 开头（`agy` 自己那条「不许读状态目录」的规则按路径的写法比对，在不分大小写的卷上换个写法就读得到）：请用户换一个与账号家目录互不包含的项目目录，或给 Review 行换模型。

输出增加 `reviewerModel/reviewerProvider/reviewerEffort`，报告 Meta 和回复使用实际模型名。`codexReport/codexError/codexAutoFresh` 与 `## Codex Reviewer 报告` 是兼容旧宿主/审计解析的历史字段和分隔标题，每种 provider 均沿用，不代表本次调用了 Codex。

## 何时调用

**只在以下三种场景使用**：
- 项目（cwd 形如 `projects/<name>/`）
- GenkiAI 主项目频道（cwd = 本仓仓根，即 `<skillsDir>` 的上一级）

**触发条件（语义判定，不是关键字匹配）**：

判定准则——用户的**期待产出**是"批评性审视 + 风险点 + 是否该 commit/push 的决策建议"吗？
- 是 → 走本 skill
- 不是 → 不走，按正常对话处理

写"review一下" / "审一下"这种字面词只是其中一种表达。要看意图，不要做正则匹配。

**应该触发**（用户在请求代码审视）：
- "review 一下" / "审一下" / "审审" / "code review please"
- "看看我刚才的改动有没有问题"、"我刚改的你怎么看"、"这波改动质量如何"
- "可以 commit 了吗"、"能 push 了吗"、"该收尾了吗"（隐含让你评估当前工作树）
- "double check / sanity check / 复核 / 把把关" 我刚写的
- "帮我找找我刚才代码里的 bug / 漏洞 / 风险"
- 任何其他语言（日语 レビューして、英语 take a look at my changes 等）表达"want a critical assessment"的话

**不该触发**（这些是任务 / 解释 / 信息查询，不是 review）：
- "帮我实现 X" / "写一个 Y" / "加个功能"——这是新建任务
- "修一下这个 bug" / "改一下这里"——这是修复任务（修完之后**才**可以触发 review）
- "为什么这段代码这样写" / "解释一下这个函数"——这是讲解
- "运行一下测试" / "git log 看一眼" / "看看 README"——这是命令 / 信息查询
- "项目现在到哪一步了"——这是状态查询
- 闲聊、配置调整、文档查找

模糊地带（用户说"看看我刚才写的"——可能想 review，也可能只是想让你解释他改了啥）：
- 倾向触发——Step 1 还会弹按钮二次确认，误触发的代价就是用户按一下「取消」，比漏触发让你自己代审的代价小得多

碰到符合触发条件的语义时立刻进入下方流程。**不要**绕过 skill 自己审——reviewer 在独立于主席的审查会话中运行，它先独立审、你再复核判定，"写代码的和审代码的会话分开"才是这套 skill 的价值，自己代审 = 把它废了。

## 执行流程（严格按顺序）

> **路径口径（T256）**：本文里的 `<skillsDir>` = 本 SKILL.md 所在目录的上一级（即 skills 根），
> `<genkiaiRoot>` = `<skillsDir>` 的上一级。**不要把母舰的绝对路径写进命令** —— 母舰上 `<genkiaiRoot>`
> 就是本仓仓根，租户 Space 上则是数据卷上的播种根（如 `/mnt/genkiai-tenant`）；引擎提示词里给出的那条
> 放行命令已经带了当前机器的真实绝对值，照它取值即可。`cli.mjs` 的 store 根用的是同一条规则
> （`GENKIAI_ROOT` 显式覆盖 > 脚本自身位置上推两级），所以这里和它永远指同一个地方。
> 租户机上以单元身份（gk-*）跑时 Studio 注入 `GENKIAI_ROOT=<租户根>/units/<单元>`（租户根 `data/` 归平台、席位写不进），
> 平台自己起的验收闸仍指租户根 —— 同一台机器两份 store，各写各的（2026-09-26 决议 48 附）。

### 参数化调用 —— 调用方直传 mode 时跳过 Step 1（Auto-Run 编排器 / Studio Diff 按钮路径）

当调用方的指令里**显式给出 reviewer session mode**（`mode=fresh` 或 `mode=resume`）时，resume/fresh 的决策已经由调用方做掉，本次 review **完全跳过 Step 1 的 ask_user**，一个问题都不弹。目前有两个这样的调用方：Studio Auto-Run 编排器的 review phase，以及 Studio Diff 面板的 Review 按钮（服务端 `buildManualReviewPrompt`，固定 `mode=fresh`——每次点击都开干净 reviewer 视角）：

- `mode=fresh`（对应按钮语义「全新 review」）→ 先跑 `node <skillsDir>/review/cli.mjs <absoluteProjectPath> --fresh` 删掉本项目 entry，再进 Step 2（cli.mjs 读 store miss → 自然开新 reviewer session）。
- `mode=resume`（对应按钮语义「继续 review」）→ 直接进 Step 2（有 entry 自然 resume；万一 store 里没有 entry，cli.mjs 会自动 fresh，不算错误，照常跑完）。
- **深度档位**：Auto-Run 宿主（`gate-host.ts`）按本组改动的**风险档**传深度（`orchestrator/risk-tier.ts`，每个 work group 算一次，PLAN 块的 `Risk:` 只能升档）：low（只动文档 / 冒烟）→ `--depth=quick`；medium → `--depth=standard`；high（敏感路径、relay / agent / ops / provision / CI 面）→ `--depth=thorough --angle=security`，宿主另跑一次 `protego.py` 只读扫描。项目有 `data/ai-common-bugs.json` 时宿主再加 `--common-bugs=<path>`。refuter 判 REFUTED 的条目宿主从结构化清单剔掉、在修复 prompt 里单列为 informational（标题 + refuter 反证，不许动）、在 runLog 留一条 note。其他参数化调用（Studio Diff 面板等）没给 depth 时一律加 **`--depth=standard`**。交互路径的档位见 Step 2。
- **item 收窄范围（2026-08-14 Ethan 拍板）**：调用方指令里给了 **`baseSha=<sha>`**（Auto-Run 编排器传 item 开工时的 HEAD）时，Step 2 的 prefetch 命令加 **`--since <sha>`**——主审范围收窄为「本 item 产出的 commit（`<sha>..HEAD`）+ 全部未提交工作树」，不再把整座未 push 大山每 pass 重喂一遍（那是此前 item 已审过的工作，只会重新锚定出陈旧 finding）。没给 `baseSha` 的调用照旧走全量未 push 范围。
- 主审范围为空（工作树 clean 且没有未 push commit）也**不问**：默认直接跑空 review（reviewer 只做 Pre-flight 检查）并在最终回复里说明；**若调用方指令对空范围另有交代**（例如 Studio Diff 面板的"空则不跑管线、回聊天说明"），按调用方的来。
- Step 1 里的 git 状态预检照做（Step 2 预拉要用），只是不再据此弹按钮。
- Step 2/3/4（预拉 diff → cli.mjs → 你的最终判定 + AUDIT.md → commit）与常规路径完全一致。
- **Auto-Run 编排器路径的回复只进只读的 task Logs**，人在那里回不了话：Step 3 的频道回复去掉「你看完报告决定下一步…」那段，只陈述现状（verdict、AUDIT.md 已 commit、未 push）；回复不以问句或「要我…吗」收尾。要人拍板、而且答案会改变本轮动作的事，走 `mcp__genkiai-ask-user__ask_user` 卡片；不改变本轮动作的，记进 AUDIT.md 的 Carry-over。Diff 按钮路径的回复进聊天，照常。

没有显式 mode 的调用（用户在聊天里让你 review 等交互场景）仍走下面的 Step 1 按钮流程。

### Step 1 — ask_user 卡片确认

**主审范围 = 未 push 的一切：未 push 的 commit + 工作树全部未提交改动（staged / unstaged / untracked 内容全进深审）**——2026-07-09 口径变更，与 Studio Diff 面板所见严格对齐（用户看得见的改动 review 必须审得到）。untracked 内容由 prefetch 逐文件附带（二进制/超预算的只留占位，reviewer 按需自取）；Pre-flight 启发式保留，职责变为"哪些 untracked 该 `git add`"的工作流提醒。

先拿当前 git 状态：
```bash
git -C <projectPath> rev-parse HEAD                                  # 顶部 SHA（拿不到就用字面 'INITIAL'）
git -C <projectPath> diff HEAD --stat                                # 未提交改动统计（主审对象）
git -C <projectPath> log --oneline @{u}..HEAD 2>/dev/null            # 未 push commit（主审对象）
git -C <projectPath> status --porcelain -uall                        # 数 untracked 文件（同为主审对象）
```

再读 session 表看本项目有无 reviewer 历史：

`Read `<genkiaiRoot>/data/review-sessions.json`` — 顶层 key 有 `<absoluteProjectPath>` **且** value 满足 schema shape（`reviewCount` 是 number + `codexSessionId` 是 string 或 null）才算「有历史」。其他情况（文件不存在 / 解析失败 / 内容是 `{}` / 顶层 key 存在但 value 不是该 shape —— 例如旧 schema 残留的 sha map `{ "<sha>": {...} }`）一律按「无历史」处理。这里的 shape check 必须与 cli.mjs 的 isValidEntry guard 严格对齐 —— 不然旧 schema 在 Step 1 被认成"有历史"展示「继续 review / 累计 #undefined 次」按钮，用户点了继续后 cli.mjs 的 guard 又 silent fresh，UI 与实际行为脱节。（会话 ID 按跑手各放一格：Codex 在 `codexSessionId`，Claude 与自建端点在 `claudeSessionId`，Gemini 在 `geminiSessionId`。后两格只在 `reviewerProvider/reviewerModel` 明确匹配时复用；旧 dual-reviewer 的 `claudeSessionId` 不会被误认成当前会话。`codexSessionId` 在非 Codex 的 entry 中保留为 null，兼容此 shape。）这一步决定下面 ask_user 的 options 形状。

**历史计数不等于可续接会话**：按 CLI 的 reviewSessionFor 规则解析旧记录（缺 provider 视作 codex、缺 model 视作目录默认 Review 模型），只在 reviewerProvider/reviewerModel 与本轮所选值匹配、且该 provider 那一格（codexSessionId / claudeSessionId / geminiSessionId）是非空字符串时提供「继续 review」。自建端点的模型还要端点没换过（`reviewerEndpoint` 由 CLI 比对，你这边不用算：CLI 发现换了会自己全新）。旧记录只有次数而 sessionId 为 null（或模型/provider 已切换）时，明确说「已有评审记录，但没有本模型可续接的会话」，只给「全新 review / 取消」，不能承诺带着上次记忆。CLI 从各家 CLI 自己的输出直接取得 ID（Codex 的 JSONL 事件、Claude 的结果 JSON、agy 的 stream-json 结果）；新调用拿不到 ID、续接 ID 不符、缺完成终态或报告时都报失败且不覆盖历史。

#### 分支 A — 主审范围全空（工作树 clean 且没有未 push commit）

意味着上次 push 之后没有任何新工作。先告诉用户「主审范围为空——工作树干净、也没有未 push 的 commit，没有可审的内容。要跑空 review 也行（reviewer 只做 Pre-flight 检查并确认 clean）。」然后调 `mcp__genkiai-ask-user__ask_user`：

- 无历史 → `options: ["直接跑空 review", "取消"]`
- 有可续接会话 → `options: ["继续 review（空跑）", "全新 review（空跑）", "取消"]`
- 有历史但没有可续接会话 → 说明上面的原因，`options: ["全新 review（空跑）", "取消"]`

#### 分支 B — 主审有内容（常规路径）

调 `mcp__genkiai-ask-user__ask_user`：

- 无历史（项目第一次 review）
  - `question`: `要对当前工作目录执行 review 吗？\n\n顶部 SHA: <abc1234>\n范围：未提交改动 X 个文件（staged/unstaged/untracked 全量）+ 未 push Y commit\n\n这是本项目第一次 review — 独立 reviewer 跑（小 diff 直接附上，大 diff/文档按证据索引读取）。`
  - `options`: `["执行 review", "取消"]`

- 有历史但没有可续接会话
  - `question`: `已有评审记录（累计 #<reviewCount> 次），但没有本模型可续接的会话。本次需从全新会话审查当前范围。`
  - `options`: `["全新 review", "取消"]`

- 有可续接会话（当前 provider/model 匹配，且对应 sessionId 非空）
  - `question`: `要对当前工作目录执行 review 吗？\n\n顶部 SHA: <abc1234>\n范围：未提交改动 X 个文件（staged/unstaged/untracked 全量）+ 未 push Y commit\n\n本项目已有 reviewer session（累计 #<reviewCount> 次）。\n - 继续 review：复用现有 reviewer session，reviewer 带着上次记忆（适合 phase 收尾的连续多轮 review）\n - 全新 review：开 fresh session，reviewer 重新打量整个项目（适合换角度 / 怀疑 reviewer 被锚定）\n\n独立 reviewer 跑。`
  - `options`: `["继续 review", "全新 review", "取消"]`

#### choice 处理

- 「取消」→ 回复「好的，取消了」并停止
- 「执行 review」/「继续 review」/「继续 review（空跑）」→ 直接进入 Step 2，不动 session 表（cli.mjs 自然 resume 现有 entry，或在无 entry 时开 fresh）
- 「全新 review」/「全新 review（空跑）」→ **先**调 cli.mjs `--fresh` 删掉本项目 entry，**再**进入 Step 2：
  ```bash
  node <skillsDir>/review/cli.mjs <absoluteProjectPath> --fresh
  ```
  `--fresh` 不读 stdin、不跑模型，只用 cli.mjs 同一套加固的 loadStore/saveStore 删掉当前 projectPath 的 entry（撞损坏 store 会隔离而非覆盖），输出 `{ ok:true, action:"fresh", hadEntry }`。**不要再用 node -e 直接写 store**——那条路径把 parse 失败 collapse 成 `{}` + 非原子整文件写，正是 store 加固要堵的整表蒸发窗口。删完 cli.mjs 正常跑时读 store 找不到 `<absoluteProjectPath>` entry → 自然走 fresh 分支开新 reviewer session → 跑完写回新 entry。下次再选「继续 review」就接这次新开的 session。
- 「先 add，等我说继续」→ 停在这里等用户 `git add` 完发新指令重新触发 review skill

### Step 2 — 主 claude 预拉 git diff，pipe 给 cli.mjs

主 claude（你）统一负责跑 git。cli.mjs 自己**不再**跑 git——它只拼 prompt + 调 独立 reviewer + 管 session 表。这样数据流单向：主 claude 决定要审什么 → 预拉 → 喂给 独立 reviewer。

唯一命令（一行 pipe）：

```bash
node <skillsDir>/review/prefetch.mjs <absoluteProjectPath> [--since <sha>] \
  | node <skillsDir>/review/cli.mjs <absoluteProjectPath> [--depth=<tier>] [--acceptance-file=<json>]
```

`<absoluteProjectPath>` 就是当前项目的绝对路径，传给两个脚本（路径一致）。`--since <sha>` 只在调用方显式给了 `baseSha` 时加（见参数化调用段）——prefetch 会把未 push 大山换成 `<sha>..HEAD` 的 item 范围。
`--acceptance-file=<json>`：审的是一个队列条目的产出时，把该条目**立项原文**（`{"id","title","detail"}`，组作业再加 `"members":[{id,title,detail}]`）逐字写进 scratchpad 的一个 JSON 文件并传进来 —— reviewer 的第 4 条 lens（`acceptance`）对着它核每条验收有没有做、有没有证据、证据问的是不是那句话（三种 fail 各记 major）。Auto-Run 宿主走的是 stdin 的 `acceptance` 键，不用这个旗标；没给时 lens 4 回退核 PLAN.md 里实现者自己勾的 `[x]`。

**必须在本轮内等它跑完**（2026-09-21；reviewer 一跑就是几分钟到十几分钟）。轮一收，后面的事全坏：完成唤醒发生在轮外，ask 卡和 root/sudo 请求都会被宿主拒（"no engine turn is running"），对话席进程还会在轮末被回收、连 reviewer 一起杀掉；用户看到的就是「review 进了后台、聊天里什么都没有」。做法：
- **前台**跑这条 pipe，Bash `timeout: 600000`，并在命令末尾接完成标记：`…cli.mjs <path> [--depth=<tier>]; echo "__REVIEW_DONE exit=$?"`。
- 回执若是 "did not complete within its … timeout and was moved to the background"（命令**没死**，只是被挪到后台，回执里给了 `.output` 路径）——或者你一开始就用了 `run_in_background`——就用**前台** Bash 分片接着等，直到标记出现：`until grep -q "__REVIEW_DONE" "<那份 .output>"; do sleep 5; done`（同样 `timeout: 600000`，没等到就再来一片）。Claude Code ≥ 2.1.277 已经没有 `TaskOutput` 工具；旧版本上用 `TaskOutput block:true` 等也可以。
- 标记出现后 Read 那份 `.output` 取 JSON，**在同一轮里**进入 Step 3。不要说「跑完了我再汇报」然后收轮。

**深度档位 `--depth=quick|standard|thorough`**（缺省 standard）：
- `quick` — 1 次 reviewer：单遍五 lens review，findings 不带 verdict。交互里给赶时间的场景；Auto-Run 低风险档用它。
- `standard` — 2 次 reviewer：review 后追加一枪**对抗 refuter**（fresh 无 session 的 reviewer，立场是"每条 finding 都是错的"，逐条 CONFIRMED / PLAUSIBLE / REFUTED + 引反证）。交互场景的缺省档，也是 Auto-Run 中风险档的档位：finding 先投票再落到引擎轮（claude.dev「Solving code review at Anthropic」：verifiers vote on each finding）。
- `thorough` — 最多 6 次 reviewer：主 review ∥ 两个 fresh 窄角度 finder（correctness-deep / cross-cutting-tracer）并行 → 合并去重 → refuter → 新眼睛 **sweep** 只找漏网（有新发现再补一轮 refuter）。用户明确要"彻查/deep review/全面审"时用这档，Auto-Run 高风险档也用它；平时别拿它烧配额。
- 档位选择：用户没提深浅 → standard；用户话术含"彻查 / 仔细审 / 全面 / thorough / 挖深一点" → thorough；用户赶时间或只要快速把关 → quick。拿不准就 standard，不必为档位弹 ask_user。

**`--angle=security`**（与 depth 正交，只认这一个 token 形式，任何档位都能加）：多起一个 fresh 的 security 角度 pass，与 primary 并行——凭据与密钥、注入（命令 / SQL / 路径 / HTML / prompt）、路径穿越、权限面、协议与输入校验、外泄通道；至多 8 条，prompt 要求只报 critical / major，解析后低于 major 的抬到 major。它的 findings 带 `angle: "security"`（这个字段只由 cli 写，finder 自填的会被剥掉），与其余 findings 合并去重（同一处 = 同 file:line 或同标题：一组重复里留 severity 最高的那份、同档留先到的（primary 在前），整条原样不拼接，`angle` 任一副本带就并上——primary 报 minor、security 同一处报 major ⇒ 留 security 那条 major，宿主的「只剩 minor」机械关闸不会因此放过它；sweep 合并时没被 REFUTED 的副本优先、被推翻的副本不并 angle）、一起过 refuter（quick 档不跑 refuter，这些条目也不带 verdict）。thorough 的两个固定角度照旧，security 排在它们之后。未知角度名 ⇒ `invalid_angle`，不起 reviewer。交互里用户点名要查安全、或改动碰鉴权 / 密钥 / 对外协议时加。

**`--common-bugs=<path>`**：项目的已知 bug 类清单（`<genkiaiRoot>/data/ai-common-bugs.json` 或项目自己的那份）作为 document 快照「Known bug classes in this project (ai-common-bugs.json)」挂在共享证据段末尾，primary、角度、refuter、sweep 四种 pass 都看到同一份；走 `context.mjs` 同一份内联预算、排在文档之后，放不下就是完整只读快照 + 路径。prompt 写明它是找问题的线索、不是证据（不许拿「清单里有这一类」当 finding 或 CONFIRMED 的理由）。文件缺 / 读不了 / 空 ⇒ 静默跳过：输出 `commonBugs: null` 加一句 `commonBugsSkipped`（如 `ENOENT`），stderr 一行，review 照跑；旗标缺 `=` ⇒ `invalid_common_bugs`。

`prefetch.mjs` 跑：
- `git rev-parse HEAD` → top sha
- `git diff --cached` → staged 变动行（unified diff，不含完整文件）
- `git diff` → unstaged 变动行（2026-07-09 起进主审）
- untracked 文件逐个附内容（单文件 48KB / 总量 120KB 预算，二进制跳过留占位；同为主审对象）
- `git log --oneline @{u}..HEAD` + `git diff @{u}..HEAD` → 未 push 的 commit 列表 + 完整 patch
- `git status --porcelain -uall` → 工作树状态（untracked 逐文件列出）
- `git diff --numstat HEAD` → diff 统计

输出一个 JSON 对象到 stdout，cli.mjs 从 stdin 读这个 JSON。

`cli.mjs` 拿到 JSON 后：
1. 读 PLAN/DESIGN 两份当前任务与契约文档（没有 PLAN 时回退 STEP）+ 上一份 AUDIT.md 的**主 Claude 判定段**（standing adjudications——已裁定接受/推翻/out-of-scope carry-over 的条目，reviewer prompt 明令不得在代码未变时复报；reviewer 报告原文刻意不喂，防锚定）。需要其他现行约束时按文件读取，不预灌历史流水账。
2. 通过 `context.mjs` 按需提供证据：diff 和 untracked 优先使用 24,000 字符共享内联预算，PLAN/DESIGN 使用余量；小文档能放下才直接附上，超预算 patch 附明确标为不完整的整行片段与完整只读快照，prompt 附路径和章节/文件行号索引。大索引只展示预览，完整索引仍可分段读取。主 reviewer 必须检查范围内每个变更文件的全部 hunks，并读取相关契约/验收正文；prefetch 的二进制、未读、截断标记保留，无法补读的部分列为缺口。辅助审查共享本轮证据，不缩减原有审查范围。
3. 查 `data/review-sessions.json` 拿（或创建）所选模型的 session id（按 `projectPath` 绑定 — 「继续 vs 全新」由 Step 1 决定，「全新」分支已经在 Step 1 把 entry 删掉，所以 cli.mjs 这里看到 miss 自动开 fresh）
4. 启动 独立 reviewer，喂预拉数据，强制 prompt 限制 read-only（英文 prompt，五个强制 lens：design-alignment / cross-cutting impact / architectural boundary / acceptance（条目立项原文：宿主经 stdin 的 `acceptance` 键、手工经 `--acceptance-file=<json>` 给；没给时回退核 PLAN 的 `[x]`；三种 fail 没实现 / 没证据 / 证据浅各记 major）/ code-quality，特别要求主动 `rg` 找 caller 防止 cross-cutting 破坏；并配有 **Calibration 段**强制反误报、反幻觉——每个 issue 必须带 quoted Evidence，不确定的疑问只能进 `## Open questions`，severity 不确定时**降级**而不是升级）
5. 等 reviewer 报告完成；仅成功且 coverage 明确完整时推进已完成 reviewCount。成功 auto-fresh 的新会话 ID 无论 coverage 是否完整都替换已撑爆的旧 ID；普通未完整报告不改 session 表
6. JSON 输出到 stdout，并清理本轮临时快照。Auto-Run 宿主另持有临时父目录，在 abort/超时 SIGKILL 后仍执行父层清理；手工 CLI 单独被 SIGKILL 或整宿主崩溃时仍可能留下 OS 临时目录。主 reviewer 应返回 `coverage: {complete: true, uninspected: []}`。`ok:true` 只表示调用成功、报告可复核。coverage 明确不完整、缺失（包括整块机器 JSON 缺失）、非法或自相矛盾都保留 prose / 已有 findings，并按原 depth 继续 refuter/sweep；不丢弃报告、不回退重跑 reviewer。所有未认证完整的情形均不推进已完成 reviewCount（`reviewCountAdvanced:false`）。普通未完整报告不覆盖 session（`sessionPersisted:false`）；**成功 auto-fresh 例外**：新 ID 必须替换已知撑爆的旧 ID，返回 `sessionPersisted:true`，次数仍不变。`reviewerSessionId` 返回本次成功主审的有效 ID；失败为 null。新开的 Gemini 会话在结算时被删掉的，也为 null。会话恢复不等于审查完成。`coverage.complete:false` 禁止宿主机械全绿，由 Step 3 补读完整变更范围及相关契约、记录剩余缺口。宿主机械全绿还要求 `primaryMachineOk:true`、合法空 findings 且无丢弃条目；“没有发现问题”不能代替“完整审过”。`contextMetrics` 记录本轮 prompt 字符数和外置快照量；这些是输入规模指标，不是整项任务 token 节省率。Codex 工具历史单条预算为 4,000 tokens；两种 provider 的长历史使用原生约 256k 窗口/阈值压缩。模型、effort、审查轮数不变。

如果 cli.mjs 收不到 stdin / stdin 不是合法 JSON，会立即 fail 而不会启动 reviewer——避免在缺数据的情况下烧两个 CLI 的 quota。

**post-ship sanity（已 push 的 commit 想再审一遍）**：默认 staged mode 只审未 push 的工作（未提交改动全量 + 未 push commit），**不审已 push 的代码**。要审已 push 的范围，给 `prefetch.mjs` 加 `--range <base>..<head>` 参数即可（见下方"## 进阶：post-ship sanity"段）。**不要**用 `git reset --soft` 把 push 出去的 commit 退回 staged 跑 staged mode——那是 range mode 没出来之前的 workaround，reset 期间本地 HEAD 落后 origin/main，操作脆弱。

stdout 是单行 JSON（不要把它整段贴给用户，太长）：
```json
{
  "ok": true,
  "depth": "standard",
  "topSha": "abc1234",
  "isFirstReview": true,
  "reviewCount": 1,
  "codexReport": "<text>",
  "codexError": null,
  "coverage": { "complete": true, "uninspected": [] },
  "sessionPersisted": true,
  "reviewCountAdvanced": true,
  "reviewerSessionId": "<current primary session ID>",
  "primaryMachineOk": true,
  "codexAutoFresh": false,
  "findings": [{ "severity": "major", "title": "...", "file": "src/x.ts", "line": 123, "lens": "cross-cutting", "evidence": "...", "problem": "...", "fix": "...", "verdict": "CONFIRMED", "refuterNote": "..." }],
  "refutation": { "ok": true, "verdicts": [...], "report": "<refuter 原文>" },
  "angleReports": [{ "angle": "correctness-deep", "ok": true, "machineOk": true, "report": "<text>" }],
  "angles": ["correctness-deep", "cross-cutting-tracer"],
  "commonBugs": { "path": "/abs/data/ai-common-bugs.json", "chars": 4581 },
  "commonBugsSkipped": null,
  "sweepReport": null,
  "sweepRefutation": null,
  "sweepMachineOk": null,
  "droppedFindings": null,
  "diffStats": { "filesChanged": 3, "linesAdded": 45, "linesRemoved": 12 },
  "timings": { "totalMs": 1534000, "passes": [{ "pass": "primary", "ms": 1210000 }, { "pass": "refuter", "ms": 324000 }] }
}
```

新字段语义：`findings` = 各 pass 机器块合并去重后的结构化 issue 清单（reviewer 未吐机器块、或机器块字段**类型不合法**（如 findings 是字符串）时视同未吐 → null/空，report 原文仍是权威；合法条目 = **契约全字段**：title/file/lens/evidence/problem/fix 非空字符串、line 正整数、severity ∈ critical/major/minor/nit（大小写不敏感）——缺 line 之类的"半条目"一律算非法（旧实现放行后会在去重里按 `file:?` 把同文件多条真问题静默并成一条）；数组里混有**结构非法的条目**时保留合法条目、丢弃数记入 `droppedFindings`——非 null 形如 `{primary, angles[], sweep}`，被丢条目的内容只在对应 pass 的 report 原文里，**复核时必须去那里捡漏**；primary 有任何丢弃都会把 prose 一并送 refuter，绝不把"滤剩空数组"当"确凿零发现"。finder 机器块自带的 `verdict`/`refuterNote`/`sweep`/`angle` 字段在入口一律剥除——判决只能由 refuter 回填，来源标记只能由 cli 布置，自签判决冒充不了已验证）；`verdict`/`refuterNote` = refuter 对该条的判决，只可能是 CONFIRMED/PLAUSIBLE/REFUTED/UNVERIFIED 四值（cli 按枚举白名单回填：小写等变体归一化、"UNKNOWN"/空串等一律拒收；quick 档的 findings 天生**无 verdict 字段**，那是档位设计，不是异常）；`sweep: true` 标记 sweep 补漏的条目，其判决来自专属的二轮 refuter（状态在 `sweepRefutation`）。`angle: "security"` 标记 `--angle=security` 角度 pass 报的条目（severity 至少 major）。`verdict: "UNVERIFIED"` = **refuter 该判它但没判成**——进程失败（`refutation.error`/`sweepRefutation.error`）、机器块缺失或 verdicts 字段不合法（`.parseError`，此时该批全员 UNVERIFIED）、或这条没拿到有效判决（漏判/判决值不在枚举内，`.uncovered` = 条数）——**一律当未验证候选对待，不要当已坐实的 issue 引用**；`refutation.ok:false` 表示 refuter 这一枪整个失败（报告不可得，findings 全员 UNVERIFIED，Step 3 注明即可，不算整体失败）。**任何 pass**（primary/angle/sweep）机器块不可用（缺失/解析失败/类型错，看 `primaryMachineOk` / `angleReports[].machineOk` / `sweepMachineOk`，pass 未跑或自身失败时为 null）或有条目被丢弃时，其 prose 报告会整篇送 refuter——angle 走主 refuter、sweep 走二轮 refuter（此时 `sweepRefutation` 可能只判 prose、零补漏条目）；prose 条目的判决在对应 `*.verdicts` 里以 `index: null` + `title` 标识，不回填进 findings 数组——复核时对着 refuter 报告原文看。**"输出损坏"≠"没有发现"**：machineOk:false 的 pass 其发现只活在 prose 里，若连 refuter 也失败（`ok:false`），该 pass 原文必须人工逐条复审。

`timings` = 墙钟（2026-10-20 起）：`totalMs` 从 cli 进入算到结果写出（含证据准备），`passes` 每个真起了的模型 pass 一条（`primary`、`angle:<label>`、`refuter`、`sweep`、`sweep-refuter`；primary 含 auto-fresh 重跑），角度 pass 与 primary 并行所以各条相加会大于 `totalMs`。AUDIT Meta 抄成一行 `- Timings:`，run-ledger 按 audit 提交读它，refuter 的去留按这份账定。`angles` = 本次跑了的角度 pass 的 label，与 `angleReports` 同序（thorough 的 correctness-deep / cross-cutting-tracer 在前，`--angle=` 加跑的在后；没有角度 pass 时为空数组）。`commonBugs` = 进了 prompt 的已知 bug 类快照 `{ path, chars }`；没给 `--common-bugs` 或文件被跳过时为 null，跳过原因在 `commonBugsSkipped`。

如果 reviewer 传输失败（`ok: false`）→ 报告 `codexError`，本次不能按已完成 review 进入 Step 3 或给出全绿结论。保留现有报告用于定位并补齐失败原因；会话表和计数不变。

**Codex 登录副本过期**：`codexError` 含 `could not be refreshed`，且本席位的 `CODEX_HOME` 在单元目录下（路径含 `/units/gk-`）时，过期的是本项目单元里的那份登录副本，不一定是 Studio 的 Codex 账号。这份副本不能自己刷新，只在本项目的席位启动时由宿主重写。此时：
- 不要让用户重新登录，不要自己改写 `auth.json`，也不要在本轮反复重试（本轮内副本不会变）。
- 告诉用户：本项目的 Codex 登录副本已过期，请他再发一条消息重新触发 review。新一轮的席位启动时副本会重写。
- 新一轮仍报同一个错，才说明账号登录本身失效。这时再请用户在 Studio 里重新登录 Codex。

如果 `ok:true` 但 `coverage.complete:false` → 继续 Step 3，保留 prose 与结构化发现，补读完整变更范围和相关契约并逐条复核；AUDIT.md 记录声明缺失/不完整/非法、实际补读和仍未解决的缺口；本次输出的 reviewCount 是未推进的已完成次数，不能把这份部分报告冒充新增一次完整审查，缺口未解决不能判全绿。Auto-Run 保留宿主管线报告，不因此回退模型重跑 reviewer。
（`codexAutoFresh:true` 表示已尝试 fresh 重跑；仍以 `ok` 判断重跑是否成功。成功时即使 coverage 不完整也已保存新 ID、退役旧 ID；必须在 AUDIT.md 标注“本轮 reviewer 因上下文溢出重开了 session，丢了跨轮记忆”。Gemini 另有一种：续接时存着的会话在当前在用的账号下找不到（换过账号），CLI 同样自动全新重跑一次，标注原因写“会话找不到”。重跑本身失败则按失败处理，原表不变。）

### Step 3 — 你的最终判定 + 写 AUDIT.md + 回频道

这一步是你（主 claude）的工作，不是 cli.mjs 的。

**Legacy filename migration check（仅 2026-05-23 命名调整之前已有 tracked REVIEW.md 的项目，例如 projects/dao）**：

进入下方写 AUDIT.md 内容**之前**，先检查项目根的 git 状态（用 `git ls-files --error-unmatch`，**不是** `ls` —— 我们关心的是 tracked status 不是文件系统存在；untracked 的 REVIEW.md 是用户本地状态，audit skill 不动它）：

```bash
cd <projectPath>
git ls-files --error-unmatch REVIEW.md 2>/dev/null && echo "legacy=yes" || echo "legacy=no"
git ls-files --error-unmatch AUDIT.md 2>/dev/null && echo "new=yes"    || echo "new=no"
```

四象限处理：

| legacy REVIEW.md tracked? | new AUDIT.md tracked? | 处理 |
|---|---|---|
| no  | no  | greenfield — 直接走常规流程写 AUDIT.md |
| no  | yes | 标准路径，已迁移过 — 直接走常规流程 |
| yes | no  | 第一次新 audit — `git mv REVIEW.md AUDIT.md` 把 legacy artifact 改名（git mv 要求 source tracked，已经在上面验过），然后走常规流程；Step 4 commit msg 用 `audit @ <sha> (#<N>, renamed REVIEW.md→AUDIT.md): <verdict>` transition marker，pathspec 包含两个文件（见 Step 4）|
| yes | yes | **异常 — 停下来让主 claude 人工裁决，不要自动决定**。可能 prior audit 已写 AUDIT.md 但忘了删 REVIEW.md，需要确认是 `git rm REVIEW.md` 收尾、还是 user 故意保留两个文件、或者其他场景。在 ask_user 里给用户选项（"清掉 REVIEW.md 继续" / "保留双文件继续" / "取消"），不要 silent 选边 |

只在该项目第一次新 audit 时做此迁移；后续 audit 走标准路径。

---

1. 通读 reviewer 的报告，逐条复核（不是照单全收——reviewer 也会误报 / 漏报，你是第二道判断）：
   - **既有裁定优先，不重审**（2026-08-14）：cli.mjs 已把上一份 AUDIT.md 的判定段喂给 reviewer；若 reviewer 仍复报一条**已有裁定在案**的条目（owner 判"接受不修"、已推翻、或 out-of-scope carry-over 已记录）而所引代码自那次 audit 后没变，不要重新查证——一行引用既有裁定归入「存疑 / 推翻」即可，永远不计入报数。同一条 finding 被逐字复报十几轮、每轮都花一段查证，是这条规则要终结的形状。
   - **先看 refuter 判决**（standard/thorough 档）：`findings[].verdict` 是一个独立 fresh reviewer 对抗验证的结果，不是自我打分——REFUTED 的条目默认进「存疑 / 推翻」栏（把 refuterNote 的反证一并写上；除非你查证后认为 refuter 错了，那要写明为什么）；PLAUSIBLE 的条目按它注明的"什么能坐实"来决定进哪栏或自己动手查证；CONFIRMED 仍要过你这道眼，但通常直接进认可；UNVERIFIED 的条目 refuter 没判成（原因看 `refutation`/`sweepRefutation` 的 `error`/`parseError`/`uncovered`）——**这些没有对抗背书，你必须亲自查证后再定栏**，AUDIT.md 里如实标注该条未过 refuter。
   - **认可**：证据扎实、你复核后认同的 issue（这种通常是真问题）
   - **验收 lens（`lens: "acceptance"`）的 finding**：说的是条目立项原文的某条验收没实现 / 没证据 / 证据浅。认可的修法只有两种 —— 补行为，或补问到那句话的证据（回归测试 / `Verify:` 行脚本），改动限在条目声明的范围内（要新机制的记 Carry-over）；**不许**靠改软 PLAN 的验收框了事。reviewer 读错原文时写 **Disputed review note**（给出能演示的 input→behavior）归入「存疑 / 推翻」
   - **存疑 / 推翻**：reviewer 点了但证据不足、或你查证后认为是误报 / 被锚定的（这种你要驳回或降级）
   - **补漏**：reviewer 没点到、但你复核 diff 时发现的真问题（明确标成你补的，别混进 reviewer 报告里）
   - **你的最终判定**：哪些必须修、哪些可选、哪些可忽略
   - thorough 档另有 `angleReports`（两个窄角度 finder 原文）与 `sweepReport`（补漏 pass 原文）——**machineOk 为 true 时**它们的 findings 已并进 `findings` 数组，原文供你核对出处，不必单独逐条再审；`machineOk: false`（或 `droppedFindings` 里对应源非零）的 pass 其发现没进数组，只在 prose 里且已送 refuter——按 refuter 报告里 `index: null` 的判决复核；若该轮 refuter 失败（`refutation`/`sweepRefutation` 的 `ok: false`），**必须人工逐条复审该 pass 原文**，不能当"没有发现"。`angleReports[i].ok: false`（被请求的角度 pass 自己没跑成，例如供应商拒答，`report` 里是原因）⇒ **这个角度这一轮没人审过**，不能当"没有发现"：Step 3 写明哪个角度没跑、原因，再按这个角度自己看一遍 diff，或换模型重跑。宿主管线遇到它同样置 dropped、不许机械关闸（`gate-host.ts` `auxiliaryReviewGaps`）。

2. 写 `<projectPath>/AUDIT.md`（每次覆盖，同一 sha 的多次 review 视为迭代；AUDIT.md 是有意 tracked 的 audit log，下面 Step 4 会 commit 它）。**Auto-Run 使用精简记录**：保留 Meta（SHA、item/group id、轮次）、`## 主 Claude 最终判定` 下的当前根因/修复与实际命令结果、finding 处置、仍有效的既有裁定即可。后续 pass 只改发生变化的内容，不重复生成空栏目。完整 reviewer 报告只在下方 `## Codex Reviewer 报告` 保留一份，不把原文重复到判定区或其他文档；已有报告在下一轮被当前报告替换，历史由 git 保留。PLAN 只维护当前任务块的 `Item:`/`Items:`、Acceptance 勾选与 `Verify:`，不把同段证据抄到 STATUS/STEP/VERIFY，也不轮转历史账本。以下完整格式用于普通手工 review：

```md
# AUDIT.md

## Meta
- Top SHA: <abc1234>
- Review #: <N>
- Generated: <ISO ts —— 必须取自 `date -u +%Y-%m-%dT%H:%M:%SZ` 的真实当前时间，不许凭印象手写（出现过写成 8 小时后未来时间的笔误）>
- Reviewer: <reviewerModel> / <reviewerEffort>
- Depth: <quick | standard | thorough>（standard/thorough 附一句 refuter 概况，如 "refuter: 5 CONFIRMED / 1 REFUTED"；加了 `--angle=security` 时写「+ security 角度」）
- Common bugs: <commonBugs.path>（<chars> 字符）—— 只在给了 `--common-bugs` 时写这一行；被跳过时写「跳过：<commonBugsSkipped>」
- Diff: <filesChanged> files, +<linesAdded> / -<linesRemoved>
- Timings: total <totalMs/1000 取整> s · primary <s> s · angle:<label> <s> s · refuter <s> s · sweep <s> s —— 照 cli 输出的 `timings` 抄，只列真起了的 pass；run-ledger 按 `total <n> s` 读
- 主审范围: 未 push commit + 未提交改动全量 (staged/unstaged/untracked)

## 主 Claude 最终判定

<2-4 sentences overall verdict>

**Pre-flight 整合**
- <reviewer 提出的 untracked 候选汇总；如 reviewer"通过"则写"Pre-flight 通过，无候选 untracked"。候选格式：`` `<path>` — 建议 `git add` 的理由 ``>

**认可 / 必修**
- ...

**存疑 / 推翻 / 待商榷**
- ...

**可选 / nit**
- ...

## Codex Reviewer 报告
<原文（含原文的 ## Pre-flight: untracked candidates section）>

## Refuter 报告（standard/thorough 档；refutation.ok 时附）
<refutation.report 原文；thorough 档再依次附 angleReports 各原文与 sweepReport>
```

3. 频道回复（短，不要刷屏）：

```
review 完毕（sha <abc1234>，第 <N> 次，depth <档位>）：
- reviewer 提了 X 个 issue；refuter 判定 C 条 CONFIRMED / P 条 PLAUSIBLE / R 条 REFUTED（有 UNVERIFIED 再加 "U 条 UNVERIFIED（refuter 未判成）"；quick 档略去此行）
- 我复核后认可必修：Z 个（驳回 / 降级 W 个）
- Pre-flight: V 个 untracked 候选建议 `git add`（或一句"通过"）
- 我的判定：<一句话>

AUDIT.md 已 commit 到本地，**未 push** — 你看完报告决定下一步。如果 verdict 是 ready 直接 `git push` 即可（会把 audit commit + 你之前的 unpushed code commits 一起推上去）；否则建议先修完再 push。

详情：文末 genkiai-attach 块 {"paths":["AUDIT.md"]}（GenkiAI Studio 席位的文件通道；`[send_file:]` 是历史写法，Studio 会折算成同一通道但根外绝对路径会被拒）
```

### Step 4 — Commit AUDIT.md（audit log）

把 AUDIT.md 单独 commit 进 git，git history 留下每次审查的痕迹。两个硬约束：

1. **必须用 pathspec commit，不能裸 `git commit`** —— review 主审对象就是 staged diff，进 Step 4 时用户代码改动已在 git index 里，裸 commit 会把"用户代码 + AUDIT.md"一锅端进同一个 commit，绕过"用户认可后另行 commit"的门
2. **不要自动 `git push`** —— review 主审范围还包含「未 push commit」(SKILL.md Step 1 主审定义)，意味着 user 的 branch history 里可能有 unpushed code commits 正是这次审的对象。如果在 Step 4 自动 push，会把那些 unpushed code commits 跟 audit commit 一起推到远端 —— 即使 verdict 是 fix-then-commit / do-not-commit，push 也已经发生了，pre-push gate 被绕过。让 user 看完 AUDIT.md 报告后自己决定 push 时机

```bash
cd <projectPath>
git add AUDIT.md
# Greenfield / 标准路径 — pathspec 只 commit AUDIT.md，不动 user 已 staged 的代码：
git commit -m "audit @ <topSha-short> (#<N>): <one-line verdict>" -- AUDIT.md

# Legacy rename 路径（Step 3 做过 `git mv REVIEW.md AUDIT.md`）— 两个 pathspec 都要列上，
# git 在 commit 里把这俩 staging change 识别成一次 rename：
# git commit -m "audit @ <sha-short> (#<N>, renamed REVIEW.md→AUDIT.md): <verdict>" -- REVIEW.md AUDIT.md

# Do NOT git push — see hard约束 #2 above. User pushes when they're done.
```

commit message 模板（一行短句，英中混合 OK）。对话席直改批（没有队列项）把批名和轮次写进标题：`audit @ <sha> (#N): <批名> review#<K> <档位>，<去重后 finding 数> 条 … refuter <C> CONFIRMED / <P> PLAUSIBLE / <R> REFUTED`——run-ledger 按批名与 `#N` 把同一批的 audit 连成链、从标题读 finding 与判决数（2026-10-20）：
- `audit @ 3e375d5 (#1): 4 must-fix, 7 optional`
- `audit @ 6b72e959 (#9): T321 担保凭证批 review#1 thorough + security angle，6 条（去重 5）refuter 5 CONFIRMED / 1 PLAUSIBLE，全部必修`
- `audit @ a1b2c3d (#2): reviewer 2 issue, 复核后 0 must-fix, ready to ship`
- `audit @ INITIAL (#1): empty repo, just scaffolding present`
- `audit @ 7c9e2f1 (#1, renamed REVIEW.md→AUDIT.md): 0 must-fix, ready to commit`

这样 git log 上 audit commit 跟代码 commit 交错排列，能直接 grep `^audit @`  看到每个 sha 上的审查结论。pathspec 同时保证了 audit commit 永远只含 AUDIT.md（+ legacy rename 时的 REVIEW.md 删除），不会把 user 还在 staged 的代码改动稀里糊涂带走。

## review 之后：按 audit 修复时维护当前记录

review skill 本身只产报告；用户授权修复后，在 AUDIT.md 的对应 finding 下更新修复和实际验证结果，既有 PLAN 任务只更新受影响的验收勾选/Verify。Auto-Run 每个 item/group 复用这份记录，不另写每阶段的 STATUS/STEP/VERIFY 流水账，不轮转历史任务块。

修复若改变现行需求、接口或架构承诺，更新相应 DESIGN.md/ARCHITECTURE.md 条款；若改变项目阶段、阻塞或发布验证结论，只修正相应 STATUS.md/VERIFY.md 声明。规范承诺必须准确，但无需给同一件小修复另建多份记录。AUDIT.md 仍按 Step 4 单独 pathspec commit，不混入用户 staged 代码；代码提交遵循当前授权。

### 对话席修复后的再审（2026-10-20 Ethan 拍板）

只管没有显式 mode / baseSha 的交互路径。Auto-Run 宿主管线按 client/ARCHITECTURE.md「闸的收敛规则」走，不读这一段。一轮 review 的 finding 修完之后，下一轮由修复 diff 决定，不再每次都审到 0：

- **修复只改文档**（修复 diff 里全部文件是 `.md` / `.txt`）⇒ 不起下一轮。处置写进 AUDIT.md 对应 finding 下，按 Step 4 commit。
- **修复碰了代码**（含冒烟、脚本、配置）⇒ 只审修复 diff 一轮：prefetch 加 `--since <上一轮 audit commit 的 sha>`（已提交与未提交的修复都在范围里），`--depth=quick`（一次 reviewer，不起 refuter；finding 没有 verdict，Step 3 由你自己复核）。
- **这一轮报了 major** ⇒ 修完再审一轮修复 diff，这一轮用 standard。
- **这一轮只剩 minor** ⇒ 顺手能修的修掉，修复若又碰了代码就再来一轮 quick；不修的照 Auto-Run 的格式写进 AUDIT.md `## Carry-over`（`- [minor · review #N @ sha8 · 日期] 标题 — file:line — reviewer: … — refuter: …`），不起轮。
- **这一轮 0 finding** ⇒ 收尾。

第 1 轮的档位仍按上文「档位选择」。依据是 10-19 到 10-20 的四批直改：代码修复的再审两次抓到上一轮修复带进来的 minor（七条 bug 批 review#2 → review#3），文档修复的再审（T321 review#3）只花了时间、没有发现，而后续轮的 refuter 一条都没否过。

## 进阶：post-ship sanity check (range mode)

**适用场景**——代码已经 push 出去了，但还想再 review 一遍：
- 大 phase ship 完想做最终回头看（dao 项目 14 轮 review 后的 post-ship sanity 就是这个）
- 半夜紧急 hotfix push 完，第二天清醒后再审一次
- 别人 / 早期 self push 的 commit 想 review
- 长 review session 上下文里担心 reviewer numb 了，换个 mode 再扫一遍

**和默认 staged mode 的区别**：

| | staged mode（默认） | range mode |
|---|---|---|
| 主审范围 | 未 push commit + 未提交改动全量 | 任意 `<base>..<head>` commit 范围 |
| 用途 | pre-commit gate（"该不该 commit"） | post-ship sanity（"ship 决策对不对"） |
| reviewer verdict 词汇 | `ready to commit` / `fix-then-commit` / `do-not-commit` | `ship sound` / `follow-up fix` / `hotfix needed` / `rollback` |
| 工作树要求 | 不要求干净 | 不要求干净（不依赖 reset） |

### 调用流程

Step 1 按钮文案稍调（标明 post-ship）：

```
要对当前项目执行 post-ship sanity review 吗？

range: <base>..<head>
（rangeBase = <baseSha>, rangeHead = <headSha>）
已 push 的 commit 范围 — 不动工作树

独立 reviewer 跑。
```

Step 2 命令改成（加 `--range` arg）：

```bash
node <skillsDir>/review/prefetch.mjs <absoluteProjectPath> \
  --range <base>..<head> \
  | node <skillsDir>/review/cli.mjs <absoluteProjectPath>
```

range 形式约束：
- 必须用 `..`（单个点对点），不能用 `...`（symmetric diff，语义不同；prefetch.mjs 会拒绝）
- 端点可以是任何 git revspec：sha / 分支名 / `origin/main~1` / 等
- 常用形式：
  - `origin/main~1..origin/main` — 最后 1 个已 push commit
  - `origin/main~3..origin/main` — 最后 3 个已 push commit 一起审
  - `<sha>~1..<sha>` — 某个具体 commit
  - `<phase-start-sha>^..origin/main` — 整段 phase 一起审（dao 用法）

Step 3 AUDIT.md Meta 段的"主审范围"行改写为：

```
- 主审范围: post-ship sanity, range <base>..<head> (已 push commit; 工作树未动)
- rangeBase: <baseSha>  rangeHead: <headSha>
```

Step 4 commit message 加 `post-ship sanity` 标记，verdict 用 range mode 词汇：

- `audit @ <head-short> (#<N>, post-ship sanity): <verdict>`

例如：
- `audit @ 5eb19d8 (#14, post-ship sanity): 0 major, ship sound`
- `audit @ a1b2c3d (#2, post-ship sanity): 1 follow-up fix, no hotfix`
- `audit @ deadbee (#3, post-ship sanity): hotfix needed — <bug>`

### 重要约束

- range mode 不阻止 reviewer 提 issue，但 ship 已经发生了——**fix 不修改已 push 的 commit**，而是 commit 一个新的 follow-up / hotfix push 上去
- range mode 的 session 仍然按 `projectPath` 绑定（跟 staged mode 共用同一个 独立 reviewer session），同一项目无论 staged mode 还是 range mode 都享有 reviewer 记忆的连续性；要换 fresh 视角在 Step 1 选「全新 review」即可
- **不要**对自己 5 分钟前 ship 的代码立刻跑 post-ship sanity——刚 ship 的代码你自己脑里的 mental model 跟 reviewer 一样新，更可能强化误判而不是发现盲点。post-ship sanity 的价值在于"距离感"：phase 收尾、一段时间过后、或换 commit 范围切角度

## 评测集与打分（`evals/`）

reviewer 的 prompt、工具、传输或模型一改，要能说清它是变好还是变坏，而不是凭一两次 review 的印象。`evals/` 从本仓 git 历史切 case，在只读快照上跑与宿主闸同一条 `prefetch | cli` 管线打分。

**三类 case**（`evals/cases.json`，入库；每条只存 `{ id, kind, sha, baseSha, expected: [{ title, file }], label, source }`）：
- `recall` —— audit 判定段「认可 / 必修」里被采纳的 reviewer 条目：引用的文件在 `baseSha..sha` 里、这一轮 reviewer 报告也报过它、reviewer 引用的原文在 sha 上找得到（审的就是这份代码）、之后有 commit 动过它。问的是：同一范围里 reviewer 还报不报得出来。
- `clean` —— reviewer 0 finding、判定 0 必修的 audit，sha 在 HEAD / origin/main 上，范围里至少一个非文档文件，且之后没有任何 `fix(` 提交 blame 回这个范围，也没有 missed 证据落在它身上（同一 `baseSha..sha` 已成 missed case，或范围里含 `CAUGHT_BY_LAYER: review` 根因的引入 commit——在取最新 60 条之前剔掉）。reviewer 在这里报的每一条都算误报。
- `missed` —— reviewer 当时没报、后来证明是 bug 的，按 audit 合并成一个 case：`fix(` 提交删改的代码行在 fix^ 上 `git blame` 回引入它的 commit，覆盖那个 commit、sha 早于 fix 的 audit 没在该文件报过任何条目；判定段里主 Claude 自己补的必修条目；AUDIT.md 根因节带 `- CAUGHT_BY_LAYER: review` 的 bugfind（根因的 file:line 再 blame 一次找引入 commit）。
- 被审的 sha：轮次标题 `audit @ <sha> (#N…)` 取标题的 sha（Meta 常是上一轮留下没改的），grade / 关闸 / 收尾 / 记录类标题（标题的 sha 是写记录时的 HEAD）取 Meta 的 Top SHA；首选解析不了才退到另一个，Meta 的 Top SHA 对不上被审 sha 时它写的基线也不信；宿主机械写的 audit（标题含 `host all-green` / `host minor-only`）的 Meta 与判定段是原样继承的上一份，只认标题的 sha 和它自己这一轮的 reviewer 报告，继承的必修不当这一轮的 expected。
- 近似与阈值写在 `evals/build.mjs` 文件头：blame 只追删改的旧行；fix 一次删超过 80 行代码当重构、不进 missed（clean 的污染判定仍算它）；引入到修复超过 21 天不进 missed；冒烟 / 测试文件不进 missed；范围超过 120 个文件或 12k 行不成 case；审的是「sha 之上没提交的工作树」的 audit 不出 recall；每类取最新 60 条。`missed` 的 fix 追责带噪声（功能性的 `fix(` 也会被追成漏报），看 `caseHitRate` 比看条数稳。

**命令**：

```bash
# 切 case（只读 git、不调模型，本仓约 2 分钟）；--out 缺省写 evals/cases.json
node <skillsDir>/review/evals/build.mjs <repoPath> [--out <cases.json>] [--since YYYY-MM-DD]
# 打分（每个 case 一次完整 review，standard 档约 10–20 分钟；30 条 × 3 并发 ≈ 2 小时）
node <skillsDir>/review/evals/score.mjs <repoPath> --sample 30 [--depth quick|standard|thorough] [--kind recall|clean|missed] [--concurrency 3] [--angle=security] [--common-bugs=<path>]
# 只验接线：建快照、跑 prefetch、拼命令，不起 cli、不写 last-run.json
node <skillsDir>/review/evals/score.mjs <repoPath> --dry-run --sample 2
```

`score.mjs` 的每个 case：一个借主仓对象库（`objects/info/alternates`）的空仓 `checkout --detach <sha>` 当快照——不用 `git worktree`：主仓 `.git` 里不登记任何东西，快照里也没有指向未来的 ref / reflog，reviewer 跑 `git log` 看不到后来的 fix；然后 `prefetch.mjs <快照> --since <baseSha>` 的输出喂给 `cli.mjs <快照> --depth=<d>`（与 `gate-host.ts` 同一条链）。cli 的会话表落在每个 case 自己的 `GENKIAI_ROOT`（真实 `data/review-sessions.json` 不碰），快照跑完即删。快照里没有 `node_modules`：reviewer 只做静态审查，各版本同一口径。模型 / effort 不在这里选：`--model=` / `--effort=` / `--angle=` / `--common-bugs=` 原样转交，不给就是 cli 自己的口径（席位环境的项目 Review 行 → 模型目录缺省）。抽样是确定的（`--seed`，每类按 id 的哈希排序、三类轮流取），同一份 cases.json 上不同版本的分可比。记分：recall / missed 的 expected 与 findings 按文件一对一配对（同文件多条时取标题最近的那条；`titleSim` 只记录、不卡命中），给 `rate` 与 `caseHitRate`；clean 记误报条数与 major 以上条数；REFUTED 的按宿主口径不算 finding；管线失败记 `errors`、不进分母——传输成功但 primary 机器块坏 / primary 有丢弃条目（`primaryMachineOk !== true` 或 `droppedFindings.primary` 不为 0）记 `error: "machine_block_damaged"`、覆盖不完整记 `error: "coverage_incomplete"`、角度 / sweep 机器块坏或有丢弃、被请求的角度 pass 自己没跑成（`angleReports[i].ok:false`）、refuter 没跑成 / 没吐判决、standard / thorough 有 finding 却没投票（与宿主 `gate-host.ts` 的 `auxiliaryReviewGaps` 同口径，宿主据此不许机械关闸）记 `error: "auxiliary_damaged"`，同样是 error，绝不按 0 finding 记分。结果写 `evals/last-run.json`：`{ at, provider, model, effort, depth, sample, cases, scores, reviewHash }`（跑的途中 reviewer 文件被改 ⇒ `reviewHash: null`）。抽中的 case 一条都没记上分（全是 error，`all_cases_errored`），或出错的超过抽样的 20%（`MAX_ERRORED_SHARE`，`too_many_cases_errored`；新鲜度守卫同样按它判红）⇒ 退出 1、**不覆盖**已有的 `last-run.json`，这次的记录写到旁边的 `last-run.failed.json` 供诊断（下一次记上分时删掉）。

被切 / 被打分的仓库不可信：`build.mjs` 与 `score.mjs` 的 git 子进程用同一份加固（`safeGitArgs` + `GIT_SAFE_ENV`：不读全局 / 系统配置，不起 textconv / 外部 diff / fsmonitor / 签名程序，`--no-lazy-fetch` + `GIT_NO_LAZY_FETCH=1` 不懒取，要 git ≥ 2.45）；历史缺对象（部分克隆）不取也不凑合：`build.mjs` 退出 1、不写 cases.json，`score.mjs` 退出 2、不起 reviewer。

**规则**：任何改动 reviewer 的 prompt、工具、传输或模型选择（`review/cli.mjs`、`context.mjs`、`prefetch.mjs`、`claude-runner.mjs`、`gemini-runner.mjs`，或换 Review 行的模型）都要重跑 `score.mjs --sample 30`，并把三类分数连同 provider / 模型 / effort / depth 记进当次 AUDIT.md。`reviewHash` = 这五个文件内容的 sha256（`evals/review-hash.mjs`）；`smoke:review-evals-fresh` 拿活文件对照 `last-run.json`，对不上、文件缺、是 dry-run 记录或一条记上分的 case 都没有即红（换模型不改文件，靠这条规矩）。`smoke:review-evals-build` 用合成仓守切分、快照与记分。

## 边界与禁止

- **不要绕过 cli.mjs** 自己 grep diff 然后凭印象评论。你的工作只有"启动 独立 reviewer + 复核判定 + 写 AUDIT.md"。
- **不要把 cli.mjs 的 JSON 整体贴给用户** —— 它包含完整的 独立 reviewer 报告，太长。
- **不要修改任何项目源码** —— review 只产报告。修与不修由用户决定（如果用户后续说"按 review 修一下"，那是新的一次对话，你正常进入修复模式）。
- **session 表 (`data/review-sessions.json`) 的写入全部由 cli.mjs 管**（含删除）。主 claude（你）只允许一种轻接触：Step 1 用 Read 读它判断本项目有无 reviewer 历史 (用来决定 ask_user options 形状)。删 entry 走 cli.mjs `--fresh`（同一套加固 load/save），**不要再用 node -e 直接写 store 文件**。**其他读写一律不要碰**——不要修字段值、不要清空整个文件、不要给别的项目改 entry、不要在 Step 2 之后再读它。
