/**
 * T87 · 客观 verify 闸 —— 给闸补一条**宿主执行、模型改不动**的证据来源。
 *
 * 改动前编排器一条宿主命令都不跑（`orchestrator/` 全目录 grep `execFile|spawn(|execSync|
 * child_process` 命中 0），闸的全部依据就是模型自报的那个报数（`auto-run.ts` 的 `GATES` map），
 * 连"标记缺失"都按收敛放行。也就是说：**模型说过就是过。**
 *
 * 这里补的那一条是：实现结束、进第一道闸（review）之前，宿主自己去跑 PLAN.md 任务块里 `Verify:` 行
 * 点名的 smoke 脚本，拿真进程的真退出码当证据。红了就把本 item 这轮闸的判定数顶到 ≥1，模型自报 0、
 * 甚至一个字都不报，都压不下去。
 *
 * 判定下限（floor）**只来自真跑红了的脚本**（failed / timeout）。`Verify:` 行上跑不了的条目（不在
 * package.json、不在白名单、不是脚本名的散文）只出 warning、被跳过：它们不抬下限，也不让上一次的红
 * 继续压着 —— 有效的那部分跑绿了就是绿。上一次的红只在这一趟没跑完（stop / 链路断）或这一趟一条可跑的
 * 脚本都没有时留着（编排器 `currentVerify`）。
 *
 * 项目约定 `verify:prepare`：服务端 package.json 里有这个脚本，就在计划脚本之前跑**一次**（同一条执行路、
 * 同一个超时、同样可中断）。它红了 / 超时 ⇒ 下限 1，计划脚本一条都不跑（结局 `skipped`）。它不在白名单、
 * 也不写在 `Verify:` 行上，和 `build` 一样是项目自己的约定（本仓用它先建 shared / agent 再建 server：
 * 每支 smoke 自己只编 server，shared / agent 源改了而 dist 是旧的，第一支 smoke 就会在 tsc 上红）。
 *
 * T320 · 同一任务块里另读两行：`Risk:`（low / medium / high 或 低 / 中 / 高，只给风险分档**升档**用，见 `risk-tier.ts`）与
 * `Revert:`（这一项出了事怎么退回去）。值不认识、`Revert:` 缺了、`Verify:` 行可跑的脚本超过 `VERIFY_LINE_SOFT_MAX` 支（全部照跑，
 * 粒度提醒、边角守卫交夜巡），这三种各出一条 **advisory**（`plan.advisories`）：它们不是「某个条目跑不了」，所以不进
 * `warnings`、不计进 `ignored`，不挡人、不抬下限；`warnings` / `ignored` 的口径（只数跑不了的条目）一字不变。
 *
 * 三条硬边界（需求 + Ethan 2026-08-13 拍板）：
 * - **执行计划只活在 PLAN.md**：这里只读文档，不建状态文件、不建表、不把解析结果落库。
 * - **白名单只活在代码里**：见 `VERIFY_SCRIPT_WHITELIST`，加条目只能靠人改这个文件。
 * - **超时绝对值钉死**：`VERIFY_SCRIPT_TIMEOUT_MS`，不从环境变量/配置读。
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { redactForLog } from "@genkiai-studio/shared/redact";
import { LINK_OUTCOME_TEXT, linkOutcomeOf, type LinkOutcome } from "../agent-client/child.js";
import { killTenant, tenantSpawn, type TenantChild, type TenantCtx } from "../engine/exec.js";
import { isUnitFsAbsent, unitFsFor } from "../units/fs.js";
import { createLogger } from "../log.js";
import type { VerifyRunReason } from "./verify-evidence.js";
import { parseRiskTier, type RiskTier } from "./risk-tier.js";

const log = createLogger("verify");

/** 单条脚本超时。**写死**（Ethan 2026-08-13 拍板 10 分钟）——刻意不读环境变量：
 *  能被环境改软的超时等于没有超时，本 run 的挂死窗口就成了部署细节。
 *  测试可以按参数收窄（`runVerifyScripts` 的 `timeoutMs`），产品路径永远用这个常量。 */
export const VERIFY_SCRIPT_TIMEOUT_MS = 600_000;

/** 写进 runLog 的输出尾部上限（Ethan 拍板 2000 字符）。取**尾部**：失败断言、堆栈和收尾统计
 *  都在末尾，掐头比掐尾有用得多。与 `summarizeForLog` 的 280 无关，那条管的是模型回复。 */
export const VERIFY_OUTPUT_TAIL_MAX = 2000;

/** T352 · `host verify` 行 `bad[]` 每项的 `failLines` 最多几条、`failLines` / `lastLine` 每行最多几个字符（先抹凭据再截）。 */
export const VERIFY_FAIL_LINES_MAX = 3;
export const VERIFY_LINE_MAX = 200;

/**
 * **白名单 —— 代码里的唯一显式清单。**
 *
 * 收录标准（新增前照着问一遍）：① 不需要真机/外部设备/外部账号；② 不打真实第三方 API、
 * 不依赖 Keychain 凭据；③ 不重启服务、不碰生产 `data/`；④ 跑得完（分钟级），不是重量级 E2E。
 *
 * 刻意**不是**"凡 `smoke:` 开头一律放行"：仓里有 80 条 smoke，把它们无差别接进闸门会
 * 让一轮 run 从几分钟拖成几十分钟，而且一条 flaky smoke 就能去挡一个今天永远不挡人的闸。
 * 真机族（`smoke:ios-device-hub`）、外部服务族（`smoke:matlab` / `smoke:browser-provider` /
 * `smoke:mcp-health`）、真实账号与网络族（`smoke:claude-account` / `smoke:account-quota` /
 * `smoke:usage-monthly` / `smoke:*-push-e2e`）、以及会重启服务的（`smoke:main-project-restart` /
 * `smoke:restart`）**一律不在**列 —— 它们出现在 `Verify:` 行上会被可见地拒绝并跳过：不抬判定下限，
 * 行上其余有效的脚本照跑、照判。
 */
