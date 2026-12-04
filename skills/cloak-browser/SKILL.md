# CloakBrowser

用指纹浏览器驱动一个**远程真浏览器**（Chrome over CDP），底层是 CloakBrowser。默认出口是 CloakBrowser 主机自身的网络 / 公网 IP，直连目标站；需求明确要求代理时，用 `--proxy <url>` 走用户提供的代理。平台不提供代理 IP。三种用法：

- 一次性抓取（fetch）：开一个 URL → 渲染 JS → 返回正文 / HTML / JSON / 截图，抓完关闭浏览器进程。
- 声明式流程（flow）：一个进程跑完一条多步流程，出结构化每步报告 —— 适合可重复的 E2E 回归测试。
- 交互式逐步（open / step / close）：保持一个会话，每次调用做一个动作，状态（cookie / DOM / URL）跨调用延续 —— 适合探索式连续调试。

零额外依赖：直接用仓库已有的 `ws` + CDP 协议，不需要 Playwright / Puppeteer。

## 何时用哪种

- 只要那一页渲染后的内容（SPA / 反爬 / 截图）→ fetch。
- 要把一整条交互流程跑通并断言（dev 登录 → 选项 → 提交 → 等结果 → 断言），可重复 → flow。
- 要一步步驱动、每步看结果再决定下一步（不知道 DOM 长啥样、调试中）→ 交互式 open/step/close。
- 「查最新 / 调研 / 综合一个问题」→ 不要用这个，用 grok-search（Space 主机不带这只 skill ⇒ 用 CLI 内置 WebSearch + WebFetch）。
- 抓普通静态页、不在乎 IP/指纹 → 直接用 CLI 内置 WebFetch（更快）。

## 出口规则

- **默认直连**：出口是 CloakBrowser 主机自身网络 / 公网 IP。不要因为目标是公网、SPA、反爬站或要截图就自行加代理。
- **只有需求明确要求代理时才传 `--proxy <url>`**（fetch / flow / open 都支持）。形状：`http://`、`https://` 或 `socks5://[user[:password]@]host:port`，端口必填，账号密码里的特殊字符要百分号编码。代理由用户提供：平台没有代理 IP，也没有默认代理；用户没给地址就问用户要。
  - **代理地址可能带密码**：不要写进文件（flow 文件也不能带）、回复或日志。命令里优先用 shell 变量。CLI 的日志和报错只显示 `scheme://host:port`。
  - **失败不会退回直连**：代理连不上时报 `net::ERR_PROXY_CONNECTION_FAILED`。HTTP 代理拒绝账号密码时，报 `net::ERR_HTTP_RESPONSE_CODE_FAILURE`，或者页面的 HTTP 状态是 407。SOCKS5 代理拒绝账号密码时，报 `net::ERR_SOCKS_CONNECTION_FAILED`。出现这些情况都要告诉用户，不要去掉 `--proxy` 重试。
  - **`--proxy` 只在启动浏览器时生效**：Chrome 启动时就定了出口和账号。如果这个 `--id` 已经在运行，带 `--proxy` 的调用一律被拒绝，同一地址换账号也一样（代理服务常用用户名选国家或会话）。要先 `close --id X`，或者换一个 `--id`。`step` 沿用 `open` 的出口，不接受 `--proxy`；那只浏览器没了就重新 `open`。不带 `--proxy` 连走代理的浏览器同样被拒绝。不要从两个进程同时启动同一个 `--id`：这时无法核对账号，先到的账号生效。
  - **`lv-*` 浏览器也能走代理**：登录态照常恢复和保存，成员在 Live View 看到和接管的是同一只走代理的浏览器。如果它已经在运行，先 `close` 再 `open --proxy`。用完 `close`，下次打开就回到直连。
  - **两种代理都能选时，优先用 HTTP(S)**：HTTP(S) 代理的账号密码不发给后端。SOCKS5 的账号密码只能写进 Chrome 启动参数：能驱动这只浏览器的席位读得到它（自节点没有网关，节点上每个席位都读得到），它还会留在 cloak 容器日志里（关掉浏览器后也在，只有主机管理员读得到）。
  - **时区和语言不跟随代理出口**：它们不会自动换成代理所在地。
- 后端在哪由 env `CLOAK_HOST` / `CLOAK_PORT` 决定，席位环境已带好，**不要自己猜地址、不要硬编码 IP**。
  - **租户 Space 主机**：`CLOAK_HOST=127.0.0.1` 指向 Studio 的 **CDP 网关**（容器本身在内部端口，席位直连不到），席位环境还带一枚 `CLOAK_TOKEN` —— cdp.mjs 自动附在每个请求上，**不要打印、不要写进文件、不要传给别人**。网关按你所属项目 / Assistant 给指纹加前缀：你的 `--id foo` 与别的项目的 `--id foo` 是两只 Chrome，互相看不见；`lv-*`（成员本人的浏览器）按**轮**放行：只开给替该成员跑的那一轮（以及那一轮里点过同意的成员），cdp.mjs 自动附上本轮的 `GENKIAI_TURN_KEY`；同一个项目里别人的轮开着的那只连不上，也不要去试。镜像自带 Chrome，机上不装、不依赖 Tailscale；出口 = 这台 Space 主机自己的公网 IP。
  - 母舰 / 开发部署：后端是 walle 上的容器（tailnet 地址），出口 = walle 的公网 IP。
