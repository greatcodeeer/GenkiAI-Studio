# Bug Finder

让一个独立分析器（跑在本项目 **Review 行**的模型上：目录里的任何模型，Claude、Codex、Gemini 或自建端点；read-only）从整个代码库的高度，把一个 bug **症状**追到**真实根因**——症状→根因 why-chain、多候选逐个验证、反表面归因、治标 vs 治本。只定位根因、**不动手改代码**；结果走 /tmp 接水桶回到你（主 claude）手里，你复核后在频道讲给用户，并落进 AUDIT.md 留痕。

与 review 的区别：review 是 diff-scoped 的 pre-commit 质量门（审"这次改动有没有问题"）；bugfinder 是 symptom-driven 的根因分析（挖"这个 bug 的真实原因是什么"）。两者共用独立分析 + 复核判定 + AUDIT.md 的工程链路，但输入和 prompt 完全不同。

> **路径口径（T256）**：`<skillsDir>` = 本 SKILL.md 所在目录的上一级（skills 根），`<genkiaiRoot>` =
> `<skillsDir>` 的上一级。**不要把母舰绝对路径写进命令**：母舰上 `<genkiaiRoot>` 是本仓仓根，租户 Space
> 上是数据卷上的播种根（如 `/mnt/genkiai-tenant`）；`cli.mjs` 的 store 根用同一条规则解析，两边永远一致。
> 租户机上以单元身份跑时 Studio 注入 `GENKIAI_ROOT=<租户根>/units/<单元>`（租户根 `data/` 席位写不进）—— 引擎提示词里给的
> 绝对路径已按它取值，照读即可（2026-09-26 决议 48 附）。

## 何时调用

**只在 dev / project / 问答配置 / GenkiAI 主项目频道使用**（有代码库可挖的频道）。

**触发条件（语义判定，不是关键字匹配）**：

判定准则——用户的**期待产出**是"把一个 bug 的真实根因挖出来（而不是表面修一下）"吗？
- 是 → 走本 skill
- 不是 → 不走

**应该触发**（用户想深挖根因）：
- "用 bugfinder 看看" / "让 bugfinder 挖一下"
- "这个 bug 真正的原因是什么"、"别治标，找治本"、"从更深的层次看看为什么"
- "你刚才的根因判断对吗，独立挖一遍"、"这个报错的根源在哪"
- 解决问题陷入僵局、表面解释存疑、想要一个不被锚定的独立深挖

**不该触发**（这些不是 bugfinder）：
- "修一下这个 bug" / "把它改好"——这是修复任务（bugfinder 只定位不修）
- "解释这段代码" / "这个函数干嘛的"——这是讲解
- "运行测试" / "看看日志"——信息查询
- 想审未提交改动有没有问题——那是 review skill

模糊时倾向触发——Step 1 还会弹按钮二次确认，误触发用户按一下「取消」就行。

碰到符合触发条件的语义时立刻进入下方流程。**不要**绕过 skill 自己凭印象下根因结论——独立分析器深挖 + 你复核判定才是这套 skill 的价值（避免你自己的锚定偏见），自己代挖 = 把它废了。

## 执行流程（严格按顺序）

### Step 1 — 收集症状 + ask_user 卡片确认

先从当前对话上下文**提炼症状和线索**（你正在解决的问题就是输入源）：
- **症状（symptom，必填）**：bug 的现象 / 报错 / 异常行为，1-3 句说清楚
- **线索（clues，可选）**：已知的报错全文、复现步骤、可疑模块 / 文件、相关日志、你已经试过/排除的方向

如果当前上下文不足以说清症状（比如用户只丢了一句"用 bugfinder 看看"但没有具体 bug），先用 `mcp__genkiai-ask-user__ask_user` 问清楚再继续（Auto-Run 里回复只进只读的 task Logs，回复正文里的问句没人能回），别硬塞空症状。

再读 session 表看本项目有无 hunt 历史：

`Read `<genkiaiRoot>/data/bugfinder-sessions.json`` — 顶层 key 有 `<absoluteProjectPath>` **且** value 满足 schema shape（`huntCount` 是 number + `codexSessionId` 是 string 或 null）才算「有历史」。其他情况（文件不存在 / 解析失败 / 内容是 `{}` / value 不是该 shape）一律按「无历史」处理。这里的 shape check 必须与 cli.mjs 的 isValidEntry guard 严格对齐。

调 `mcp__genkiai-ask-user__ask_user`：