export const VERIFY_SCRIPT_WHITELIST: readonly string[] = [
  // 自证专用三枚：只定义在冒烟造出来的**隔离项目**的 package.json 里，本仓 package.json 里
  // 没有它们（所以生产 Verify 行写了也只会拿到"不是 package.json 里的脚本"警告，不挡人）。
  // 放进白名单是因为冒烟要走的正是"通过白名单闸 → 真的被执行"这条完整路径。
  "smoke:verify-selftest-pass",
  "smoke:verify-selftest-fail",
  "smoke:verify-selftest-hang",
  "smoke:verify-gate",
  "smoke:project-code", // 只读代码目录/HTTP/浏览：隔离目录，零外部服务。
  // T252：翻译截断恢复 + 周边翻译守卫。fetch 桩、临时缓存，offline 排除 H2 真账号调用。
  "smoke:translate-truncation",
  "smoke:output-lang-offline",
  // B40：白名单走 offline 变体（内联 SKIP_REAL_API=1）——白名单纪律"不打第三方 API、不碰
  // Keychain"由包脚本层保证；裸 smoke:fable-scoped 缺省真打 API（rubric R2 的 opt-out 语义）。
  "smoke:fable-scoped-offline",
  "smoke:ask-stall",
  // T98：三终态行 waitMs/origin/projectId 埋点。
  "smoke:ask-latency",
  "smoke:disconnect-digest",
  // T180：重连在途串行化（卡住握手的本机端点 + 真 connectStudio 路径，秒级、无外部依赖）
  "smoke:reconnect-inflight",
  // T180：WS 断连归因/级别真值表 + 真 WS E2E（含新档 handshake_never_established）。
  // 熬 SHORT_LIFETIME_MS 需要约 80s 墙钟，仍属分钟级、纯本机。
  "smoke:ws-denoise",
  // T188：断连订阅面归因 —— 真实例真 sub 真心跳判死（熬 WS_DEAD_MS ≈90s 墙钟），分钟级、纯本机
  "smoke:ws-liveness-server",
  "smoke:ask-origin",
  // 2026-09-16 Ethan 直改：ask 卡统一弹在聊天窗口、一次一张（shared ask-queue 纯判据 + 两端 / 服务端源码锚）；秒级、纯本机
  "smoke:ask-placement",
  // 2026-09-17 Ethan 直改：输入框 @ 改成 Auto-Input 预设词语（shared 纯判据 + 两端源码锚 + 两端设置页静态渲染）；秒级、纯本机
  "smoke:auto-input",
  "smoke:ask-browser", // Isolated MCP/HTTP/Hub handoff and browser-state saves; no external browser/model.
  "smoke:browser-state-save", // 登录态存档：去抖窗、bind 分段慢行、关闭存档失败 / 驻留时的 WARN 与 closed 行（假 CDP + 真 LiveViewManager）；秒级、纯本机、用 dist
  "smoke:browser-state-parallel", // 存 / 取登录态：一趟一张隐藏页、逐个 origin、灌回先核 origin 再写并按字节分片、分轮探测与 `partial`、存 30 s / 灌回 120 s 预算、调用方超时由常量推出（真 browser-state.mjs + 真 cdp.mjs CDP，假浏览器）；秒级、纯本机、不用 dist
  "smoke:clock-echo", // 回复尾部的 [Time] 报时行：报时行与两份系统提示写明只是输入 + 各出口剥行（tsx 直跑源码）；秒级、纯本机、不用 dist
  "smoke:liveview-hand", // 卡片浏览器小手：拖动先平移放大画面、到边滚远端、wheel 与 CDP 同号（纯计算 + 本机无头 Chromium 真跑 LiveViewCard）；秒级、纯本机、不用 dist
  "smoke:log-gap-t306", // 日志缺口四格的 ② ③ ④：口述慢行拆 upstreamMs / localMs、内部 CLI 补刀后的 kill settled、push-updates 失败行带 keys 与 jobId（真接线，零外呼）；秒级、纯本机、用 dist
  "smoke:record-size", // 记录体积是内部设计：参考体积放宽、过两倍才当轮清理（先清最老的）、固定记录规则不列 KB 数、体积与清理不进回复（tsx 直跑源码）；秒级、纯本机、不用 dist
  "smoke:seat-journal-cap", // T333 落账撑破 16 MiB 时 WARN 带齐诊断字段、不能重放的轮收尾一行（真 SeatJournal、假 store、注入时钟，tsx 直跑源码）；秒级、纯本机、不用 dist
  // 2026-10-23 relay Notify 通道：Studio 侧登记簿同步 / 提示词段 / 配置 / genkiai-notify CLI 对假 relay / 接线锚 / 推送标题端到端
  //（Studio 铸 token → relay dist 的 NotifyService 盖「房间名 [Space]」，T325）（纯本机），秒级
  "smoke:notify-sync",
  // T325 · relay 包的 notify-smoke（真 RelayServer + 公开口 + 提醒落盘 / 重启装回 + 标题盖章），经 server 包脚本接进闸；假 APNs / Web 传输、零外呼，秒级
  "smoke:relay-notify",
  "smoke:autorun-telemetry",
  "smoke:warn-identity",
  "smoke:review-gate",
  "smoke:lean-pipeline", // 精简管线：阶段链单一来源（bugfind,fix,review / implement,review）/ 提示词 / review 验收 lens 的输入 / mock E2E
  "smoke:auto-run-group",
  "smoke:carry-over-audit",
  "smoke:anomaly-bug",
  "smoke:steps-parse",
  "smoke:reply-merge",
  "smoke:empty-reply-guard",
  "smoke:duplicate-reply-guard",
  "smoke:queue-ack",
  "smoke:queue-optimistic",
  "smoke:usage-ledger",
  "smoke:quota-run-restart", // T322 · 额度采集失败段跨重启：子进程 = 一次 Studio 生命期，共用 tmpdir 里的 JSON 当 kv，采集器桩，零外呼、不碰 data/
  "smoke:usage-probe-attribution", // T275 · codex 额度探针失败 / 超时那一行 kill intent 带 `error` 归因（早退 / spawn / JSON-RPC / 超时，抹凭据、≤200 字）；健康支行形与 T159 节奏不变：真子进程 stub，零外呼
  "smoke:assistant-compact-window", // T274 · 助手转写窗口 / 撤回水位按 ctx:<provider>:<pid> 的成功 compact 起算（各槽取最大，旧键不参与）：真 openDb + 真 ChatAssistant，零外呼
  "smoke:meeting-failure-resume", // T273 · 会议链失败落库保留已完成产物、重新处理不再转写 / 扣分钟：真 openDb + 桩 fetch + PATH 垫片 claude，零外呼
  "smoke:usage-account-push", // T272 · 阈值推送水位按（series, 账号）分开存：内存 kv + 计数 notifyAdmins 直驱 runUsagePushTick，零外呼
  "smoke:usage-account-switch", // 切号后 QUOTA 卡跟着换人：真 getCliUsageSnapshot + 真 shared store（采集缝 / 账号镜像 / api 方法桩），tsx 直跑源码，零外呼、秒级
  "smoke:push-payload",
  "smoke:ask-badge-frame",
  "smoke:lang-toggle", // 2026-09-21 · 「翻译」按钮：teamLangs 广播 + 按需翻译路由（不判内容；mock 伪翻译，零外呼）
  // T184：任务消息推送白名单（真状态机 + notify 记录器 + 全 src 防绕过扫描，秒级、纯本机）
  "smoke:task-push-whitelist",
  "smoke:queue-finished-push",
  "smoke:run-controls", // Shared predicates and both clients' wiring; no devices or services.
  "smoke:quota-heal", // Temporary account/quota fixtures, mock engines and switches only.
  // T186：退出归因（真 spawn mock-cli + 真 SIGTERM，进程内直驱；秒级、纯本机）
  "smoke:exit-attribution",
  "smoke:synthetic-boot",
  // 2026-08-28 对话席换轨：追加门/持有负边界/一轮一答（真 spawn mock-cli + 进程内直驱；秒级、纯本机）
  "smoke:chat-stream",
  "smoke:chat-context", // Isolated MCP/HTTP/SQLite, workflow and prompt-budget contracts; no model calls.
  "smoke:context-budget", // Engine/review context, hunt sessions and adjacent offline suites; isolated data and mocked providers.
  "smoke:codex-steer",
  // T187：闸宿主化单元 + 编排接线 + 回落 WARN 的关闭事实（假 CLI + 临时目录，秒级、纯本机）
  "smoke:host-gate",
  "smoke:verify-reuse", // 宿主 Verify 同一份输入复用 / 红永不复用 / 主项目形态指纹（临时 git 仓 + 本机接入端，秒级、纯本机）
  "smoke:project-model-settings",
  // T185：夜巡引擎自检（注入假 runner，不跑真 smoke；秒级、密闭）
  "smoke:smoke-sweep",
  // 2026-08-28：内置 skills 播种（library/seed.ts —— Spaces 携带公用 skills；临时目录、秒级、纯本机）
  "smoke:skill-seed",
  "smoke:log-fold",
  "smoke:log-context",
  // T181：日志级别收敛 —— 全程真跑（真 spawn/close 的 chat 轮走 PATH 垫片、真
  // `/internal/owner-notify` 请求、真 `hub.cronUpdate` / `retainLastGood`），秒级、纯本机。
  "smoke:log-level-convergence",
  // T189：席位周转/启动/liveview 三族降噪 —— 判据的主守卫（分钟级、纯本机、自建实例自清理）
  "smoke:log-turnover",
  // T190：liveview 告警折叠与耗时 —— 判据主守卫（分钟级、纯本机、自建假 cloak 自清理）
  "smoke:liveview-fold",
  // T190 review#1：Verify 行点名 `smoke:liveview` 却不在册 ⇒ 解析器把它丢掉，两条 liveview
  // 冒烟一条都不会跑（T189 的 Verify 行同样点了它）。纯本机、自建假 cloak、分钟级，入册。
  "smoke:liveview",
  // T191：杀手侧留痕与死者回查（进程内真 spawn + 真信号，秒级、纯本机）
  "smoke:kill-intent",
  // T191 review#1：T189/T191 的 Verify 行都点名这两支，却不在册 ⇒ 解析器把它们丢掉。
  // 两支都是进程内真 spawn mock-cli、秒级、纯本机 —— 入册，Verify 行才不是空话。
  "smoke:cli-lifecycle",
  "smoke:chat-cli-exit-attribution",
  // T192：Verify 行点名它却不在册 ⇒ 解析器丢掉、light 快车道回落全闸（T190/T191 各栽过一次）。
  // 纯本机（两个 tsx 探针 + 一个隔离实例），分钟级。
  "smoke:loading-readiness",
  // T193：Verify 行点名它却不在册（T190/T191/T192 各栽过一次的同一形状）。纯本机、分钟级。
  "smoke:chat-flow",
  // T261 grade#1 · chat / 聊天引擎轮失败行归因（隔离实例 + PATH 垫片 mock-cli 真 spawn；分钟级、纯本机、不碰 data/）——
  // 此前 T261 的验收主证据（fail529 端到端 = chat-fail-log D 段）根本不在闸门跑：chat-fail-log 未登记、
  // engine-chat-fail-log 连 package.json 名都没有，Verify 行点它只换来一句"skipped"。
  "smoke:chat-fail-log",
  "smoke:engine-chat-fail-log",
  "smoke:http-slow",
  // T217 · /messages 慢行定位字段（count/bytes + pre/db/ser/write 四段），真 handler + 真 sqlite，秒级。
  "smoke:messages-slow-line",
  // T218 · queue_items list 查询形状（默认非 archived / limit 50·200 / 去 runLog 投影 / verbose 仅单条），真 MCP 子进程 + tmp sqlite，秒级。
  "smoke:queue-items-list",
  // 2026-09-04 · genkiai-issue 稳定键 upsert 通道（真 CLI 子进程 → 回环 HTTP → 真 Hub → tmp sqlite），秒级，纯本机。
  "smoke:genkiai-issue",
  // T293 · 交付块按段收口（隔离实例 + mock 三席：引擎 / 对话 / Assistant 席，切段后附件挂本段、无 Attachment rejected）
  // 与同域建议通道（真 CLI 子进程 → 回环 HTTP → 真 Hub → mock 目标轮），纯本机、分钟级。
  "smoke:attach-segment",
  "smoke:genkiai-suggest",
  // T218 · R3 的负边界：五个写分支与文案一字不动由它承担；真 MCP 子进程 + tmp sqlite，秒级，纯本机。
  "smoke:chat-queue-control",
  // T219 · 真组件渲染探针：web 的 Library 三态（菊花/居中空态/列表），秒级。
  "smoke:library-loading-probe",
  // 2026-09-10 直改 · 席位在项目会话里装 skill / MCP：落点在租户根（席位写得进）+ 旧根照旧扫描（新建不落旧根）
  // + 读授权面用复数根 + 提示词指路；E 段起隔离实例走真 studio.ts 装配（olaf369 上那两个目录从未被创建过）。
  "smoke:library-install",
  "smoke:library-url",
  "smoke:codex-plugin-install", // 2026-09-10 · Codex 插件安装建议 → 聊天确认卡 → plugin/install → 回执（宿主通道）
  // 2026-09-10 直改⑫ · 席位 root 通道（Space 主人的轮可 sudo）：判据 + 助手对桩（unix socket + peercred）+ 隔离 Studio 真链 + 接线锚，本机 ~40s。
  "smoke:seat-root",
  // T220 · web 席位房去顶栏 + 左栏行清空钮（真 ChatPane/ProjectRail + 假 WebSocket 截帧），秒级。
  "smoke:staff-room-clear-probe",
  // T221 · Space 席位沙箱段的网络放行 + deny 集合 + 三态口径由它守（buildStaffAcl 纯函数 + 桩会话），本机秒级。
  "smoke:staff",
  // T237 · Aide 四层记忆：隔离实例（真记忆服务 + 隔离的图文件 / LanceDB / L0 目录 + mock 引擎 Studio）——
  // 不打第三方 API（GENKIAI_MEMORY_OFFLINE=1 离线向量/抽取）、不碰生产 data/、不重启服务；分钟级、纯本机。
  "smoke:aide-memory",
  // T238 · 家庭账本迁移脚本（夹具目录真跑 + members 转换纯函数 + 建席流程走临时 sqlite + 预设/下线源码锚），秒级、纯本机。
  "smoke:housekeeper-migrate",
  // T242 · 备份告警链：真 backup-projects.sh / backup-watchdog.sh 在隔离临时目录跑 + 本地 owner-notify 桩断请求形状
  // + 接缝/缺省地址源码锚；纯本机、不碰生产 data/、不 kickstart 真 job（那是 context-check 的事）；分钟级（信号窗要真等）。
  "smoke:backup-alert",
  // 4-5 · 控制机槽位的控制面备份 / 还原演练：真拆分形态 Studio + 真 sqlite3 / tar 在临时控制根上（备份时并发写、停机改坏再还原再起、
  // 别的 space / 坏备份 / 在跑三拒、裁剪、清单只有一份的静态对拍、三处变异）；纯本机、不碰生产 data/，约 1 分钟。
  "smoke:slot-backup-restore",
  // T242 · cron 内建动作（backup）：真 runCronAction 跑仓内脚本到 preflight 拒绝为止 + 源码锚；秒级、纯本机。
  "smoke:cron-action",
  // T256 · 租户可移植性：租户产物里不许再出现写死的母舰绝对根，且 review/bugfinder 的 store
  //   读写必须跟着 skill 自己所在的那棵树走（Space 主机上 `EACCES mkdir '/Users'` 那一族）。
  //   纯本机、秒级：不起模型、不打网络、不碰生产 data/。
  "smoke:tenant-portability",
  "smoke:log-gaps",
  // T182 · 三条曾因「直构 Hub 却不调 init()」在连接路径上结构性崩了两天没人知道
  // （AUDIT `d1b216e1`）——**它们红了这么久，正是因为一条都不在这份清单里**。
  // 三条都是纯本机、秒级、不碰真机/外部账号：`smoke:ios-appstate` 名字里的 ios 指的是
  // **它模拟的客户端 platform 字段**，不是要真机（实测宿主上 5/5 跑完）。
  "smoke:ios-appstate",
  "smoke:log-denoise4",
  "smoke:log-denoise5", // T222 · 降噪五：autorun 折入 / cron 窗口摘要 / triage 零行
  "smoke:log-denoise6", // T240 · 降噪六：ask/gate 终局一行 / 常规单跑 cron 摘要免打 / gateway started 只打 diff
  // T291 · 云浏览器准入（按轮）+ restore 审计行（拒绝带 reason、同一轮放行只记一次 INFO、小时摘要 auth 计数）：
  //   真 BrowserAccess / ChatTurnRegistry / HTTP handler + 临时 SQLite，只有 CDP 半是桩；秒级、纯本机、不碰浏览器后端。
  "smoke:browser-access",
  "smoke:relay-admin-slow", // T223 · relay-admin 慢行 upstreamMs + tenants SWR 真跑
  "smoke:relay-activation", // 2026-09-10 · relay 激活闭环：指纹两位 / 状态真值表 / 重启回执 / 落后边沿 / 面板真渲染
  "smoke:host-resilience", // 2026-09-10 · 租户机内存护栏（cloak cgroup 上限 + swap 泄压阀）与掉线告警的边沿纪律
  // T271 · 租户机加固的结构守卫（relay 包的 host-hardening-static，经 server 包脚本接进闸）：sudoers / 产物边界 / root 助手形状 /
  // 主机侧 socket 单元带 RemoveOnStop=yes。源码锚 + 本机 visudo -c / git archive 进内存 / 临时目录里的 --validate-only，秒级、零网络、不碰生产 data/
  "smoke:host-hardening",
  "smoke:host-update", // ops Worker UI 与 /api/ops 的替身端到端（T320 弹窗事实 / 回滚勾选）；秒级、纯本机、全替身
  "smoke:member-sync", // T226 · Team 邀请即门户准入：member-sync 名单/去抖/推送 + 隧道 members 帧 + 源码锚
  "smoke:boot-trace", // T224 · 崩溃/启动失败/外部重启留痕真跑
  "smoke:ops", // 2026-10-06 · 独立控制页 ops.rsi.am（client/ops）的冒烟（纯函数 + 总览页内联脚本在 vm 里整段跑）：SigV4 文档向量 / XML / 租户与 relay 状态行真值表 / 会话签名 / 动作形状
  "smoke:token-revoke", // T229 · 登出删票即踢持票 WS（auth.err + 4401）真实例
  "smoke:space-gone", // 2026-09-11 · Space 被删即退场：4410 关闭码 / 404+头探针 ⇒ 清票清地址回门户；502 / auth.err 负边界；两端接线锚
  "smoke:status-design-row", // 2026-09-11 · Status MODEL 卡 Design 行（放 Dev 之上、planModel、兜底标、不做阶段高亮）两端源码锚
  "smoke:staff-file-delivery", // T230 · staff 席出站文件通道（genkiai-attach 物化 + 相对路径取回 + 提示词 + 失败可见）真实例
  "smoke:stall-watchdog", // T233 · 停滞判死现场字段（lastTool/childPids/bytesSinceProgress）真实例
  "smoke:nightly-sweep-stall", // T250 · cron 席后台产出续命 / 非 cron 席照判 / stalled 收尾行带 lastTool + deepestChild
  // T309 · 接入端 proc 通道（client/agent/scripts/proc-smoke.mjs：进程内真 spawn + 真信号，分钟级、纯本机、临时目录自清理）。宿主只跑 client/server 的脚本，
  // 这一条先建 shared / agent 再跑它 —— 从前 Verify 行写 `smoke:proc（client/agent）` 会被当成不存在的脚本跳过
  "smoke:agent-proc",
  "smoke:cron-flow", // T233 · cron turn end 的 reason/errClass 真实例
  "smoke:staff-cron", // 2026-10-11 Assistant 房定时：席位房 cron 投递 / 忙时持有 / 删席清账
  "smoke:node-runtime-hazard", // T235 · Node 24.19+ × better-sqlite3 SIGABRT 区间哨兵（纯函数边界 + 启动 WARN 锚）
  "smoke:auto-push", // 2026-09-06 · Auto-Run item 收尾自动推送（真 bare 远端：跳过/推成/被拒 + policy + 两条终态路的源码锚）
  "smoke:authed-fetch-401", // T229 · 持 Bearer 的取回 401 进 auth.err 同一终态（shared 探针 + web 源码锚）
  "smoke:log-noise-hub",
  // 2026-08-30 多 Chat 标签页（Meng 拍板直改）：隔离实例 + WS 全链路 + mock 引擎；
  // 覆盖接手/任务路由/关页闸/自动重开/持久化，秒级～半分钟、纯本机
  "smoke:chat-tabs",
  // 2026-08-30 staff/aide 房两修（Meng 报，直改）：隔离实例 + WS + mock-cli 真 spawn；
  // 覆盖回复碎段组装 + 轮内并入（动态调整），秒级～半分钟、纯本机
  "smoke:staff-absorb",
  "smoke:staff-parity",
  // 2026-09-08 · Assistant bloub 头像 / 壁纸 / 随机心情漂移 / 弹窗 selector 稳定：纯逻辑 + 临时 sqlite + 源码锚；秒级、纯本机。
  "smoke:assistant-avatar",
  // T243：席位房 Telegram 式气泡（双端真 MessageList 渲染探针）+ iOS 底部 tab 次序 / Asst 格当前席位小脸；秒级、纯本机
  "smoke:assistant-bubbles",
  // T244：席位实时语音通话——隔离 Studio + 本地 OpenAI 桩 + 记忆桩（签发只对主人、工具中转身份剥离、转写落房 / append 形状、
  // 控制器收尾状态机、两端渲染探针）；秒级、纯本机、零真 OpenAI 调用
  "smoke:assistant-voice",
  "smoke:voice-usage-delivery", // Controller/outbox/Hub/platform ledger in temporary storage, no provider calls.
  // T269：删项目收掉项目在 Studio 之外的挂钩 + 启动时复活目录 WARN —— 隔离 Studio（临时 dataDir / 项目根 / LaunchAgents 目录）、
  // 本用户 launchd 域里一个带 pid 的临时 job（finally bootout，漏下的下一次开头扫掉）、自建孤儿进程；~20 s、纯本机、不碰生产 data/
  "smoke:project-delete-reap",
  // T270 · 日志补字段 / 降噪六处（died unclean 主机开机时刻、missed cron 每个 job、staff memory 慢行、staff 续会话收尾行、
  // device reconcile 退出码、删项目的收尾字段并进 finished）
  "smoke:log-fields-t270",
  // 2026-09-09：单人口述（转写脑换 Gemini 3.x Flash，经平台）+ iOS「按住说话」——
  // 纯源码锚 + 一次 iOS 渲染探针，秒级、纯本机、零网络。
  "smoke:dictation",
  "smoke:dictation-idempotency", // T253 · real HTTP + platform/ledger; isolated gateway, lost replies, replay/conflict/restart
  "smoke:dictation-session", // T254 · fetch/XHR session rules + recorder/HUD/store; synthetic transports/native audio
  "smoke:space-switch",
  "smoke:chunked-upload",
  "smoke:t245",
  // 2026-08-31 T195（探针收尾按形态取名）review#1 [minor]：`Verify:` 行点名了这两条回归，
  // 但它们一条都不在清单里 —— 于是"写在 PLAN 上"与"闸真的跑得到"是两回事。两条都合规：
  // 纯本机（cli-account-quota 走宿主 tsx 探针，零 fetch/Keychain）、秒级、不碰生产 data/。
  "smoke:cli-account-quota",
  "smoke:internal-tools",
  "smoke:owner-notify",
  "smoke:sched-panel",
  "smoke:space-owner",
  "smoke:cli-version",
  "smoke:log-denoise2",
  // 2026-09-01 T199（voiceprint 判据钉已归档 PLAN 块）：判据侧改动，客观证据就是这一支。
  // 合规逐条对过：纯本机（临时 sqlite + 源码/dist 读，零 fetch/WS/spawn）、实测 0.18s、
  // 不碰生产 `data/`。**同轮登记**是 T198 的教训 —— 不入册就会 light 降 full、
  // 宿主闸零反馈跑满预算，被当成 run 卡死。
  "smoke:voiceprint",
  // 2026-09-01 T200（staff-tabs 那格判据收窄）：判据侧改动，客观证据就是这一支。
  // 合规逐条对过：纯本机（web/mobile 两个 tsx 真组件探针 + 源码扫描，零 fetch/WS/网络）、
  // 实测 13s、不碰生产 `data/`。**同轮登记**是 T198/T199 的教训。
  "smoke:staff-tabs",
  // 2026-09-07（Ethan 拍板「Assistant 前门」直改）：staff_create_project → 卡 → 建项 → brief 投递 → 引擎首轮 → handoff 帧。
  // 合规：隔离 Studio（临时目录 + mock 引擎）、纯本机回环、不碰生产 `data/`，实测 ~25s。
  "smoke:assistant-handoff",
  // 2026-09-11（Ethan 直改⑳「Assistant 可设私人 / 共享给 team」）：帧过滤 / 房间准入 / 推送白名单 / ACL 交集 / 两端 team 小标志。
  // 合规：隔离 Studio（临时目录 + mock 引擎）+ 两端 tsx 真组件探针 + 源码锚，纯本机回环、不碰生产 `data/`。
  "smoke:staff-share",
  // 2026-10-10（成员邮箱 Studio 侧，research/asst-mailbox-plan-2026-10-10.md §14）：激活 / 码表 / 收件 / 两种席位的 genkiai-mail 准入与卡 /
  // 提示词 / 停用与离开 / 母舰管理口与上限覆盖。合规：隔离 Studio（临时目录 + mock 引擎）对桩 relay（ws）与桩管理口（http），
  // 真 CLI 子进程走回环，纯本机、不碰生产 `data/`、不打真邮件。
  "smoke:staff-mail",
  // 2026-10-13（Ethan：可见项目的 Preview 链接与 Remote Instance 也对 Assistant 可见、可用）：真 CLI genkiai-web / genkiai-remote 带 Assistant 驻留轮的 env
  // 走准入（可见集合 / seatKey / 活轮）+ 起轮帧现状段 + 段落单元。合规：隔离 Studio（临时目录 + mock 引擎）、真 CLI 子进程走回环，纯本机、不碰生产 `data/`。
  "smoke:staff-surface",
  // 2026-10-10（成员邮箱端到端）：真 relay 进程（bin + portal/mail 块）与真 Studio 进程经真隧道 —— ops 标 ready / hello.ok.mail /
  // 启用建规则 / 真 Worker 代码签名投递 → mail.in → 入库 → ack / 驻留轮 list·read·真 CLI / 发信卡 → send_raw / 停用删规则与墓碑 /
  // 母舰上限覆盖与档位文案。合规：relay 与 Studio 都起在临时目录、只听 127.0.0.1，Cloudflare 与 Worker 运行时是本地桩，
  // 成员走门户真路径登录（预置的门户票），纯本机、不碰生产 `data/` 与在役 relay、不打真邮件。
  "smoke:mail-integration",
  // 2026-09-17（Ethan 拍板直改「共享域（Shared Domains）」）：/api/domains 管理面 / 三席真 spawn 的 --add-dir + 生成 --settings deny 文件 /
  // 不看受众（team 变动不重建流）/ Assistant 链接卡（adminOnly）/ 成员一变重建流 / 域目录文件 API 逃逸 / 真 genkiai-backup+restore.sh / 源码锚 + 文档锚；
  // 同日 review 后扩格：sharedRoot 非成员 / 封存目录 deny、主人卡绑席位当前轮（轮外 409 no_live_turn，冒烟用 [mock:holdwhile] 驻留轮）、
  // 批准整串匹配、按名 / 非 ASCII 入域、删项级联、只上传也 bump、Codex enforceable:false。
  // 合规：隔离 Studio（临时目录 + mock 引擎；共享根按 dirname(STUDIO_PROJECTS_ROOT)/shared 推导到临时根，不设 STUDIO_SHARED_ROOT）、
  // 备份脚本跑临时布局，纯本机回环、不碰生产 `data/`，实测约 2 分钟。
  "smoke:shared-domains",
  // 2026-09-01（Meng 报）：T198 的 Verify 行点名它却不在册 ⇒ light 快车道回落全闸，
  // 宿主闸在聊天里零反馈地跑（预算 45 分钟），两次都被当成"run 卡死"手动打断 ——
  // T190/T191/T192/T193/T195 栽过的同一形状。纯本机源码对拍冒烟、亚秒级（实测 0.62s）。
  "smoke:ipad-shell",
  // T336 · welcome 版式两条规则（每个页面的顶层区块拿到页面列、html / body / .scroll 不回弹）：子进程跑 client/welcome/scripts/layout-check.mjs
  // （welcome 的 vite 把 entry-server 构建到临时目录、渲染两种语言全部页面）+ 反向对照 + prerender 构建闸源码锚；纯本机零网络、不写仓里文件，秒级
  "smoke:welcome-layout",
  // T337 · chat busy 时附件可用：两端真 Composer 探针（web SSR 看键 + web 挂载真上传 / iOS react-test-renderer 看键 + 菜单 Files 真上传，
  // api.upload 桩）+ shared 判定 + 上传入口源码锚 + 服务端转写函数（读在役 dist 的纯函数）；纯本机零网络、不写仓里文件，秒级
  "smoke:busy-attach",
  // T337 同批：上传队列（shared 状态机 + 两端附件键 / 弹层源码锚 + 本机有 Playwright Chromium 时的活 FileList 实测；约 8 s）与
  // 引擎席轮内并入（隔离 Studio + mock 引擎 E2E + 真 EngineChatRouter / HeldQueue 单元驱动，含带附件的并入与持有；约 30 s）；纯本机零网络、不碰生产 `data/`
  "smoke:upload-queue",
  "smoke:engine-absorb",
  // T338 · Assistant 列表排序（新建的没消息也排最前）：web ProjectRail SSR 探针 + iOS AssistantListScreen 探针同一份夹具 + shared 判定 + 源码锚；
  // 纯本机零网络、不写仓里文件，秒级
  "smoke:assistant-order",
  // T339 · run end（reason:"stopped"）的停止现场：隔离 Studio + mock 引擎真跑分组中 run.stop / task.stopAll / 删项目 / 相位中途 stop 与一局 completed 阴性对照；
  // 纯本机零网络、临时 data 目录、不碰生产 `data/`，实测约 15 s
  "smoke:autorun-stop",
  // T339 同批：task.stopAll 处理器（ws-hub 源码锚 + 隔离 Studio 真帧）—— run end 的 by / via 从这里传进 stop()；纯本机零网络、不碰生产 `data/`
  "smoke:task-stop-all",
  // 2026-09-02 T212（review#1）：PLAN 的 Verify 行原写成 shell 命令 —— 解析器只认
  // package-script 名单，light 快车道于是拿不到客观证据、静默回落全闸（T198 同形状）。
  // 合规：真 db（临时目录 sqlite）+ 真 Hub、纯本机零网络、不碰生产 `data/`，实测 ~3s。
  "smoke:chat-push-audience",
  // 2026-09-02 T213：①路按 T61 分档契约改判后的对齐冒烟。合规：真 CronScheduler +
  // 注入桩 db/fire，纯本机零网络、不碰生产 `data/`；慢班一格真等 ~1.05s，全程 ~2s。
  "smoke:cron-logging",
  // 2026-09-02 T214：log-gaps 单支（台账定位判据轮转免疫改判后的对齐冒烟）。窄脚本而非
  // 复合 smoke:log-gaps —— 复合里还捆着 cron-flow 与全矩阵 typecheck-gate（每个包 × 每个
  // tsc，分钟级），都不是本项的证据，捆进来只会让本项的 light 闸替无关的红背锅。合规：纯本机（真 gateway 信号段自建自清理）、分钟级、不碰生产 data/。
  "smoke:log-gaps-core",
  // 2026-09-02 T215：fakeRes 补 once 后的对齐冒烟（真 createHttpHandler + 注入桩 deps，
  // 纯本机零网络、不碰生产 data/，秒级）。package script 早已在册，缺的只有这一行。
  "smoke:chat-ask-seat",
  // 2026-09-02 T216（组 autorun-group-7184a4a2a00d：cron 席收尾唯一 INFO 行 + 冷启动 breakdown
  // 常态化）：真 CliStreamSession（PATH 垫片 → mock-cli）+ CronSeat 桩依赖，纯本机零网络、
  // 临时目录、不碰生产 data/，秒级。**同轮登记**（T198→T215 同一教训：不入册 light 降 full）。
  "smoke:cron-seat-teardown",
  // T326 · cron 轮被取消时 turn end 自带原因 / 发起人 / 去向：真关停（隔离 Studio 三次起停、mock 引擎、临时数据目录）⇒ cancelReason restart_shutdown + disposition rerun；
  // 真 Stop all（隔离 Studio + WS）⇒ cancelReason user_stop + cancelBy + disposition drop；阶段行不进默认通道。纯本机，各 ~10 s
  "smoke:cron-interrupted",
  "smoke:cron-run-log",
  // 2026-09-03 瞬时失败自动退避重试 + 组 rubric 契约一轮自修复（Meng：「列表跑到结尾失败很普遍，
  // 彻底杜绝」）：AutoRunOrchestrator 直构 + 桩 sessions（auto-run-group 同款夹具），毫秒级退避序列注入，
  // 纯本机零网络、临时目录，秒级。同轮登记。
  "smoke:autorun-auto-retry",
  // 2026-09-20 T257（Ethan 2026-08-14 报：Space 主机 Admin 组里建不出「属于 Admin 组」的项目）：
  // shared 一份归属组判据 + iOS 新建抽屉 / web 新建弹窗两端真组件探针 + 服务端建项路由源码锚。
  // 合规：纯本机（react-test-renderer 渲染真表单，假 WebSocket、零 fetch/网络）、不碰生产 `data/`，实测 ~20s。**同轮登记**。
  "smoke:project-create-team",
  // T258 · Notepad（Issue 第一个子 tab，多端同步）——真服务端两设备两人 + 两端真组件
  "smoke:notepad",
  // 2026-09-27 T266（容量超限拒起跑 ⇒ 给点击者弹对话框）：run.start 的 `err{storage_over_quota}` 回执 + shared 分流 + 两端 ConfirmHost 真组件探针。
  // 合规：隔离 Studio（临时目录 + mock 引擎 + 临时用量日志）、纯本机回环、不碰生产 `data/`，秒级。**同轮登记**。
  "smoke:run-storage-dialog",
  // 2026-09-28 T267（对话席看门狗到点即杀 ⇒ 改成弹卡：继续等一个窗口 / 中止，没人点一直等）：裁决口状态机单元格 +
  // 真 spawn mock-cli / Codex 夹具的会话格（没给裁决口的席位照旧判死）+ 两台隔离 Studio 的对话席端到端（静默 / 停滞、中英文）。
  // 合规：隔离 Studio（临时目录、假 claude 垫片、翻译缓存预置 ⇒ 零外呼）、纯本机回环、不碰生产 `data/`，实测约 2 分钟。**同轮登记**。
  "smoke:chat-watchdog-card",
  // 2026-10-08 第 8 轮安全修复（同轮登记）：隔离 Studio（临时 dataDir / 项目根、mock 引擎、dev 登录）、纯本机回环、不碰生产 `data/`，各约 5-15 s。
  //   project-delete-window · R8-CQ-2 删项目链的 await 窗口里 chat.send / run.start / HTTP 项目路由一律拒（自建一个忽略 SIGTERM 的托孤进程撑开窗口）
  //   control-paths · R8-D1/T3-3 主项目文件读出口与 genkiai-attach 碰不到数据目录 / 密钥文件 / .git；session-token-hash · R8-D2 会话票只以哈希落库（含老库迁移）；
  //   member-identity · R8-T4-2/3 显示名唯一、Web Push 端点不被别人改绑
  "smoke:project-delete-window",
  "smoke:control-paths",
  "smoke:session-token-hash",
  "smoke:member-identity",
  // 2026-10-08 T288（日志缺口三格：轮末回收行的 bgTaskList + 已停任务出表 / cron 只读空跑留 INFO + 摘要 byLane / 技能导入慢行 stages + created 行 ms·bytes）：
  // 合规：PATH 垫片 mock-cli + 本机接入端、真 http handler 桩依赖、导入下载换离线夹具（零网络）、临时目录、不碰生产 `data/`，实测约 40 s。**同轮登记**。
  "smoke:log-gap-fields",
  // 2026-10-08 T289（对话轮的 CLI closed 拆出 askWaitMs / activeMs，对话卡的 ask 终态行带同一个 turnId）：
  // 合规：隔离 Studio 实例 + PATH 垫片假 claude（mock-cli）、真 /internal/ask + WS 作答、临时目录、零外呼、不碰生产 `data/`，实测约 20 s。**同轮登记**。
  "smoke:chat-ask-wait",
  // 2026-10-08 T292（日志缺口三格：设备预览会话 ended 行 + ready 分段 / 引擎席 session 行带 ctx、kill intent 信号范围改 signalScope / callback WARN 带 ch·method·ms·stopping）：
  // 合规：假 ssh 模拟 simctl / serve-sim + 本机 HTTP 流端点 + 本机接入端、真 forwardCb 打临时 socket、真 ProcChannel 起 `node -e`，临时目录、零外呼、不碰生产 `data/`。**同轮登记**。
  "smoke:log-gap-t292",
  // 2026-10-08 T295（日志缺口三格：resume id 带来处、切号起流前跳过 + 自愈 WARN 带账号与 age / uploads 慢行 bytes + stages / web 预览失败 WARN 带触发方·连败·耗时·deps_missing）：
  // 合规：进程内真 ProjectSessionManager / StaffSeat / WebPreviewManager + 本机接入端 + mock-cli、隔离 Studio 实例收限速上传、账号镜像用测试注入，临时目录、零外呼、不碰生产 `data/`，实测约 30 s。**同轮登记**。
  "smoke:log-gap-t295",
  // 2026-10-09 T297（席位环境改白名单：平台键 / 未知 *_KEY 进不了 claude / codex 席位，Studio 给席位的约定键照到）：
  // 合规：本机接入端 + 假 claude / codex（只打印环境变量名字）、真 CLI 只跑 `--version`（本机没装就跳过），临时目录、零外呼、不碰生产 `data/`。**同轮登记**。
  "smoke:seat-env",
  // 2026-10-09 T298（第 9 轮纵深批：Studio cookie 在 HTTPS 下冠 __Host-、读不回落裸名 / git 分支名与 ref 前加 --end-of-options /
  // welcome 在真实路径上围栏 / 兄弟项目 crossRead 的密钥排除按一张名字表）：
  //   studio-cookie · 进程内真 AuthService（桩 cfg / db）+ relay dist 的真转发闸；git-end-of-options · 临时仓库种以 - 开头的 ref + 本机接入端；
  //   relay-portal / relay-cross-origin · relay 包的 portal-smoke（含 welcome 软链 W10、Cookie 头 H4）与 cross-origin-smoke（D4 / D8），经 server 包脚本接进闸。
  // 合规：临时目录、纯本机回环、Google 端点打桩、零外呼、不碰生产 `data/`，各在 1 分钟内。**同轮登记**。
  "smoke:studio-cookie",
  "smoke:git-end-of-options",
  "smoke:relay-portal",
  "smoke:relay-cross-origin",
  // 2026-10-09 T299（ops 口配了 opsAccess 后先验 Cloudflare Access JWT）：进程内真 handleOpsApi / loadConfig，本机生成 RSA 钥 + fetch 桩
  // 给公钥表。合规：临时目录、零外呼、不碰生产 `data/`，秒级。**同轮登记**。
  "smoke:ops-access",
  // 2026-10-14（Ethan：web UI/UX 参照 Claude MCP Apps UI kit 整体提升）：web 设计系统守卫，纯 node 读 web 源码（theme / app / panels CSS、
  // index.html、Composer.tsx、动画登记表），零网络零进程、不碰生产 `data/`，秒级。
  "smoke:ui-refresh",
  // 2026-10-14 T311（日志缺口三格：重启预备段 prep、queue/manage / mail / push-updates 慢行分段、备份成功行 summary + logPath）：真接线，
  // Jev / relay / 发布脚本 / 备份脚本全是桩或假脚本，PATH 垫片只换 `aws`；临时目录、零外呼、不碰生产 `data/`，秒级。**同轮登记**。
  "smoke:log-gap-t311",
  // 2026-10-15 T312（日志缺口三格：备份失败 reason / archiveVerified、web 预览 start / proxy 慢行 stages 与 upstreamMs）：真接线，
  // 备份脚本是假脚本、web 预览会话管理器是桩、反代上游是本地 http 桩；临时目录、零外呼、不碰生产 `data/`，秒级。**同轮登记**。
  "smoke:log-gap-t312",
  // 2026-10-15 T313（cron 降级只读时带 laneBlockedBy / laneHolder，窗口摘要带 readOnlyBlockedBy）：真 CronSeat + mock CLI（PATH 垫片）、
  // 真 ProjectSessionManager 的占道事实、本机接入端链路；临时目录、零外呼、不碰生产 `data/`，十秒级。**同轮登记**。
  "smoke:log-gap-t313",
  // 2026-10-15 T316（日志缺口三格：cron turn end 的 modelMs / toolMs / slowestTool 与基线即时行、举证窗锚定举报、liveview viewer 归属）：真 CronSeat +
  // mock CLI（PATH 垫片）、本机接入端链路、基线经 baselineKv 桩预置；临时目录、零外呼、不碰生产 `data/`，十秒级。**同轮登记**。
  "smoke:log-gap-t316",
  // 2026-10-18 T318（日志补格 + 降噪十二格：rebuild.changed、cancel 看门狗、ask answered 接账判级、cron 工具超时、ops 回执、接入端起停五行、code-stats 恢复、
  // APNs purge、voice 轮换）：真 ChatAssistant / CronSeat + mock CLI（PATH 垫片）、本机接入端链路、真 reapPm2Apps + 假 pm2、一支隔离 Studio（临时 dataDir、mock 引擎）起停两次；
  // 临时目录、零外呼、不碰生产 `data/`，一分钟级。**同轮登记**。
  "smoke:log-gap-t318",
  // T320 · debug 闭环九支（PLAN T320 块的 Verify 行点名；package.json 同轮登记；grade-signal-scope 随 grade 相位于 2026-10-25 退役）。收录条件照上面四条：临时目录 / 临时 git 仓 / 桩引擎，
  // 零外呼、不重启服务、不碰生产 `data/`，分钟级以内 —— 哪支越过这条线就该从这里摘掉，而不是放宽标准。
  "smoke:run-ledger", // 账本 run-ledger.mjs：临时 studio.db 的 runLog + 假 pm2 `host verify` 行 + 临时 git 仓的 `audit @` 提交 ⇒ 每项一行与月汇总；秒级、纯本机
  "smoke:verify-parallel", // 宿主 Verify 与宿主 reviewer 管线并行起跑、机械关闸等两者、stop 同杀两者、跑完同树复用（假 CLI + 自证脚本）；十秒级、纯本机
  "smoke:review-minor-close", // 投票后只剩 minor ⇒ 宿主机械关闸、逐条写 AUDIT.md `## Carry-over`、不起引擎轮（假 reviewer 机器块 + 临时项目）；秒级、纯本机
  "smoke:review-evals-build", // 评测集 build.mjs：临时 git 仓里的 `audit @` / fix 提交切 recall / clean / missed 三类 case（只存 sha 与标签）；秒级、纯本机、不跑模型
  "smoke:review-evals-fresh", // 评测守卫：evals/last-run.json 的 reviewHash 与 review 五个文件现算 sha256 不符 ⇒ 红（只读本仓文件）；秒级、纯本机、不跑模型
  "smoke:risk-tier", // 风险分档纯函数 risk-tier.ts（敏感词 / 部署面 / 文档与冒烟 ⇒ high / low，计划 `Risk:` 只升不降）；毫秒级、纯本机、用 dist
  "smoke:ops-activation-facts", // ops `/api/ops/status` 的 git 事实（head / dirty / 最近 audit / pending 与最高档，临时 git 仓 + 进程内 handleOpsApi）+ 在线 build 认激活戳 builds/active.json（指纹对不上 ⇒ HEAD）；秒级、纯本机、零外呼
  "smoke:rollback-build", // build 过后把 dist 拍进 builds/pending、后半程都过才激活（live → prev（一代）、pending → live、active.json），后半程失败 ⇒ live / prev 不动；「回到上一个 build」恢复 prev 再重启；ops 口 rollback 预检与真 Hub 转交选项（临时目录里的假 dist，重启链打桩、不真重启）；秒级、纯本机
  "smoke:bugfind-layer-line", // bugfind 提示词要求 `CAUGHT_BY_LAYER:` 一行、AUDIT 根因节带这行、解析正则五个取值（纯字符串 + 源码锚）；秒级、纯本机
  // T321 · 云浏览器担保要席位 ask-user MCP 进程独持的担保凭据（PLAN T321 块的 Verify 行点名）。收录条件同上：纯本机、零外呼、不重启服务、
  // 不碰生产 `data/`（落盘只在临时目录），秒级。
  "smoke:vouch-credential", // 真 VouchRegistry / 对话轮表 / Hub / StaffManager + 真 HTTP 处理者 + 临时 SQLite；另起一支 ask-user-server 子进程验 SIGUSR1 不开 inspector
  "smoke:ask-user-vouch", // 真 ask-user-server（MCP 客户端驱动）对进程内假 Studio（node:http）+ genkiai-cron CLI 子进程：领凭据、各写工具正文带 vouch、争抢后照常可用
  // 2026-10-25 T324（web 预览反代失败 WARN 补格 + 终局行 proxyFailures）：真 WebPreviewProxy + 真 createHttpHandler + 桩 manager、真 WebPreviewManager 经本机接入端起夹具 dev server；
  // 超时经构造选项注入 300 ms；临时目录、零外呼、不碰生产 `data/`，十秒级。**同轮登记**。
  "smoke:web-preview-proxy-fail",
];