- `--lan` 同样是直连，只额外负责把 URL 里的 localhost 改写成后端浏览器能回到本机的地址（见 LAN 段）。它不能和 `--proxy` 同时用：代理到不了本机地址。

## 调用方式

```bash
node <skills 根>/cloak-browser/cli.mjs <url|subcommand> [options]
```

`<skills 根>` 就是你在提示词 skills 列表里看到的本 skill 目录（母舰是仓根 `skills/`，租户机是 `$STUDIO_SKILLS_ROOT`）。
零 npm 依赖（Node ≥ 22 内建 WebSocket），从任何 cwd 直接 `node` 即可。

### 1) fetch —— 一次性抓取（行为与旧版一致）

```bash
# 默认 text，直连（出口 = CloakBrowser 主机公网 IP）：干净正文（带一行 meta 头），最适合喂模型
node cli.mjs "https://example.com"
# 需求明确要求代理时
node cli.mjs "https://example.com" --proxy "$PROXY_URL"
node cli.mjs "https://target.com/page" --id my-session-a    # 固定指纹
node cli.mjs "https://example.com" --format html
node cli.mjs "https://example.com" --format json            # {finalUrl,status,title,text,...}
node cli.mjs "https://example.com" --format screenshot --full-page
node cli.mjs "https://m.example.com" --mobile --format screenshot   # 移动端：viewport+touch+UA
```

### 2) flow —— 声明式多步流程（E2E 回归）

```bash
node cli.mjs flow ./flow.json [--id <fp>] [--lan] [--base-url <url>] [--continue-on-fail] [--viewport <WxH>] [--mobile]
```

flow.json：

```jsonc
{
  "baseUrl": "https://<deployed-or-tunnel-or-lan>",
  "id": "storyboard-e2e",
  "lan": false,                       // true = 本地地址改写（见下）
  "steps": [
    { "goto":  "${baseUrl}/" },
    { "click": { "text": "Dev login" } },
    { "wait":  { "text": "Choose a story" } },
    { "click": { "text": "Add AI & start now" } },
    { "wait":  { "selector": ".decision" } },
    { "click": { "selector": ".opt", "nth": 0 } },
    { "wait":  { "js": "document.querySelector('.narration').innerText.length > 80" } },
    { "screenshot": { "name": "round2" } },
    { "assert": { "kind": "textContains", "selector": ".room-top", "value": "#2" } }
  ]
}
```

`${baseUrl}` 在所有步骤里被替换。默认遇到第一个失败步骤就停（`--continue-on-fail` / `continueOnFail` 关掉）。输出一份 JSON 报告（每步 `{i,action,ok,ms,error?,screenshot?}` + `extracts` + `finalUrl`），全过 exit 0，有失败 exit 1。

### 3) 交互式 —— open / step / close（探索式连续调试）

```bash
node cli.mjs open  --id dbg --lan http://localhost:5173/        # 开一个持久会话
node cli.mjs open  --id daily --ttl 86400 https://x.com/         # 显式保留 24h：TTL 内即使断连/lease 丢失也不被 cloak-reaper 回收（lv-* 例外：2 小时没活动照样释放，见下）
node cli.mjs step  --id dbg '{"click":{"text":"Dev login"}}'    # 跑一个动作
node cli.mjs step  --id dbg '{"wait":{"text":"Choose a story"}}'
node cli.mjs step  --id dbg '{"eval":{"js":"window.__state","as":"state"}}'
node cli.mjs close --id dbg                                     # 拆会话
```

每个 step 是独立进程，但打到**同一个远端 target**上 —— CloakBrowser 后端在 ws 断开后保留 target，所以 cookie/DOM/URL 自然延续，无本地常驻进程。每个 step 输出该步的结构化结果 + 退出码。`open` 用同一个 `--id` 再调会重建会话；`step` 找不到会话会报 `session_gone`（提示先 `open`）；target 被浏览器回收后 `step` 会提示重新 `open`。

**用完一定要 `close`** —— `close` 会 `Browser.close` 终结该指纹的远端 Chrome 进程，释放后端 Chrome 池。`open` 后不 `close`，那个 Chrome 会挂在后端，直到 cloak-reaper 的 2 小时规则把它释放（最后一次 open / step 之后 2 小时没有连接，见「2 小时没活动就释放」）。fetch / flow 是一次性的，结束时自动终结自己起的浏览器（无需手动清理）。

> `close` 是幂等的：即使本地 `/tmp/cloak-sessions/<id>.json` 租约文件已丢（daemon 重启 / tmp 被清 / 别的进程开的），它也会查后端、按 fingerprint 直连发 `Browser.close` 清掉远端那个 Chrome，不再因为"本地没记录"就放着不管。真漏网的孤儿还有 `cloak-reaper` 定期兜底（见 reap 段）。