历史计数不等于可续接会话：只有合法 entry 的 `hunterModel` 等于本项目当前 Review 行的模型（席位环境变量 `GENKIAI_REVIEW_MODEL`），`hunterProvider` 也相同，且该 provider 的会话 ID（Codex 看 `codexSessionId`，Claude 与自建端点看 `claudeSessionId`，Gemini 看 `geminiSessionId`）是非空字符串，才提供「继续 hunt」。自建端点的模型还认端点（表里的 `hunterEndpoint` 是端点地址的哈希）：管理员把模型挪到另一个端点后 CLI 自己全新，不续旧端点的会话。没记 `hunterModel` 的旧 entry、模型换过、或 ID 为 null / 空串时，说明「已有深挖记录，但没有可续接的会话」，只提供「全新 hunt / 取消」，不能承诺保留上轮记忆。

- 无历史（项目第一次 hunt）
  - `question`: `要对这个 bug 跑一遍 bugfinder 深挖根因吗？\n\n症状：<一句话症状>\n线索：<有几条线索 / 无>\n\n独立分析器（本项目 Review 行的模型，read-only）会从整个项目高度追症状→根因，只定位不改代码。`
  - `options`: `["开挖", "取消"]`

- 有历史但无可续接 ID
  - `question`: `已有深挖记录（累计 #<huntCount> 次），但没有可续接的会话。本次需从全新会话追查根因。`
  - `options`: `["全新 hunt", "取消"]`

- 有可续接会话（合法 entry、`hunterModel` 等于当前 Review 行模型、对应会话 ID 非空）
  - `question`: `要对这个 bug 跑 bugfinder 吗？\n\n症状：<一句话症状>\n线索：<...>\n\n本项目已有 hunt session（累计 #<huntCount> 次）。\n - 继续 hunt：分析器带上轮深挖的上下文（适合同一个 bug 连续多轮往深挖）\n - 全新 hunt：开 fresh session，分析器重新打量（适合换 bug / 怀疑上轮被带偏）\n\nReview 行模型，read-only，只定位不改代码。`
  - `options`: `["继续 hunt", "全新 hunt", "取消"]`

#### choice 处理
- 「取消」→ 回复「好的，取消了」并停止
- 「开挖」/「继续 hunt」→ 直接进入 Step 2，不动 session 表（cli.mjs 自然 resume 现有 entry，或在无 entry 时开 fresh）
- 「全新 hunt」→ **先**调 cli.mjs `--fresh` 删掉本项目 entry，**再**进入 Step 2：
  ```bash
  node <skillsDir>/bugfinder/cli.mjs <absoluteProjectPath> --fresh
  ```
  `--fresh` 不读 stdin、不跑分析器、不读模型目录，只用 cli.mjs 同一套加固的 loadStore/saveStore 删掉当前 projectPath 的 entry（撞损坏 store 会隔离而非覆盖），输出 `{ ok:true, action:"fresh", hadEntry }`。**不要再用 node -e 直接写 store**——那条路径把 parse 失败 collapse 成 `{}` + 非原子整文件写，正是 store 加固要堵的整表蒸发窗口。

### Step 2 — 构造输入，跑 cli.mjs（/tmp 接水桶）

把症状 + 线索写成 JSON 喂给 cli.mjs，结果接到 /tmp 临时文件（**不落项目**）。

1. 用 Write 把输入写到 `/tmp/bugfinder-in.json`：
   ```json
   { "symptom": "<症状，必填>", "clues": "<线索，可空字符串>" }
   ```
2. 跑流水线（stdout JSON 接到 /tmp，避免几 KB 报告刷屏）：
   ```bash
   node <skillsDir>/bugfinder/cli.mjs <absoluteProjectPath> \
     < /tmp/bugfinder-in.json > /tmp/bugfinder-out.json
   ```
3. `Read /tmp/bugfinder-out.json` 拿结果。

`cli.mjs` 做的事：读 stdin 的 {symptom,clues} + 项目 docs（PLAN/DESIGN 定向用，无 PLAN 时回退 STEP）→ 拼深挖 prompt（why-chain / 多候选验证 / 反表面归因 + 反自相矛盾 / 治标治本 / **每个承重链节配可证伪验证配方** / Calibration）→ 按 Review 行的 provider spawn 分析器（Codex `exec --json`；Claude 与自建端点 `claude -p`，自建端点的地址与 key 来自席位环境的 `GENKIAI_REVIEW_BASE_URL` / `GENKIAI_REVIEW_AUTH_TOKEN`；Gemini 是 Antigravity CLI `agy` 的无头模式，以 `GENKIAI_AGY_HOME` 为 HOME；模型 / effort 取 `--model= / --effort=` > 席位环境 `GENKIAI_REVIEW_MODEL / GENKIAI_REVIEW_EFFORT` > 目录 `defaults.review` / high；read-only，cwd=项目，分析器自己 rg/read/git blame/log 探索整个代码库）→ **默认再开一枪对抗 refuter**（fresh 无 session 的分析器，立场"这个根因是错的"，逐链节攻击 + 找被漏掉的替代根因，判 CONFIRMED/PLAUSIBLE/REFUTED；`--no-refute` 可跳过，连续快速迭代 hunt 时省一半 quota）→ 管 session（按 projectPath 绑，只在成功时持久化；refuter 永不进 session——hunt session 不该记得被攻击过，否则下轮会防御而不是挖掘）→ stdout 出 JSON。