/**
 * 一条脚本的结局。2-5 · 两个链路类别（`LinkOutcome`：「工作机连不上」/「控制面不可达」）是「没在工作机上跑完」，不是脚本红了：
 * 不抬闸（verifyFloorOf 只认 failed / timeout）、不算绿（allGreen 要每条 passed）、编排器不把这一趟落成指纹缓存。
 * `skipped` = `verify:prepare` 没过、这条计划脚本没起：不抬闸（下限由 prepare 自己那条给）、不算绿。
 */
export type VerifyOutcome = "passed" | "failed" | "timeout" | "aborted" | "skipped" | LinkOutcome;

export interface VerifyScriptResult {
  script: string;
  outcome: VerifyOutcome;
  /** 进程退出码；被信号打断（超时/stop）时为 null。 */
  exitCode: number | null;
  durationMs: number;
  /** 输出尾部，已按 `VERIFY_OUTPUT_TAIL_MAX` 截断。 */
  tail: string;
  /** T352 · 只在 failed / timeout 上有：合并输出（stdout + stderr）里按出现顺序的前几条失败标记行（`verifyLineScan`）。failed 一条没认到 ⇒ 不带；timeout 恒带（可为空）。 */
  failLines?: string[];
  /** T352 · 只在 failed / timeout 上有：合并输出最后一行非空、不是包管理器回显 / 收尾的行；一行都没有 = null。 */
  lastLine?: string | null;
}