> **同 id 跨模式会冲突**：一个指纹 = 后端一个 Chrome。所以在交互式 `open --id X` 会话还活着时，对同一个 `X` 跑 `fetch`/`flow` 会在它结束时 `Browser.close` 掉那个共享 Chrome，把你的交互式会话一起干掉（状态文件指向已死的 target）。交互式调试请用一个专属 `--id`，别和一次性抓取共用（注意 fetch/open 默认 id 都取 URL hostname，容易默认撞上）。

> **出口校验**：每次连上后端后都会核对该指纹的 Chrome 进程用的是不是这次要的出口。对不上（要直连却撞上走代理的进程，或者反过来）就直接拒绝，并提示 `close` 该 id 或换一个 `--id`，不会静默借用它。

## 错误码（稳定契约，调用方按它分支）

每次失败都带一个稳定的 `code`。人话文案可以改，`code` 不改义；新情况给新码。两处都给：

- stderr 末行：`cloak-error: <code>: <text>`（任何命令、任何阶段，连后端之前的参数错和看门狗超时也在内）。
- stdout（open / step / close / flow / reap，以及 fetch `--format json`）：`{"ok": false, "code": "<code>", "error": "<text>"}`。文本型 fetch 的 stdout 留空。
- step / flow 里失败的那一步：步结果多一个 `code` 字段（`{"i": …, "ok": false, "code": "step_failed", "error": …}`）。flow 报告顶层的 `code` 与 `error` 取第一处失败：失败步给它的码和 `step <i> (<action>): <text>`，步都成功而关浏览器时登录态没存上给 `state_save_failed`。
- 步失败、flow 报告 `ok: false`、reap 有关不掉的孤儿：stdout 照给完整结果（flow 与 reap 的顶层另有 `ok: false` + `code` + `error`），stderr 同样有那一行，退出码 1。
- fetch 拿到页面之后才失败（关浏览器时登录态没存上，`state_save_failed`）：文本 / html / 截图已经写到 stdout，只看 stderr 行与退出码；`--format json` 的 JSON 多 `ok: false, code, error` 三个字段。
- close：本地没有会话时要靠后端状态页确认「没在运行」。状态页查不通就报那次查询的码（如 `backend_unreachable`、`auth`），不报 `ok: true`。
- 退出码不变：失败 = 1。

| code | 含义 | 调用方动作 |
|---|---|---|
| `session_gone` | 这个 id 的浏览器不在跑（关掉、被 reaper 收走、后端重启），或不属于本轮；一步跑到一半连接断了也是它，立刻报，不等满等待时间 | `close`，再 `open` |
| `egress_mismatch` | 这个 id 正用另一个出口跑（直连 vs 代理、或另一个代理）；对已开会话的 step 又传 `--proxy` 也算 | `close`，再按想要的出口 `open` |
| `already_running` | `open --proxy` 打在已在跑的 id 上 | 先 `close`，或换一个 `--id` |
| `proxy_connect_failed` | 代理不接受连接（`ERR_PROXY_CONNECTION_FAILED` / `ERR_TUNNEL_CONNECTION_FAILED` / SOCKS 连接失败） | 停下来报告。不要改成直连重试 |
| `proxy_auth_failed` | 代理拒绝账号密码（407 / `ERR_PROXY_AUTH_*` / `ERR_HTTP_RESPONSE_CODE_FAILURE`） | 停下来报告 |
| `rate_limited` | 网关按限流拒了这次调用（429） | 等一会再试 |
| `pool_full` | 后端起不了浏览器（没有空位、Chrome failed to start） | 稍后重试 |
| `auth` | 网关拒了 token 或本轮（401 / 403） | 停。要新的一轮或新 token |
| `timeout` | CLI 自己超时（硬看门狗、与后端握手超时） | 重试一次 |
| `backend_unreachable` | 后端 / 网关没有应答（拒连、重置、DNS、无响应） | 稍后重试。持续不通就报告 |
| `backend_error` | 后端有应答但不合协议（5xx、应答不是 JSON 对象、缺 webSocketDebuggerUrl、进程没列出） | 报告 |
| `invalid_args` | 调用本身不对（用法、代理 URL 形状、step 不是一个 JSON 对象、flow 文件不是一个对象或 `steps` 不是步对象数组） | 改调用。不要重试 |
| `lan_unresolved` | `--lan` 找不到后端浏览器能打到本机的地址（不会退回 localhost） | 设 `CLOAK_LAN_HOST=<ip>` |
| `state_save_failed` | 浏览器关掉时登录态没存上 | 报告 |
| `step_failed` | 页面上某一步的其他失败（选择器找不到、断言不过、eval 抛错、页面级等待超时）。文案里引的页面文字和选择器不影响归类：等「Error 429」超时仍是 `step_failed` | 看文案 |
| `failed` | 其他失败 | 看文案 |

页面级等待超时（`wait` / `click` 在限时内没等到元素）是 `step_failed`，不是 `timeout`：那是页面没到状态，不是 CLI 自己卡住。码表的唯一来源是 `cdp.mjs` 的 `ERROR_CODES`；`codeOf(err)` 把 Chrome / fetch / 网关的报错按文案归类，`CloakError` 自带码。

### 4) reap —— 清理后端孤儿 Chrome（运维）

```bash
node cli.mjs reap [--dry-run]
```