stdout JSON（单行，**不要整段贴给用户**，太长）：

主查与 refuter 均通过原生传输（Codex JSONL / Claude JSON / agy stream-json）+ stdin 运行并显式只读。主查的会话 ID 来自本次 `thread.started`（Claude：`--session-id` 的回显；agy：结果里的 `conversation_id`），不扫描 rollout 或 SQLite。Gemini 分析器只读得到项目目录，没有 shell（`git log` / `git blame` 做不了）、不能联网。读文件用 `agy` 的 `read_file`；目录列表、按文件名找、按内容找（字面匹配）由跑手代答：分析器在回复末尾提 `<lookups>` 块，跑手在自己进程里只读地查（Gemini 账号自己的状态目录不列、不读），再续接同一条会话把结果带回去，一趟最多 12 轮、每轮多起一次 `agy`。被杀掉的 pass 留在账号家目录里的会话，由下一趟 Gemini pass 按账号家目录里的 `.genkiai-review-conversations/` 清掉。报告里会写明做不了的检查。必须具备匹配的非空 ID、成功终态和非空报告才保存 ID / 推进 huntCount；传输失败、无 ID、续接 ID 不符、失败或缺失终态均保留原会话表。refuter 使用临时会话，永不覆盖主查 ID。旧 null ID 不能追溯恢复记忆。
```json
{
  "ok": true,
  "hunterProvider": "codex",
  "hunterModel": "<Review 行的模型 id>",
  "hunterEffort": "<Review 行的 effort>",
  "isFirstHunt": true,
  "huntCount": 1,
  "sessionResumed": false,
  "rootCause": "<分析器根因分析全文>",
  "confidence": "confirmed",
  "recipes": [{ "claim": "<链节>", "cmd": "<只读命令>", "expected": "<确认输出>", "refutedBy": "<反证输出>" }],
  "recipesDropped": 0,
  "refutation": { "ok": true, "verdict": "CONFIRMED", "weakestLink": "...", "counterEvidence": "", "alternativeCause": "", "report": "<refuter 原文>" },
  "codexError": null,
  "codexAutoFresh": false,
  "sessionPersisted": true,
  "storeError": null
}
```

- `ok: false` → 把 `codexError ?? error` 告诉用户并停止，不进 Step 3（早期失败如 invalid path / empty symptom / invalid JSON / missing stdin 走 `error` 字段，分析器跑失败走 `codexError`，每种 provider 同一个字段名）。
- `ok: false` 且 `codexError` 含 `could not be refreshed`，本席位的 `CODEX_HOME` 又在单元目录下（路径含 `/units/gk-`）→ 过期的是本项目单元里的 Codex 登录副本，不一定是 Studio 的 Codex 账号。副本不能自己刷新，只在本项目的席位启动时由宿主重写。不要让用户重新登录，不要自己改写 `auth.json`，也不要在本轮反复重试。告诉用户副本已过期，请他再发一条消息重新触发。新一轮仍报同一个错，才请用户在 Studio 里重新登录 Codex。
- `ok: false` 且 `error` 是 `invalid_hunt_model_or_effort` / `model_catalog_unreadable` → 模型没解析出来（席位环境没带 Review 行、目录里没有这个模型、effort 不在这个模型的档位里、目录读不到）：把结果里的 `model / effort / catalogPath`（有 `detail` 时连同它）告诉用户并停止，**不要自己猜一个模型重跑**。
- `ok: false` 且 `error` 是 `review_transport_missing` → Review 行是自建端点的模型，席位环境里却没有它的端点地址（环境里的端点属于 `GENKIAI_REVIEW_MODEL`；用 `--model=` 换成另一个自建模型也是这个结果，`detail` 会写明）：告诉用户并停止。
- `ok: false` 且 `codexError` 是 `Gemini review needs a signed-in Gemini account on this host.` → Review 行是 Gemini 模型，这台机器上没有登录的 Gemini 账号：请用户在 Subscription 里登录 Gemini，或给 Review 行换模型。`codexError` 以 `The project contains` 开头、或以 `The folder` 开头并含 `is covered by` → 项目（或这一趟挂上的临时目录的上级目录）的 `.agents/` 一类目录里有 `agy` 会直接执行的 hooks / MCP / plugins，Gemini 分析器不起：把那个路径告诉用户，请他移走或换模型。`codexError` 以 `Other users of this host can write to` 开头、或以 `The folder` 开头并含 `which other users of this host can write to` → 项目或挂上的目录往上有一层是别的用户写得了的（别人随时能往里放一份定制），同样不起：请用户给 Review 行换模型，或把项目挪到别人写不了的目录。`codexError` 以 `The global configuration folder` 开头 → Gemini 家目录的全局定制目录清不掉：把那个路径告诉用户。`codexError` 以 `The Gemini account home` 开头 → 项目目录里含着 Gemini 账号的家目录，同样不起：请用户换目录或换模型。
- `sessionResumed: false` 而用户选的是「继续 hunt」→ 本轮没带上轮记忆（Review 行的模型换过、或旧 entry 没记模型），Step 3 如实标注。
- `sessionPersisted: false`（+ `storeError` 非空）→ 这一轮**跑成了、报告有效**，但 session 表没写进去（如状态根不可写）：
  结论照用，只是下一轮不会带着本轮记忆（等价于 fresh）。`ok:true` 时它是「本轮有没有记账」的唯一机器可读事实，不要从 `storeError` 的有无反推。