export interface VerifyPlan {
  /** 通过校验、准许执行的脚本（按 Verify 行的书写顺序）。 */
  scripts: string[];
  /** 每一条都要原样落进 runLog —— 缺失/无效/被拒都**不许静默**。 */
  warnings: string[];
  /** 服务端 package.json 里有没有 `verify:prepare`（有 ⇒ 计划脚本之前先跑它一次）。计划解析不到 package.json 时缺席。 */
  prepare?: boolean;
  /**
   * 这份计划是从哪一份 package.json 解析出来的：它的目录，和**解析时读到的那一份内容**的 sha256。解析不到 package.json 时缺席。
   * Verify 的指纹用它，不另读一次（`verify-evidence.ts` 的 `verifyInputs`）：脚本集、要不要先跑 `verify:prepare`、指纹里的清单身份，
   * 三样出自同一次读。另读的话，两次读之间清单变了，计划是旧的、指纹是新的。
   */
  manifest?: { dir: string; sha256: string };
  /** `Verify:` 行上跑不了、被跳过的条目数（括号散文段 + 非脚本名 + 不在 package.json + 不在白名单）。没解析到行时缺席。 */
  ignored?: number;
  /** T320 · 任务块 `Risk:` 行的档位（`parseRiskTier`）；没写这一行 / 值不认识 / 没找到任务块 ⇒ null。只给风险分档升档用。 */
  risk: RiskTier | null;
  /** T320 · 任务块 `Revert:` 行冒号后的原文（trim）；缺行 / 空值 / 没找到任务块 ⇒ null。 */
  revert: string | null;
  /** T320 · 不是「条目跑不了」的计划提醒：`Risk:` 值不认识、`Revert: line missing`、可跑脚本超过软上限。调用方每个工作组按原文
   *  去重、各落一条 runLog note；永不抬下限、永不挡人，也不进 `warnings` / `ignored` / 脚本集指纹。没找到任务块 ⇒ 空数组。 */
  advisories: string[];
}