扫后端状态页（`GET /`，经 `backendUrl` 带 token），把所有 `connections=0`（没人连着）的孤儿指纹 Chrome 逐个 `Browser.close` 掉，释放后端进程池。保护项：后端自带的 `__default__` 实例，以及本机还有 `/tmp/cloak-sessions/<id>.json` 活跃交互会话的指纹（不误杀 step 间隙）。`--dry-run` 只列不清。

> 平时不用手动跑——每台部署都有一只常驻 reaper（`cloak-reaper.mjs`：租户 Space 主机是 systemd 单元 `genkiai-cloak-reaper`：uid 隔离关着时以席位用户 ubuntu 跑、读 `/tmp/cloak-sessions` 租约与本地 keep 表；开着时由 `genkiai-host-migrate` 的 drop-in 翻成平台身份 genkiai-svc（在 gk-procwatch），「在用」与「保留」都问 CDP 网关的权威表 `/genkiai/online`（活连接 + 经 `/genkiai/keep` 登记的 TTL 保留），席位自己的租约 / keep 文件不再是判据；母舰是 pm2 进程 `cloak-reaper`；拆分形态的工作机上没有这只单元，由控制面的 Studio 经接入端隧道收，判据与节奏是本目录同一份 `seedDecision` / `INTERVAL_MS` / `GRACE_MS`）每 5 分钟自动扫一遍，清掉连续空闲超过 15 分钟的孤儿（带 grace 防误杀交互会话），并按「2 小时没活动就释放」收掉被租约 / TTL 撑着的闲置浏览器。`reap` 子命令是它的手动即时版（无 grace，立刻清当前所有空闲孤儿，仍跳过有租约的），后端被占满需要立刻腾空时用。

### 2 小时没活动就释放

后端本身没有空闲回收；cloak-reaper（两种部署同一份 `seedDecision`，常量 `IDLE_RELEASE_MS` = 2 小时）这样判：

| 浏览器此刻 | 结果 |
|---|---|
| 有连接（step 进行中、Live View 有人看着、参会中） | 留着 |
| `__default__` | 永远留着 |
| 没连接、没租约、没 TTL | 连续空闲 15 分钟后释放（不变） |
| 没连接、有租约或 TTL，最后活动不满 2 小时 | 留着 |
| 没连接、有租约或 TTL，最后活动满 2 小时 | **立刻释放**，删掉它的 `/tmp/cloak-sessions/<id>.json` 租约与本地 keep 条目 |
| 同上，但 id 不是 `lv-*` 且 TTL 还没到期 | 留着（非 `lv-*` 没有存档，`--ttl` 整段有效） |

「最后活动」= 以下几样里最晚的：reaper 第一次看到这只浏览器的那一拍（新出现的浏览器从被看见起算满 2 小时；reaper 重启后每只都从重启算）、最后一次看到它在用的那一拍（有连接；隔离开着时还有网关在线表——最后一条连接关掉后 10 分钟内仍算在线）、租约文件的修改时间（每次 open / step 都会碰它）、Studio 记着的最近一次成功存取登录态（控制面回收器）。`lv-*` 释放前照旧先存 cookie + localStorage（连续 3 次存档失败才不存档直接关），下次 open 自动恢复，不用重新登录；开着的标签页与当前页面不保留。Studio 的 Live View 也守同一个 2 小时：一条 viewer 的最后真人输入与这只浏览器的最后 agent 活动都过了 2 小时，Studio 关掉那条 viewer（卡片显示「已释放，重开即恢复登录」），之后由 reaper 释放浏览器。隔离开着的租户机上，TTL 登记在网关那张表里，reaper 删不到；对 `lv-*` 它反正不再起保护作用，过期自清。

## step / flow 动作 schema（fetch 以外两种模式共用）

每个 step 是一个对象，**恰好一个动作键**：

| 动作 | 形态 | 说明 |
|------|------|------|
| goto | `{"goto":"<url>","timeout":30000,"settle":600}` | 导航 + 等 load + settle |
| click | `{"click":{"selector":".x"\|"text":"Foo","nth":0,"timeout":10000}}` | 自动等元素**存在+可见**再点（in-page `element.click()`） |
| type | `{"type":{"selector":"#i","text":"hi","clear":false}}` | 聚焦后输入；默认追加，`clear:true` 先清空 |
| fill | `{"fill":{"selector":"#i","text":"hi"}}` | = clear+输入（替换）。React 受控输入安全（原生 value setter + 派发 input/change） |
| key | `{"key":{"key":"Enter"}}` | 向焦点元素派发按键，支持 Enter / Tab / Escape |
| wait | `{"wait":{...}}` | 见下 |
| assert | `{"assert":{"kind":...}}` | 见下；失败 → 自动截图 + 该步 ok=false + 非零退出 |
| screenshot | `{"screenshot":{"name":"x","fullPage":false}}` | 存 PNG 到 `$CLOAK_SHOTS_DIR/<name>.png`（缺省 `/tmp/cloak-shots`；Space uid 隔离下是本单元 `$TMPDIR/cloak-shots`），返回路径 |
| eval | `{"eval":{"js":"window.x","as":"key"}}` | 在页内求值，结果收进 `extracts[key]` |
| setCookies | `{"setCookies":[{"name":"s","value":"v","url":"https://.../"}]}` | CDP `Network.setCookies`（首个 goto 前注入可跳过 UI 登录） |
| setStorage | `{"setStorage":{"local":{"k":"v"},"session":{}}}` | 写 local/sessionStorage（需先 goto 到该 origin） |