- `codexAutoFresh: true` → 分析器 resume 撞上下文溢出（Gemini 还有一种：存着的会话在当前在用的账号下找不到）、已自动 fresh 重跑出结果（不是失败，但 Step 3 要标注"本轮重开了 session，丢了跨轮记忆"）。
- `recipes`/`confidence` 为 null = 分析器没吐机器块（旧格式回复）**或 recipes 全部条目结构非法**，rootCause 原文仍权威，Step 3 的实证环节退化为人工抽查。`recipesDropped` > 0 = 有配方条目因结构非法被丢弃（混合时合法条目保留在 `recipes`）——被丢配方的内容可能还在 rootCause 原文里，实证时如实标注并去原文补跑。合法配方 = `claim`/`cmd`/`expected` 三字段均为字符串（缺 `expected` 的配方"能跑不能判"，一样计入丢弃；`refutedBy` 可选）。
- `refutation.ok: false` = refuter 这一枪失败（不算整体失败，Step 3 注明"无独立对抗判定"即可）。
- `refutation.ok: true` 但 `verdict: null` + `parseError` = refuter 跑成了但机器块缺失、没给判定、或判定不在 CONFIRMED/PLAUSIBLE/REFUTED 枚举内（"UNKNOWN"/空串等一律拒收，parseError 会点名拒收值；小写等大小写变体会被归一化接受）——**不是"无异议"**，判定要从 `refutation.report` 原文里人工读出来；读不出来就按"无独立对抗判定"处理。

### Step 3 — 实证复核 + 对话呈现 + 落 AUDIT.md

这一步是你（主 claude）的工作。**复核 = 实证，不是再读一遍。**

1. **跑验证配方**（`recipes` 数组，这是本 skill 的第一道实证）：逐条执行 `cmd`（全部应为只读命令；发现任何会改状态的配方直接跳过并在 AUDIT 标注分析器违规），对照 `expected`/`refutedBy` 记录 ✅ 命中 / ❌ 反证 / ⚠️ 输出对不上。任何 ❌ 都意味着链条断了——对应链节降级，结论跟着降。`recipes` 为 null 时退化为对 rootCause 引用的 file:line 抽查 2-3 处。

2. **并入 refuter 判定**（`refutation`）：这是独立 fresh 分析器的对抗结论，不是自我打分。
   - `REFUTED` → 除非你查证后认为 refuter 错了（要写明为什么），否则本轮结论按 refuter 的 counterEvidence / alternativeCause 重述，并明确告诉用户"根因未坐实"
   - `PLAUSIBLE` → 把 weakestLink 列为待验证项，配方能覆盖就用配方结果定夺
   - `CONFIRMED` → 攻击失败 = 链条抗住了，可信度上调一档
   - `verdict: null` + `parseError` → 去 `refutation.report` 原文里人工读判定；读不出来按"无独立对抗判定"，可信度不得因 refuter 上调