/** 项目约定的准备脚本名（见文件头）。不在白名单、不进 `Verify:` 行。 */
export const VERIFY_PREPARE_SCRIPT = "verify:prepare";

/** 一个 `Verify:` 行条目能不能是脚本名：只认这些字符（`smoke:x-y`、`test/unit` 之类）；其余是散文。 */
const VERIFY_TOKEN_RE = /^[A-Za-z0-9_.:@/-]+$/;
/** 被剥掉的散文进 warning 时的上限（含省略号）。 */
const VERIFY_FREE_TEXT_MAX = 160;

/**
 * T320 · `Verify:` 行可跑脚本的**软**上限：超过只出一条 advisory，全部照跑、不挡人。一项点名十几支冒烟多半是粒度太粗
 * （该拆项，或把边角守卫交给夜巡）；硬挡只会逼人为了过闸删守卫，比慢更糟。
 */
export const VERIFY_LINE_SOFT_MAX = 12;

/**
 * 剥掉 `Verify:` 行里的括号散文：全角 `（…）` 与半角 `(…)`，不嵌套、到下一个右括号（全角半角都算）为止；
 * 没有右括号 ⇒ 从左括号起到行尾都算散文。被剥的一段换成一个空格（两侧的脚本名不粘连）。
 */
export function stripVerifyFreeText(raw: string): { text: string; stripped: string[] } {
  const stripped: string[] = [];
  let text = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch !== "(" && ch !== "（") {
      text += ch;
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < raw.length && raw[end] !== ")" && raw[end] !== "）") end += 1;
    stripped.push(raw.slice(i, Math.min(end + 1, raw.length)));
    text += " ";
    i = end + 1;
  }
  return { text, stripped };
}