wait 变体（各带 `timeout`，默认 10000ms）：
- `{"selector":".x","nth":0}` —— 等元素**可见**（不只是存在）
- `{"text":"Foo"}` —— 等可见文本出现
- `{"url":"/play"}` —— 等 `location.href` 含该子串
- `{"networkIdle":500}` —— 等在途请求归零并保持 500ms
- `{"js":"<expr>"}` —— 等表达式为真
- `{"ms":1000}` —— 固定等待

assert kind：`exists` / `visible`（带 selector|text）、`textContains`（selector + value）、`urlMatches`（value）、`count`（selector + value 数量）、`jsTrue`（js 表达式）。

选择器 = CSS（`selector`）或可见文本（`text`，取最内层含该文本的可见元素）。不支持 XPath。

## LAN 模式（--lan）—— 本地 dev server 联调首选

后端 Chrome 不在你的进程里（容器或远端主机），URL 中的 `localhost` 指向那个浏览器自己，**不是** dev 机。`--lan` 解决本地地址解析问题：

- 仍然是直连，只是让后端浏览器能回到跑 dev server 的这台机器。
- 自动把 URL 里的 `localhost` / `127.0.0.1` / `0.0.0.0` 改写成本机可达地址。地址来源按序：env `CLOAK_LAN_HOST`（租户机开通时铸为 docker0 网关 `172.17.0.1`）→ 后端是本机容器时探 docker0 → 有 tailscale CLI 时取 tailnet IP（母舰）。所以你直接传 `http://localhost:5173` 就行。

前置约束：
1. 自己起的 dev server 必须绑 `0.0.0.0`（vite 加 `--host`、next `-H 0.0.0.0`），否则只听 127.0.0.1，后端浏览器到不了。**Studio 托管的 Web 预览**（`genkiai-web`）：在租户 Space 上用 `genkiai-web url --lan` 拿链接 —— 它是公网预览门的入口（`http://localhost:<门端口>/__gk/<token>`，门绑 0.0.0.0），配合 `--lan` 改写后容器里的 Chrome 经门进入并拿到 cookie，之后同会话内的路径都正常；母舰上的预览服务只绑 127.0.0.1，`--lan` 够不着它。
2. 母舰形态：dev 机与 walle 在同一 tailnet（本仓库部署满足）。租户机不涉及 Tailscale。

> 两条都不满足（或就是要公网入口）时，回退到部署一个 staging URL，或 `cloudflared tunnel --url http://localhost:5173` 拿公网 URL 传进来（此时不加 `--lan`）。

## 移动端 / 自定义 viewport

`--viewport <W>x<H>` 设远端浏览器的 viewport 尺寸；`--mobile` 一键开移动端模拟。两者 fetch / flow / open 三种模式都支持（flow.json 顶层写 `"viewport": "390x844"` / `"mobile": true`；open 会把状态存进 session，后续 step 自动沿用，移动模式跨 step 不丢）。

- **发帖 / 登录 / 任何会被风控看的操作不要用 `--user-agent` / `--mobile`**：它们只改 UA 字符串和 viewport，不改 client hints（`Sec-CH-UA-Platform`、`navigator.userAgentData`）与 `navigator.platform`，站点一眼就看到「iPhone UA + Windows 平台」这种自相矛盾，直接当机器人。它们只适合测版式。
- 只改 UA（`--user-agent`）对响应式站点基本没用——它们靠 CSS 媒体查询看 viewport 宽度，不是 UA。要拿到移动版页面，靠的是 viewport（`--mobile` 顺带补移动 UA + touch）。
- `--mobile`：开 mobile 渲染标志 + touch 事件 + 默认移动 UA（iPhone Safari）；没给 `--viewport` 时默认 390x844、deviceScaleFactor 3（贴近真机 retina，截图是 3 倍物理像素）。
- `--viewport 768x1024`（不加 `--mobile`）：桌面渲染 + 窄 viewport，适合平板 / 响应式断点测试，deviceScaleFactor 1。
- `--mobile --viewport 393x852`：叠加，用你指定的尺寸跑移动端模式。
- 截图自动跟随 viewport：首屏截图就是该 viewport 大小，`--full-page` 按重排后的内容高度。
- 整页截图分条拍、在本地流式拼成一张 PNG：后端单条 CDP 消息超过约 4 MiB 就断连接（`session_gone`），手机 3 倍像素比的长页一次截完必超。每条按最坏情况限到 70 万像素（不可压缩时 base64 约 3.74 MB）；每条各自 `captureBeyondViewport`，不改视口，100vh 的区块保持视口高度、下面的内容不丢，结果与一次截完逐像素相同。分条时再用一条全宽的标定条按宽度测精确比例（不信 `devicePixelRatio`），各条按整数设备像素行切；连一行都放不进一条的极宽页面直接拒绝。浏览器缩放（Ctrl +）下 CSS 坐标与截图坐标单位不同，整页会截不全，这是已知限制。先截一个最多 32×32 CSS 像素的小块实测比例，整页按实测比例（留 10% 余量）放得进一条时一次截完、原样输出浏览器的 PNG；拼接出来的是 RGBA PNG。整页超过 8000 万像素直接拒绝（`failed`，提示改截首屏或分段截）；CLI 给整页截图另加 90 秒看门狗预算。冒烟：`node fullpage-smoke.mjs`。