3. **复核结论**——不是照单全收，你是第三道判断（配方实证 → refuter 对抗 → 你）：
   - **认可**：why-chain 完整、配方全 ✅、refuter 没打穿、你查证后认同的根因
   - **存疑 / 推翻**：配方出 ❌ / refuter REFUTED / 链条断了 / 表面归因或自相矛盾 → 驳回或降级，必要时指出漏挖的更深一层
   - **补充**：分析器没挖到、但你复核时发现的更深根因或遗漏的候选
   - 你的最终结论：确认的根因 + 治本方向

4. **对话呈现**：在频道把根因讲清楚——症状 → why-chain → 确认根因（附一句实证结果："N 条配方全部命中，refuter 攻击未破" / "配方 2 出反证，结论已降级"）→ 治标 vs 治本。简洁，别把分析器原文整段倒出来。Auto-Run 里这段只进只读的 task Logs：不以问句或「要我…吗」收尾；要人拍板、会改变本轮动作的事走 ask_user 卡片，其余记进 AUDIT.md。

5. **落 AUDIT.md**（和 review 共用这个 artifact，覆盖写，commit 标记 `bugfind`）。Auto-Run 只维护当前 item/group 的根因和证据，保留相关既有裁定；后续修复/review 在同一记录中更新变化，不新增阶段流水账或空栏目。明确症状的 scoped 路径按该阶段提示写简短根因、实证、治本方向即可；完整 hunt 才使用下方原始分析/反驳报告：

   ```md
   # AUDIT.md

   ## Meta
   - Top SHA: <git rev-parse --short HEAD，拿不到用 INITIAL>
   - Bugfind #: <huntCount>
   - Generated: <ISO ts —— 必须取自 `date -u +%Y-%m-%dT%H:%M:%SZ` 的真实当前时间，不许凭印象手写（出现过写成 8 小时后未来时间的笔误）>
   - Mode: bugfinder root-cause hunt (<hunterModel> <hunterEffort>, read-only, locate-only)
   - Symptom: <一句话症状>
   - 实证: <N 配方 ✅x/❌y/⚠️z · refuter <verdict>>（配方或 refuter 缺失时如实标注）

   ## 主 Claude 最终判定
   <复核结论：认可 / 存疑推翻 / 补充；你确认的根因 + 治本方向 + 待验证>

   ## 验证配方执行记录
   <逐条：claim → cmd → 实际输出要点 → ✅/❌/⚠️>

   ## 独立根因分析（<hunterModel>）
   <分析器 rootCause 原文（含 why-chain / 候选验证 / 治标治本 / 验证配方）>

   ## Refuter 攻击报告（refutation.ok 时附）
   <refutation.report 原文>
   ```

6. **Commit AUDIT.md**（pathspec，标记 bugfind，**不 push**）：
   ```bash
   cd <projectPath>
   git add AUDIT.md
   git commit -m "audit @ <topSha-short> (#<huntCount>, bugfind): <一句话根因>" -- AUDIT.md
   ```
   git log 上 review 的 `audit @ <sha> (#N): <verdict>` 和 bugfind 的 `audit @ <sha> (#N, bugfind): <root cause>` 交错留痕，`git grep '^audit @'` 都看得到，工程上下游在同一处看 findings + 根因。

## 边界与禁止

- **只定位不修**——bugfinder 的交付物只有"根因 + 治本方向"。改不改、怎么改由用户后续决定（用户说"按 bugfinder 修一下"是新的一次工作，那时你才进入修复模式）。
- **不要绕过 cli.mjs** 自己凭印象下根因结论——独立分析器深挖 + 你复核才是价值，绕过 = 废。
- **结果走 /tmp 接水桶**——`/tmp/bugfinder-in.json` / `/tmp/bugfinder-out.json` 是临时中转，不落项目、不进 git。项目里唯一落的是 AUDIT.md（有意 tracked 的 audit log）。
- **session 表（`data/bugfinder-sessions.json`）的写入全部由 cli.mjs 管**（含删除）。主 claude 只允许一种轻接触：Step 1 用 Read 判断有无历史。删 entry 走 cli.mjs `--fresh`（同一套加固 load/save），**不要再用 node -e 直接写 store 文件**。其他读写一律不碰。

## review 之后：按 bugfind 修复时维护当前记录

用户授权治本修复后，在当前 AUDIT.md 记录修复和实际命令结果；已有 PLAN 任务只维护 `Item:`/`Items:`、Acceptance 勾选与 `Verify:`，运行中的任务块留在 live PLAN 供宿主定位。Auto-Run 不另写 STATUS/STEP/VERIFY 阶段流水账，不轮转历史块。仅当需求、接口、架构或项目状态真有变化时，修正相应 DESIGN.md/ARCHITECTURE.md/STATUS.md 条款；既有发布验证声明被改变时才更新 VERIFY.md。