/** 依赖注入口：产品传真实路径，冒烟传隔离夹具。**白名单默认值只有一个来源**（上面那份）。 */
export interface VerifyPlanSources {
  /** 项目根：PLAN.md 从这里读，脚本目录也从这里推导。 */
  projectPath: string;
  /** 覆盖脚本目录（冒烟传隔离夹具）。不传则按 `verifyScriptDir()` 推导。 */
  serverDir?: string;
  whitelist?: readonly string[];
}

/**
 * 脚本所在目录 = 那份 package.json 的目录，也是脚本的 cwd。
 * 本仓的 smoke 都挂在 `client/server`；别的项目退回项目根自己的 package.json。
 * 两处都没有 ⇒ 解析失败 ⇒ 走"只警告不挡人"那条路。
 */
export async function verifyScriptDir(projectPath: string): Promise<string | null> {
  // 2026-09-24 uid 隔离：项目树经 `unitFsFor`（async；关着 = 平台直连）
  const fs = unitFsFor(projectPath);
  const nested = resolve(projectPath, "client/server");
  if (await fs.exists(resolve(nested, "package.json"))) return nested;
  if (await fs.exists(resolve(projectPath, "package.json"))) return projectPath;
  return null;
}

const VERIFY_LINE = /^[ \t]*Verify[:：][ \t]*(.*)$/im;
const RISK_LINE = /^[ \t]*Risk[:：][ \t]*(.*)$/im;
const REVERT_LINE = /^[ \t]*Revert[:：][ \t]*(.*)$/im;
/** `Risk:` 值进 advisory 时的上限（含省略号）。 */
const RISK_VALUE_MAX = 60;

/**
 * T320 · 任务块里的 `Risk:` / `Revert:` 两行（各取第一行）。`Risk:` 不写是常态（档位只由路径定），不出 advisory；
 * 写了但不认识 ⇒ null + 一条 advisory。`Revert:` 缺行或空值 ⇒ null + 一条以 `Revert: line missing` 开头的 advisory。
 * 两种 advisory 都以固定前缀开头（`Risk:` / `Revert: line missing`），账本按前缀数。
 */
export function planBlockMetaOf(block: string): { risk: RiskTier | null; revert: string | null; advisories: string[] } {
  const advisories: string[] = [];
  let risk: RiskTier | null = null;
  const riskLine = RISK_LINE.exec(block);
  if (riskLine) {
    const value = riskLine[1]!.trim();
    risk = parseRiskTier(value);
    if (!risk) {
      const shown = value.length > RISK_VALUE_MAX ? `${value.slice(0, RISK_VALUE_MAX - 1)}…` : value;
      advisories.push(value
        ? `Risk: value \`${shown}\` is not low / medium / high (低 / 中 / 高) — ignored; the risk tier comes from the changed paths alone.`
        : "Risk: line is empty — ignored; the risk tier comes from the changed paths alone.");
    }
  }
  const revert = REVERT_LINE.exec(block)?.[1]?.trim() || null;
  if (!revert) advisories.push("Revert: line missing — the PLAN.md task block does not say how to roll this change back (advisory only; nothing is blocked).");
  return { risk, revert, advisories };
}

/**
 * 找出该 item/组对应的 PLAN.md 任务块。
 *
 * 锚点是任务块头部的身份行：`Item: <itemId>`（单成员）/ `Items: <id, id>`（组）/ `Group: <groupId>`，
 * 或历史块里的 `Rubric: rubrics/<id>-…` 指针（2026-09-13 rubric 退役后新块不再有它，旧块照旧认）。
 * 刻意不按标题匹配：任务块标题是人写的摘要（T86 的块名与 bug 标题就对不上），
 * 拿它当锚等于把"改个措辞"变成"闸静默失效"。
 */
export interface VerifyTaskIdentity {
  itemIds: readonly string[];
  groupId?: string;
}

export function findTaskBlock(planText: string, identity: VerifyTaskIdentity): string | null {
  const wanted = [...new Set(identity.itemIds.filter(Boolean))];
  if (wanted.length === 0) return null;
  const rows = planText.split(/^## /m).slice(1).map((block) => {
    const idsOf = (name: string) => [...block.matchAll(new RegExp(`^[ \\t]*${name}[:：][ \\t]*(.+?)\\s*$`, "gim"))]
      .map((m) => m[1]!.split(/[,，]/).map((s) => s.trim()).filter(Boolean));
    return { block, item: idsOf("Item"), items: idsOf("Items"), groups: idsOf("Group"), rubrics: idsOf("Rubric").flat() };
  });
  const sameMembers = (ids: string[]) => ids.length === wanted.length && new Set(ids).size === wanted.length && ids.every((id) => wanted.includes(id));
  const isGroup = wanted.length > 1;
  const compatible = rows.filter((row) =>
    (row.items.length === 0 || row.items.every(sameMembers))
    && (!isGroup || row.groups.every((ids) => ids.length === 1 && ids[0] === identity.groupId)));
  // 全仓先找完整身份，再回退历史指针；不能让排在前面的旧单成员块抢走组作业。
  const exact = isGroup
    ? compatible.find((row) => identity.groupId && row.groups.some((ids) => ids.length === 1 && ids[0] === identity.groupId))
      ?? compatible.find((row) => row.items.some(sameMembers))
    : compatible.find((row) => row.item.some(sameMembers) || row.items.some(sameMembers));
  if (exact) return exact.block;
  const legacyId = isGroup ? identity.groupId : wanted[0];
  if (!legacyId) return null;
  return compatible.find((row) => row.rubrics.some((path) => {
    const base = path.split("/").pop() ?? "";
    return base === `${legacyId}.md` || base.startsWith(`${legacyId}-`);
  }))?.block ?? null;
}

/**
 * 解析并校验 `Verify:` 行。
 *
 * 先剥括号散文（`stripVerifyFreeText`，一条 warning），再按 `,` / `，` / `、` / 空白切分；不是脚本名形状
 * （`VERIFY_TOKEN_RE`）的条目归成一条 warning 丢掉；剩下的逐条查 package.json 与白名单。
 * "没有可执行脚本"的情形（无任务块/无 Verify 行、行为空、键不在 package.json、键不在白名单、散文）
 * **一律不判失败**：它们只产出 warning，交给调用方落 runLog，被拒的条目被跳过、不抬判定下限。
 * 能挡人的只有"脚本真的跑出了非零退出 / 超时"。
 */
export async function resolveVerifyPlan(src: VerifyPlanSources, identity: VerifyTaskIdentity): Promise<VerifyPlan> {
  const whitelist = src.whitelist ?? VERIFY_SCRIPT_WHITELIST;
  const serverDir = src.serverDir ?? (await verifyScriptDir(src.projectPath));
  const warnings: string[] = [];
  const planFile = resolve(src.projectPath, "PLAN.md");
  const projectFs = unitFsFor(src.projectPath);
  let planText: string;
  try {
    planText = await projectFs.readFile(planFile, "utf-8");
  } catch (err) {
    // 决议 33：只有"文件不在"（ENOENT / ENOTDIR）算"没写计划"；EACCES / EIO / 助手不通等是**故障**，抛给闸——
    // 闸据此压失败下限而不是当零脚本放行（不然一次助手故障就能让 Verify 静默跳过）。
    if (!isUnitFsAbsent(err)) throw err;
    return { scripts: [], warnings: ["Verify gate skipped: PLAN.md not found — the gate proceeds on the model's own count."], risk: null, revert: null, advisories: [] };
  }

  const block = findTaskBlock(planText, identity);
  if (!block) {
    return { scripts: [], warnings: [`Verify gate skipped: no PLAN.md task block found for ${[identity.groupId, ...identity.itemIds].filter(Boolean).join(" / ")} — the gate proceeds on the model's own count.`], risk: null, revert: null, advisories: [] };
  }
  // T320 · 任务块找到了就照读 `Risk:` / `Revert:`：Verify 行缺了 / 无效时风险分档照样要 `risk`，Revert 提醒照样出（进 advisories）。
  const meta = planBlockMetaOf(block);
  const skip = (warning: string): VerifyPlan => ({ scripts: [], warnings: [warning], risk: meta.risk, revert: meta.revert, advisories: meta.advisories });
  const line = VERIFY_LINE.exec(block);
  if (!line) {
    return skip("Verify gate skipped: the PLAN.md task block has no `Verify:` line — the gate proceeds on the model's own count.");
  }
  const raw = line[1]!.trim();
  if (!raw) {
    return skip("Verify gate skipped: the `Verify:` line is empty — the gate proceeds on the model's own count.");
  }

  if (!serverDir) {
    return skip("Verify gate skipped: no package.json found for this project — the gate proceeds on the model's own count.");
  }
  let known: Set<string>;
  let pkgText: string;
  try {
    pkgText = await unitFsFor(serverDir).readFile(resolve(serverDir, "package.json"), "utf-8");
  } catch (err) {
    // 决议 33：同上——刚探测到在、现在读不到且不是 ENOENT ⇒ 故障，抛给闸；真不在（竞态删掉）才是"没有 package.json"
    if (!isUnitFsAbsent(err)) throw err;
    return skip("Verify gate skipped: no package.json found for this project — the gate proceeds on the model's own count.");
  }
  try {
    const pkg: unknown = JSON.parse(pkgText);
    const scripts = (pkg as { scripts?: Record<string, unknown> } | null)?.scripts;
    known = new Set(scripts && typeof scripts === "object" ? Object.keys(scripts) : []);
  } catch (err) {
    // 内容坏了（不是 JSON）是"计划无效"那一族：只警告不挡人（与无 Verify 行 / 键不在同口径）
    return skip(`Verify gate skipped: package.json unparseable (${err instanceof Error ? err.message : String(err)}) — the gate proceeds on the model's own count.`);
  }

  const { text, stripped } = stripVerifyFreeText(raw);
  if (stripped.length > 0) {
    const free = stripped.join(" ").replace(/\s+/g, " ").trim();
    warnings.push(`Free text on the \`Verify:\` line was ignored: ${free.length > VERIFY_FREE_TEXT_MAX ? `${free.slice(0, VERIFY_FREE_TEXT_MAX - 1)}…` : free}`);
  }
  const tokens = text.split(/[,，、\s]+/).filter(Boolean);
  const nonScript = tokens.filter((t) => !VERIFY_TOKEN_RE.test(t));
  if (nonScript.length > 0) warnings.push(`Ignored non-script tokens on the \`Verify:\` line: ${nonScript.join(", ")}`);
  const scripts: string[] = [];
  let ignored = stripped.length + nonScript.length;
  for (const name of tokens.filter((t) => VERIFY_TOKEN_RE.test(t))) {
    if (!known.has(name)) {
      ignored += 1;
      warnings.push(`Verify script \`${name}\` is not a script in client/server/package.json — skipped (not treated as a failure).`);
      continue;
    }
    if (!whitelist.includes(name)) {
      ignored += 1;
      warnings.push(`Verify script \`${name}\` is not on the host allowlist (device/external/heavyweight scripts are excluded on purpose) — refused, and it does NOT block this run.`);
      continue;
    }
    if (!scripts.includes(name)) scripts.push(name);
  }
  if (scripts.length === 0 && warnings.length === 0) {
    warnings.push("Verify gate skipped: the `Verify:` line named no usable script — the gate proceeds on the model's own count.");
  }
  // T320 · 软上限与 Risk / Revert 只进 advisories（顺序：软上限 → Risk → Revert）：它们不是「跑不了的条目」，warnings / ignored 不动
  const advisories: string[] = [];
  if (scripts.length > VERIFY_LINE_SOFT_MAX) {
    advisories.push(`The \`Verify:\` line names ${scripts.length} runnable scripts (soft max ${VERIFY_LINE_SOFT_MAX}) — all of them run; consider splitting the item or leaving edge guards to the nightly sweep.`);
  }
  advisories.push(...meta.advisories);
  return { scripts, warnings, prepare: known.has(VERIFY_PREPARE_SCRIPT), manifest: { dir: serverDir, sha256: createHash("sha256").update(pkgText, "utf8").digest("hex") }, ignored, risk: meta.risk, revert: meta.revert, advisories };
}