```bash
node cli.mjs "https://news.ycombinator.com" --mobile --format screenshot
node cli.mjs "https://example.com" --viewport 768x1024 --format screenshot --full-page
```

## 参数（fetch）

| 参数 | 说明 | 默认 |
|------|------|------|
| `<url>` | 目标 URL（要带 scheme） | — |
| `--id <fp>` | 指纹 id，任意稳定字符串。相同值复用相同指纹 | URL hostname（已 sanitize） |
| `--lan` | 直连 + localhost 改写成本机可达地址（CLOAK_LAN_HOST / docker0 / tailnet） | 关 |
| `--proxy <url>` | 走用户提供的代理（见「出口规则」）；flow / open 同样可用；不能与 `--lan` 同用 | 关（直连） |
| `--timezone <IANA>` | 这次**启动**的 Chrome 呈现的时区（如 `Asia/Tokyo`）；与 `--proxy` 同规矩：只在这次调用起 Chrome 时有效，id 已在跑 ⇒ `already_running`；flow / open 同样可用。带代理时用它对上代理出口的国家 | 见「浏览器身份」 |
| `--format <fmt>` | `text` / `html` / `json` / `screenshot` | `text` |
| `--wait <ms>` | load 后额外 settle 等待 | `800` |
| `--timeout <ms>` | 等 load 的上限 | `30000` |
| `--full-page` | 截整页（配 `--format screenshot`） | 关 |
| `--screenshot <path>` | 截图保存路径 | `/tmp/cloak-<ts>.png` |
| `--include-html` | json 格式额外塞 outerHTML | 关 |
| `--user-agent <ua>` | 覆盖 UA | 浏览器默认 |
| `--viewport <WxH>` | viewport 尺寸，如 `390x844`（吃进 flow / open） | 浏览器默认 |
| `--mobile` | 移动端模拟：mobile 渲染 + touch + 默认移动 UA + 默认 390x844 | 关 |

## 指纹 / seed 语义

- `--id` 是指纹的锚：相同 id → 相同浏览器指纹。id 只决定指纹，不决定出口：出口由启动这只 Chrome 的那次调用决定（默认直连，`--proxy` 走代理）。
- seed sanitize：后端拒绝带点 / 原始 hostname 的 seed（`Invalid fingerprint seed`），但接受字母（含大写）/ 数字 / `_` / `-`（已对后端实测）。已被后端接受的显式 id 原样保留（向后兼容——`--id FooBar` 不会被悄悄折成别的指纹）；否则确定性折成小写 `[a-z0-9-]`（如 `example.com` → `example-com`）。所以默认 id（hostname）和 LAN 的 IP 都能直接用。

## 浏览器身份（时区 / 语言 / 平台）

cloakserve 把 `/json/version` 上的 `timezone` / `locale` / `platform` / `storage-quota` 变成那只 Chrome 自己的启动参数（不是页面看得见的 CDP 模拟）。和代理一样，**只在起 Chrome 的那一次生效**：同一个 seed 第一次起的参数说了算，已在跑的浏览器不变，要换就 `close` 再 `open`。CLI、Studio 的 Live View、租户机的 CDP 网关送同一份（网关从席位只放行前三项，形状不对 ⇒ 400 `cloak_identity_invalid`，别的参数一律不转）：

- `timezone`：`--timezone <IANA>` 优先；否则直连启动用 `CLOAK_TIMEZONE`（`off` = 不送），没设就用本机时区（本机是 UTC 就不送）；带 `--proxy` 的启动不送（出口国家是代理的），除非给了 `--timezone`。
- `locale`：只看 `CLOAK_LOCALE`（BCP-47，如 `ja-JP`）；没设不送，不猜语言。
- `platform`：只看 `CLOAK_PLATFORM`（`windows` | `macos`）；没设不送，后端缺省 `windows`。没有按后端 CPU 自动选：现在这台 ARM 后端上 `macos` 实测更不一致（窗口比可用屏幕高、像无头的分数更高）。
- `storage-quota`：不是配置，每次启动都送（带不带代理都送）。镜像里的 Chrome 146 缺省把 `navigator.storage.estimate().quota` 报成约 0.45 GB，比 JS 堆上限还小，常见的无痕窗口检测据此把它判成无痕。送的值是真机上 Chrome 会报的数（256 GB / 512 GB / 1 TB 系统盘的 60 %，再少 0–3 %），按 seed 固定（`cdp.mjs` `storageQuotaMb`），同一个站点每次看到同一块盘。租户机上网关不用席位送的值，按它真正用的上游 seed 自己算。
- Studio 起席位时把它解析出的同一份放进席位 env（`CLOAK_TIMEZONE` 总有，`off` 表示不送；另两个设了才有），所以席位里的 CLI 与 Studio 的 Live View 起出来的浏览器身份一致。env 值形状不对 ⇒ stderr 一行警告、不送。
- 已经登录过的 `lv-*` 浏览器下次重新启动时才换上新身份；站点可能把它当新设备，要求再验证一次。

## 注意

- 服务地址来自 env `CLOAK_HOST` / `CLOAK_PORT`（租户机 = `127.0.0.1:9222`，这是**接入端在本机起的 CDP 网关**，凭 `CLOAK_TOKEN` 准入；这三个值由 Studio 起席位时放进席位 env，不是从 studio.env 读的。studio.env 里的 `CLOAK_PORT=19222` 是容器本体，只有 Studio / 接入端直连，席位连会被拒。席位若看到 `CLOAK_PORT=19222` 又没有 `CLOAK_TOKEN`，是席位 env 丢了网关三元组：按 Studio bug 报，不要让人改 studio.env；没有 env 时 cdp.mjs 读仓根 config.json 的 `cloak` 块（母舰把后端地址写在那里，只认当前用户所有的文件），再没有就是本机 `127.0.0.1:9222`；母舰没有 token）。其余 env：`CLOAK_LAN_HOST` / `CLOAK_SHOTS_DIR`。
- 连不上后端先看状态页：`node cli.mjs reap --dry-run`（经 `backendUrl` 自带 token，只列孤儿、不动手）。不要裸 `curl http://$CLOAK_HOST:$CLOAK_PORT/` —— 网关上那是 401，不是坏了；也不要把 `$CLOAK_TOKEN` 拼进 curl 命令行（进程列表 / 日志会看到）。别把「ENETUNREACH / ECONNREFUSED」归因到 Tailscale：员工席位的 Bash 沙箱有独立网络命名空间，裸 CDP WebSocket 在沙箱内到任何地址都不通，这不是地址问题。
- 要把截图发给用户：**GenkiAI Studio 席位**（项目聊天 / 幕僚 / Aide）
  必须先把图放到自己可写的交付根下（项目根或席位工作目录），再用文末 `genkiai-attach` 块按相对路径附上（系统提示里有格式）——
  Studio 里 `[send_file:]` 会被折算成同一条通道，但 `/tmp` 这类根外绝对路径会被拒绝，正文里贴主机路径外部谁都打不开。
- 一次 fetch 通常 3–10 秒。慢站点调大 `--timeout` / `--wait`。
- 返回正文为空且无 HTTP status → 浏览器网络或目标站可能失败；先检查目标可达性。
- **每个不同 `--id`（指纹）= 后端一个独立 Chrome 进程**，后端 Chrome 池有限。短时间喷大量不同指纹会把池占满，触发 `Chrome failed to start`（502）——其他人的会话也会一起起不来。所以：交互式会话用完 `close`；别为每次抓取都换新 id（除非确实要换身份）；批量场景复用少数几个 id。后端本身**没有**空闲自动回收（状态页 `idle_timeout: 0`）；漏掉的 `close` 由常驻 reaper（租户机 systemd `genkiai-cloak-reaper` / 母舰 pm2 `cloak-reaper`）兜底：每 5min 一扫，没租约的孤儿空闲 > 15min 释放，有租约 / TTL 的最后活动满 2 小时释放（规则见「2 小时没活动就释放」）；要立刻腾空用 `node cli.mjs reap`。
- 别拿它做高频批量抓取；它是「少量、需要真浏览器 / 交互流程」的场景工具。


## Cookie 会话持久化（T97）

### Studio 用户浏览器自动留存（2026-09-16）

Studio 映射中的 `lv-…` 指纹按**用户**固定；同一用户在 Assistant 和 Project 共用该指纹。请始终传映射原值，不要按房间、网址或日期改 ID。

升级后的 Studio 自动保存与恢复 **Cookie（包括 HttpOnly 与会话 Cookie）和 localStorage**。`open` 恢复后再访问页面，`step`、`close`、fetch/flow 收尾及 reaper 回收前保存（存不存只有一条判据 `reapSavePlan`：只有 `lv-…` 浏览器有态可存；回收前存档连败 3 次，reaper 就不存档直接关 —— 孤儿不会因为存档一直失败而一直占着池）；Live View 接管时定期保存，结束接管再保存。每次保存都带触发原因（step / open / tab-close / close / reap）：`step`、`open`、换旧页前这些逐步检查点由 Studio 去抖（30 秒内刚存过、且开着的页面都在已记录的站点上就不重新快照，欠下的那次由 Studio 到点补存）；`close`、reaper 回收前那次不去抖，每次都真的再存一遍：存成时 Cookie 和开着的页面都是当时的，没有页面开着的站点读到约 25 秒为止（见下文），没读到的保持上一次存下的内容；内容与存档相同时存档内容不变。关闭 Chrome 进程释放资源，留存资料仍在。因此不必用无限 TTL 保持登录，也不要为了保存登录态把 `getCookies` 的结果发进聊天或报告。