/**
 * 截到 `VERIFY_OUTPUT_TAIL_MAX` **以内**（含省略号）。
 * 首版写成 `…${slice(-MAX)}` ⇒ 实际 2001 字符 —— 上限是冻结的绝对值，"2000 加一个省略号"
 * 就是超了；省略号是给人看的标记，不该记在预算外。
 */
export function tailOf(text: string): string {
  if (text.length <= VERIFY_OUTPUT_TAIL_MAX) return text;
  return `…${text.slice(-(VERIFY_OUTPUT_TAIL_MAX - 1))}`;
}

/** T352 · 失败标记：`❌`、行首 `FAIL` / `not ok`（TAP）、`Error:` / `AssertionError`、tsc 的 `error TS1234:`。以 `✅` 开头的行不算（绿格的说明里常带一句报错原文）。 */
const VERIFY_FAIL_MARKER = /❌|^(?:FAIL|not ok)\b|AssertionError|Error:|\berror TS\d+:/;
/** 包管理器的收尾行：`[ELIFECYCLE] Command failed …`、`ERR_PNPM_*`、`npm ERR!`。不进 failLines，也不当 lastLine。 */
const VERIFY_PM_TRAILER = /^(?:\[?ELIFECYCLE\]?|\[?ERR_PNPM_|npm (?:ERR!|error) )/;
/** 包管理器的命令回显：`$ 命令`（pnpm）、`> pkg@ver script` / `> 命令`（npm 与老 pnpm）。不进 failLines（回显里是脚本命令的原文，命令里写了 `Error:` 会误认）；
 *  可以当 lastLine：一串构建里卡住或没有别的输出时，最后一条回显说明停在哪一步。 */
const VERIFY_PM_ECHO = /^(?:\$ |> )/;
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;
/** 一行还没等到换行时最多攒的字符数：再长的部分丢掉（标记认的是这一截开头），一条不换行的几十 MB 输出不会整篇攒在内存里。 */
const VERIFY_PARTIAL_MAX = 8192;

export interface VerifyLineScan {
  push(stream: "stdout" | "stderr", buf: Buffer | string): string;
  finish(): { failLines: string[]; lastLine: string | null };
}

/**
 * T352 · 失败标记行与最后一行**边流边收**：`tail` 只留末尾 2000 字符，真红过的那条 ❌ 常在被裁掉的前半段（log-gap-t318：一条 ❌、
 * 之后 2000 多字符的 ✅ 把尾巴占满）。stdout / stderr 各自解码（多字节字符跨 chunk 不坏）、各自攒半行（一行跨两个 chunk 照样认），
 * 认到的行按到达顺序合在一起。`push` 返回解码后的文本，调用方拿它接着攒 `tail`。抹凭据与截断只在 `finish` 对留下的那几行做。
 * 次序按「到达」算：每来一个 chunk 记一个序号，整行用它那个 chunk 的序号，还没等到换行的半行用它最后一个 chunk 的序号。
 * 收尾时半行按序号归位：早到的半行（比如先来一段没换行的 stderr，后来 stdout 又出了整行）不盖掉更晚的 `lastLine`，失败行也按序号排好再取前几条。
 */
export function verifyLineScan(): VerifyLineScan {
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const partial = { stdout: "", stderr: "" };
  /** 半行最后一个 chunk 的序号（收尾时按它归位） */
  const partialAt = { stdout: 0, stderr: 0 };
  let tick = 0;
  /** 流式阶段至多留 `VERIFY_FAIL_LINES_MAX` 条（按到达顺序的前几条）；收尾时半行里认到的按序号插进来再截 */
  const fails: { line: string; at: number }[] = [];
  let lastLine: string | null = null;
  let lastAt = -1;
  const take = (raw: string, at: number, closing = false) => {
    const line = raw.replace(ANSI_ESCAPE, "").trim();
    if (!line || VERIFY_PM_TRAILER.test(line)) return;
    if (at >= lastAt) {
      lastLine = line;
      lastAt = at;
    }
    if ((closing || fails.length < VERIFY_FAIL_LINES_MAX) && !line.startsWith("✅") && !VERIFY_PM_ECHO.test(line) && VERIFY_FAIL_MARKER.test(line)) fails.push({ line, at });
  };
  const feed = (stream: "stdout" | "stderr", text: string) => {
    if (!text) return;
    tick += 1;
    const buf = partial[stream] + text;
    let start = 0;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n", start)) {
      take(buf.slice(start, nl), tick);
      start = nl + 1;
    }
    partial[stream] = buf.slice(start, start + VERIFY_PARTIAL_MAX);
    if (partial[stream]) partialAt[stream] = tick;
  };
  return {
    push(stream, buf) {
      const text = typeof buf === "string" ? buf : decoders[stream].write(buf);
      feed(stream, text);
      return text;
    },
    finish() {
      const streams = ["stdout", "stderr"] as const;
      // 解码器里剩的半个字符是那条半行的尾巴，不算新到的一段
      for (const stream of streams) partial[stream] = (partial[stream] + decoders[stream].end()).slice(0, VERIFY_PARTIAL_MAX);
      for (const stream of [...streams].sort((x, y) => partialAt[x] - partialAt[y])) {
        take(partial[stream], partialAt[stream], true);
        partial[stream] = "";
      }
      const cut = (l: string) => redactForLog(l, VERIFY_LINE_MAX);
      // sort 是稳定的：同一个序号里（同一个 chunk 的几行）保持原来的先后
      const failLines = [...fails].sort((x, y) => x.at - y.at).slice(0, VERIFY_FAIL_LINES_MAX).map((f) => cut(f.line));
      return { failLines, lastLine: lastLine === null ? null : cut(lastLine) };
    },
  };
}

/** T352 · 红了（failed / timeout）的那条结果带上 `failLines` / `lastLine`；别的结局一个键都不加（全绿的 `host verify` 行一字节不变）。 */
function failFieldsOf(outcome: VerifyOutcome, scan: VerifyLineScan): Pick<VerifyScriptResult, "failLines" | "lastLine"> {
  if (outcome !== "failed" && outcome !== "timeout") return {};
  const { failLines, lastLine } = scan.finish();
  return { ...(failLines.length > 0 || outcome === "timeout" ? { failLines } : {}), lastLine };
}