AI 席位通过既有 `GENKIAI_INTERNAL_ASK_URL` 的 `/internal/browser-state` 请求 Studio 处理，支持 TCP/Unix 回连；不同系统用户的席位不直接读写平台私有文件。资料在 `<Studio dataDir>/cloak-state`（目录 0700、文件 0600），按指纹分开；接口只回成功状态，不回 Cookie。部署时 **Studio 与本 skill 配套升级**；404 应先激活新版 Studio，不能谎称已保存。

这不是整份 Chrome profile 的备份：IndexedDB、Service Worker、下载与其他浏览器资料未涵盖。网站自身让凭据过期或要求重新验证时，仍需用户登录。旧版已经清掉的登录资料不能凭指纹找回。保存时会重读已记录站点的 localStorage；退出后立即跨域跳转或关闭标签，删除也会保留。没有页面开着的站点一个个读，最久没读过的先读：逐步检查点（`step`、`open`、换旧页前、Live View 的定期保存）一次最多读 12 秒、128 个站点，关闭 / 回收前的最后一次保存读到约 25 秒为止、不限个数。没读到的站点保持上一次存下的内容，下一次保存先读它们（Studio 日志行的 `counts.probes` / `probed` 是这类站点的总数与这一次读了几个）。一个站点排在最前、把一次保存的读取时间用完还没读完时，下一次先读别的站点，别的都轮过了再回来读它。所以站点很多或链路很慢时，刚退出的站点可能要再过几次保存才从存档里消失；这时紧接着 `close`，最后一次保存没读到的站点会带着旧内容留在存档里。读取已离开页面的站点、恢复 localStorage 都在一张拦截的隐藏空页里做（那一页是我们自己在该站点下的空白文档），不发外站请求、不执行站点脚本、不抢 Live View；恢复时每个站点用一段我们自己的小脚本写入：先核对那一页确实在该站点下（不是就一个键都不写），再调用 `localStorage.setItem`，键和值只作为数据传入（特别大的一条分几次传，拼齐后写一次）。勿擅自 `clearCookies` 或清理其他网站的数据。非 `lv-…` 的一次性指纹不自动留存。

`502 browser_state_failed` 表示本次保存/恢复未成功，重试后再确认；不能把失败当成成功关闭或宣称登录态已保存。Live View 若提示登录资料恢复失败，应保留资料并重试，不要自行删除私有状态文件或绕过恢复继续。

到浏览器机的链路慢时，恢复一份大的登录资料最长可能要两分钟，`open` 会等它做完（看门狗已按这段时间放宽），不要中途打断或另开一只。同一份资料同一时刻只有一趟存 / 取：另一趟占着时请求会在约 20 秒后失败（日志码 `state_busy`，席位看到的是同一句 502「could not be saved or restored」），稍后重试即可 —— 前一趟恢复做完后，同一只浏览器再连会立刻接上，不会再恢复一遍。

### 手动 Cookie 导入导出（仅在任务确实需要时）

登录态的认证 cookie 几乎全是 **httpOnly** —— `eval` 里的 `document.cookie` 按浏览器规范读不到它们（这不是 cloak 的 bug，页面脚本层无解），所以只能在 CDP 层读。三个动作配成闭环：

```jsonc
{ "getCookies":  { "as": "cookies" } }                       // 全量导出（Network.getAllCookies）
{ "getCookies":  { "as": "c2", "urls": ["https://x.com"] } } // 按 URL 过滤（Network.getCookies）
{ "clearCookies": {} }                                       // 清场（Network.clearBrowserCookies）
{ "setCookies":  [ ...getCookies 的导出原样... ] }             // 既有动作；字段同套，闭环天然成立
```

- 导出字段与 `setCookies` 收的 `CookieParam` 同套（name/value/domain/path/expires/httpOnly/secure/sameSite + session），**原样喂回即可恢复**；恢复前先 `clearCookies` 避免新旧打架。
- flow 与交互式 step 都可用；`as` 键的导出进 flow 报告 `extracts` / step 的 stdout JSON。
- 典型剧本：会话 A 登录后 `getCookies` 导出存盘 → 明天会话 B `clearCookies` → `setCookies(导出)` → 直接进登录态。

### open --ttl <seconds>（显式生命周期）

`open --ttl 86400` = 「这个指纹的浏览器请至少保留 24h」。声明写进 **~/.cloak/keep.json**（持久，不靠易失的 /tmp lease）；带 `CLOAK_TOKEN`（租户席位）时**同时登记到网关**（`POST /genkiai/keep`，reaper 在隔离机上只认网关那张表——登记不上会在 stderr 明说）：TTL 内即使连接断了、lease 丢了，cloak-reaper 也不回收；TTL 过后回到既有 15 分钟空闲回收。**`lv-*` 例外**：它有存档，2 小时没活动就照样释放（TTL 不再保护它），重开即恢复登录，所以别给 `lv-*` 设长 TTL。显式 `close` 会连同保留声明一并撤销。过期点 = open 时刻 + N，一次算定不顺延（网关封顶一年）。

（冒烟/隔离观察可用 `CLOAK_REAP_ONLY_SEED` 让 reaper 只考虑一个 seed、`CLOAK_KEEP_FILE` 重定向 keep 表——生产不设，行为不变。）