/** 一条脚本跑一次。超时与 stop 都靠 kill，两者在结果里**分得开**（outcome 不同）。 */
async function runOne(
  ctx: TenantCtx,
  serverDir: string,
  script: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  at: VerifyRunAt | undefined,
): Promise<VerifyScriptResult> {
  const startedAt = Date.now();
  // `detached: true` 是**功能性的，不是风格**：脚本经 `pnpm run` 起，真正干活的是 pnpm 的
  // 子进程。只 kill pnpm 会留下孙进程继续跑、还攥着 stdio 管道 —— `close` 永远不来，
  // 于是"超时"和"stop"都变成了空话，run 照样被一条挂死的命令钉住（实测：B6 那格当场挂住）。
  // 自成进程组后整组一起收掉（1-1 起接入端对每个会话都自成进程组、信号打整组）。
  // 2026-09-24 uid 隔离（W5 review #2 [major]，决议 34）：pnpm 是席位二进制，以**项目单元**身份起 —— 1-1 起这件事在接入端判。
  // T314 · `summarized`：每支脚本的结局都在下面那行 `host verify`（scripts / passed / failed / ms / slowest / bad）里，接入端的起 / 干净退落 debug，
  // 非 0 / 超时被收 / 外杀仍是一行 INFO、带 cmd / cwd / args / ms / stderrTail（对得上 `bad[]`）。10-14 一窗 170 支 = 340 行 = out 的 34.9%。
  let child: TenantChild;
  try {
    child = await tenantSpawn(ctx, "pnpm", ["run", script], { cwd: serverDir, stdio: ["ignore", "pipe", "pipe"], detached: true, summarized: true });
  } catch (err) {
    // 起不来：接入端连不上 ⇒ 链路类别（2-5，不是脚本红了）；规则拒 / ENOENT ⇒ 与从前 error 支同一个结局 —— 失败、没有退出码、尾巴里写明原因
    const text = `\n[spawn error] ${err instanceof Error ? err.message : String(err)}`;
    const outcome = linkOutcomeOf(err) ?? "failed";
    const scan = verifyLineScan();
    scan.push("stderr", text);
    return { script, outcome, exitCode: null, durationMs: Date.now() - startedAt, tail: tailOf(text), ...failFieldsOf(outcome, scan) };
  }
  return await new Promise<VerifyScriptResult>((done) => {
    let chunks = "";
    // T352 · 失败标记行边流边收（见 `verifyLineScan`）：`chunks` 只留尾部，前半段里的 ❌ 等不到收尾再找
    const scan = verifyLineScan();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    /** 2-5 · 跑到一半链路断了（句柄的 error 只剩这一种）：记下类别，结局按它算。 */
    let linkLost: LinkOutcome | null = null;

    // T191 review#1 · 真实触发原因传进来：同一个 killTree 既服务超时也服务 abort（stop 按钮），
    // 写死"timed out"会让归因行在最需要说清楚的地方给出错误的理由（与 anomaly-triage 同族）。
    const killTree = (why: string): void => {
      if (child.pid === undefined) return;
      // T191 · 发信号前留痕（组信号，pids 带根 pid —— 死者回查只认它）；Studio 账本与接入端各落一笔。
      // T265 · 意图行带 project / item / script：从前只有 reason 里的脚本名，pm2 里认不出是哪个项目哪个 item 的 Verify
      killTenant(child, "SIGKILL", { source: "verify_script_timeout", reason: `verify script ${script} killed: ${why}`, pids: [child.pid], pgids: [child.pid], projectId: ctx.projectId ?? null, detail: { script, ...(at ? { item: at.item } : {}) } });
    };
    const collect = (stream: "stdout" | "stderr") => (buf: Buffer) => {
      chunks += scan.push(stream, buf);
      // 只留尾部，别把一条几十 MB 的日志整篇拖在内存里。
      if (chunks.length > VERIFY_OUTPUT_TAIL_MAX * 4) chunks = chunks.slice(-VERIFY_OUTPUT_TAIL_MAX * 2);
    };
    child.stdout?.on("data", collect("stdout"));
    child.stderr?.on("data", collect("stderr"));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(`timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      killTree("aborted by caller");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const settle = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // 链路类别排在退出码之前：接入端收掉的会话（killedBy ECTRLGONE）退出码是信号，不是脚本的结论
      const outcome: VerifyOutcome = timedOut ? "timeout" : aborted ? "aborted" : (linkLost ?? linkOutcomeOf(child) ?? (exitCode === 0 ? "passed" : "failed"));
      done({
        script,
        outcome,
        exitCode,
        durationMs: Date.now() - startedAt,
        tail: tailOf(chunks),
        ...failFieldsOf(outcome, scan),
      });
    };
    child.on("error", (err) => {
      chunks += scan.push("stderr", `\n[spawn error] ${err.message}`);
      linkLost = linkOutcomeOf(err);
      settle(null);
    });
    child.on("close", (code) => settle(code));
  });
}

/** T265 · 这次执行替谁跑：进 `host verify` 汇总行与超时 kill 意图。 */
export interface VerifyRunAt {
  item: string;
  group?: string;
  phase: string;
  pass: number;
}

export interface RunVerifyOptions {
  /** stop/pause 到达时 abort —— 正在跑的子进程当场被杀，run 不会卡在挂死的命令上。 */
  signal?: AbortSignal;
  /** **测试专用**收窄。产品路径不传 ⇒ 用钉死的 `VERIFY_SCRIPT_TIMEOUT_MS`。 */
  timeoutMs?: number;
  at?: VerifyRunAt;
  /** 被验的那份输入（`tree` / `scriptSet` 取前 12 位；算不出 = null）与为什么真跑而不复用：追加在 `host verify` 行的既有字段之后。 */
  evidence?: { tree: string | null; scriptSet: string | null; reason: VerifyRunReason; /** 只重跑上次红的那几支时才有：计划一共几支、其中几支沿用同一份输入上的绿（没有再跑）。 */ planned?: number; keptGreen?: number };
  /** 计划脚本之前先跑一次 `verify:prepare`（= `VerifyPlan.prepare`）。 */
  prepare?: boolean;
}

/**
 * T265 · 一次**真执行**的汇总（`host verify` 行的数字部分）。结局各类各计数（2-5 起含两个链路类别；`verify:prepare` 那条也算一条结果，
 * 它没过时被跳过的计划脚本记 `skipped`）；`slowest` 指认最慢那条；
 * `bad` 只收 failed / timeout（与编排器抬闸同口径 —— aborted 是人喊停，单独计数、不算坏）。
 */
export function verifyRunSummary(results: readonly VerifyScriptResult[], ms: number): Record<string, unknown> {
  const count = (outcome: VerifyOutcome) => results.filter((r) => r.outcome === outcome).length;
  const slowest = results.reduce<VerifyScriptResult | null>((a, r) => (a === null || r.durationMs > a.durationMs ? r : a), null);
  return {
    scripts: results.length,
    passed: count("passed"),
    failed: count("failed"),
    timeout: count("timeout"),
    aborted: count("aborted"),
    skipped: count("skipped"),
    machine_unreachable: count("machine_unreachable"),
    control_plane_unreachable: count("control_plane_unreachable"),
    ms,
    ...(slowest ? { slowest: { script: slowest.script, ms: slowest.durationMs } } : {}),
    bad: results
      .filter((r) => r.outcome === "failed" || r.outcome === "timeout")
      // T352 · 既有四个字段之后接 failLines（认到才有；timeout 恒有）/ lastLine：pm2 一行就能看出是哪一格红了
      .map((r) => ({
        script: r.script,
        outcome: r.outcome,
        exitCode: r.exitCode,
        ms: r.durationMs,
        ...(r.failLines !== undefined ? { failLines: r.failLines } : {}),
        ...(r.lastLine !== undefined ? { lastLine: r.lastLine } : {}),
      })),
  };
}

/** 顺序执行（并发跑 smoke 会互相抢端口/临时目录）。已 abort 时直接不再起新进程。 */
/** `ctx` = 这些脚本归哪个项目（席位身份按单元：开着时以 `gk-p-<n>` 跑、以它发组信号；关着 = 今天的固定席位 / 直跑）。 */
/**
 * T265 · 每次真执行在 pm2 留**一行** `host verify`（逐脚本明细仍只进 runLog）：从前宿主 Verify 在 pm2 零行，
 * 一段 38 分钟的 Verify 窗口只能从前后两行的时间差倒推。行在这里打 —— 复用上次结果的那次根本不进这个函数，
 * 于是「复用不出 `host verify` 行」是结构保证，不靠调用方记得；复用另落一行 `host verify reused`（`logVerifyReused`）。
 */
export async function runVerifyScripts(ctx: TenantCtx, serverDir: string, scripts: readonly string[], opts: RunVerifyOptions = {}): Promise<VerifyScriptResult[]> {
  const timeoutMs = opts.timeoutMs ?? VERIFY_SCRIPT_TIMEOUT_MS;
  const startedAt = Date.now();
  const out: VerifyScriptResult[] = [];
  // `verify:prepare`（文件头）：计划脚本之前跑一次，结果排在第一条。没过 ⇒ 计划脚本一条都不起（skipped）；
  // 被 stop 掉 ⇒ 后面照常记 aborted。`prepared` 进 `host verify` 行：null = 项目没有这个脚本。
  let prepared: boolean | null = null;
  let blockedBy: VerifyScriptResult | null = null;
  if (opts.prepare && scripts.length > 0) {
    const prep = opts.signal?.aborted
      ? { script: VERIFY_PREPARE_SCRIPT, outcome: "aborted" as const, exitCode: null, durationMs: 0, tail: "" }
      : await runOne(ctx, serverDir, VERIFY_PREPARE_SCRIPT, timeoutMs, opts.signal, opts.at);
    out.push(prep);
    prepared = prep.outcome === "passed";
    if (!prepared && prep.outcome !== "aborted") blockedBy = prep;
  }
  for (const script of scripts) {
    if (opts.signal?.aborted) {
      out.push({ script, outcome: "aborted", exitCode: null, durationMs: 0, tail: "" });
      continue;
    }
    if (blockedBy) {
      const why = blockedBy.outcome === "failed" || blockedBy.outcome === "timeout" ? "failed" : "did not finish";
      out.push({ script, outcome: "skipped", exitCode: null, durationMs: 0, tail: `skipped: ${VERIFY_PREPARE_SCRIPT} ${why}` });
      continue;
    }
    out.push(await runOne(ctx, serverDir, script, timeoutMs, opts.signal, opts.at));
  }
  log.info("host verify", {
    project: ctx.projectId ?? null,
    ...(opts.at ?? {}),
    ...verifyRunSummary(out, Date.now() - startedAt),
    prepared,
    ...(opts.evidence ?? {}),
  });
  return out;
}

/**
 * 同一工作组内输入（被测内容 + 脚本集）没变、复用了上次结果：这一次不起 pnpm，只在 pm2 留一行 `host verify reused`。
 * `fromPhase` / `fromPass` / `savedMs` = 被复用的那次真跑在哪一相第几 pass、跑了多久；`floor` > 0 = 复用的是确认过的红。
 */
export function logVerifyReused(project: string, at: VerifyRunAt, from: { phase?: string; pass?: number; ms?: number; floor: number }, inputs: { tree: string; scriptSet: string }): void {
  log.info("host verify reused", {
    project,
    ...at,
    fromPhase: from.phase ?? null,
    fromPass: from.pass ?? null,
    tree: inputs.tree,
    scriptSet: inputs.scriptSet,
    floor: from.floor,
    savedMs: from.ms ?? null,
  });
}

/**
 * 这一趟 Verify 的判定下限：只有真跑红了的（`failed` / `timeout`，含 `verify:prepare` 自己那条）抬到 1。
 *
 * `aborted` 不抬：人按了 stop，run 本来就要停，把它算成"验收失败"会在事后翻账时把"人喊停"伪装成
 * "产出不合格"。`skipped`（prepare 没过、没起的计划脚本）不抬：下限已经由 prepare 那条给了。
 * 链路类别不抬（没跑完，不是红）。
 */
export function verifyFloorOf(results: readonly VerifyScriptResult[]): number {
  return results.some((r) => r.outcome === "failed" || r.outcome === "timeout") ? 1 : 0;
}

/** runLog 一行：脚本名 · 结局 · 退出码 · 耗时 · 失败标记行（T352，红了且认到才有，排在尾部之前）· 输出尾部。超时、链路类别与真实失败**用词不同**。 */
export function formatVerifyResult(r: VerifyScriptResult): string {
  const head =
    r.outcome === "timeout"
      ? `timed out after ${VERIFY_SCRIPT_TIMEOUT_MS / 1000}s (killed — did not finish)`
      : r.outcome === "aborted"
        ? "interrupted by stop/pause (killed — did not finish)"
        : r.outcome === "machine_unreachable" || r.outcome === "control_plane_unreachable"
          ? `did not finish — ${LINK_OUTCOME_TEXT[r.outcome]}; not a Verify failure, reruns on the next pass`
          : r.outcome === "skipped"
            ? "not run"
            : r.outcome === "passed"
              ? `passed (exit ${r.exitCode})`
              : `FAILED (exit ${r.exitCode})`;
  const fail = r.failLines?.length ? `\nFailure lines:\n${r.failLines.join("\n")}${r.tail ? "\nOutput tail:" : ""}` : "";
  return `Verify \`${r.script}\`: ${head} · ${r.durationMs}ms${fail}${r.tail ? `\n${r.tail}` : ""}`;
}
