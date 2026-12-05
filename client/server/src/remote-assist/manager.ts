import { redactSecrets } from "@genkiai-studio/shared/redact";
/**
 * 远程协助 · 管理器（research/remote-assist-plan-2026-10-12.md §3 / §4.1）：租户自己机器上的 `genkiai-assist`（Go 单文件）主动外连到这台 Studio，
 * 这里是它的控制面与数据面的全部状态 ——
 *
 * - **控制 WS** `/remote-assist/ws`（Bearer 主机 token；带 Origin 的握手一律拒 —— 浏览器开不出这条连接）：JSON 文本帧 ≤ 256 KiB。
 *   主机 → Studio：`hello`（主机自述 + 它还记得的每个任务 `{id, state, exit?}`；已结束的带 `exit` = 当初 exit 帧的 code / signal / error / at）、
 *   `status`（20 s 心跳 + 任务态）、`start` / `exit`（子进程起止）、`done`（产物都传完了）。Studio → 主机：`welcome` / `reject` / `run` / `signal` / `shot` / `bye`。
 *   一台主机同时只认一条 WS：新连接顶掉旧的（旧的收 `bye replaced`）。token 认不出（收回了 / 本来就没有）⇒ 先升级、再以关闭码 4401 关
 *   （经中继时握手的 HTTP 401 到不了主机 —— 中继先升级了外层 —— 关闭码能原样过去）；主机据此停掉在跑的、删本地状态、退出。hello 对账：带 `exit` 的按它收尾（断线期间跑完的不记 lost）；
 *   我们记为 sent / running 而主机没列的 ⇒ `lost`；记成 `lost` 的、主机说还在跑 ⇒ 改回 running；`lost` 之后同一台主机补来的 `exit` 照收（改成真实终态）。
 * - **数据 HTTPS**（同一枚 token，只在 `/remote-assist/*` 有效）：输出按 fd + 字节偏移追加（`acceptOut`：偏移 = 已收 ⇒ 追加；小于 ⇒ 只追加超出已收的尾巴；
 *   大于 ⇒ 不收、回当前已收让主机重发；每任务 64 MiB 封顶 ⇒ `capped`）；产物分片严格按序（4 MiB / 片，32 MiB / 文件，乱序 409 `expected`；
 *   进行中的也算进每任务 32 个的名额；任务到了终态（`lost` 除外）不再收）；截屏 = 产物上传的别名。
 *   任务目录 `<dataDir>/remote-assist/<项目>/<任务>/{out.log,err.log,files/,artifacts/}`，任务本身在内存里：进程重启 ⇒ 上一任的目录整个清掉（不进任何清单的目录不许无界长大）。
 * - **磁盘账**：每项目 2 GiB，输出、产物分片（含半截的）、席位送来还没认领的文件（inbox）都记账，**先占再写**（`ensureRoom`）：
 *   不够 ⇒ 先丢最老的已结束任务，还不够 ⇒ 产物 / 文件 413 `project_full`、输出按 `capped` 停收。
 * - **广播**：任何主机 / 任务态变化 ⇒ 项目房一帧 `remoteAssist`（整份主机表，每台最近 20 条任务；300 ms 合并）；进房快照同一份（ws-hub `remoteHosts`）。
 *   这两份不带输出（`lastLine`）—— 成员也在房里；主人的弹层另取主人的 `/hosts`。
 * - 离线：60 s 没心跳 ⇒ offline（WS 掐掉，主机自己重连）；离线 5 min ⇒ 它名下 sent / running 的任务记 `lost`。
 *   主机不在线时的 signal 记在任务上，重连 hello 之后补发（送出时连接其实已死的同样补）。
 * - **重发去重**：席位的 run / shot / signal / 新开上传带 `requestId`，回执 `<项目>:<动作>:<requestId>` → 第一次的 id。任务（或上传）还在内存里 ⇒
 *   回执一直留着（CLI 断网重发不放弃）；离开内存之后再留 `requestIdTtlMs`。回执落盘（`<dataDir>/remote-assist-requests.json`，在任务目录之外）：
 *   重启之后同一个 run 重发 ⇒ 409 `request_done`，不再建第二个（AUDIT #13-1）。
 * - 断线重发：席位 CLI 遇到断线按 1 s / 5 s / 30 s 的节奏一直重发；不幂等的 run / shot / signal / 新开上传带 `requestId`，
 *   同一个键 10 min 内再来 ⇒ 回第一次的那个任务 / 上传，不做第二遍。
 * - 没有任何权限处理：主机上的子进程以 `genkiai-assist` 自己的用户跑；谁能下发什么由 Studio 这头判（主人 / 席位），不在主机上判。
 * - **重新接入批准**（Ethan 2026-10-13：机器每次开机问一次）：升级之后 Studio 先发 `challenge{nonce}`；新程序回的 hello 带 `boot` 与
 *   `machine{pub, sig}`（机器密钥签 nonce），主机表 `helloVerdict` 判 ——
 *   批过这次开机 / 信任过这把密钥 ⇒ 照常 welcome；永久拒绝过的密钥 ⇒ 收回（`bye revoked permanent` + 4401）；拒绝冷却中 ⇒ `bye denied{retryAfterMs}` + 4403；
 *   否则 `hold`：这条连接**不算在线、不派活、帧一律不处理、不顶掉已接入的那条**，项目聊天里开一张卡（每台至多一张，`registerLocal`）：
 *   Allow / Trust this machine / Deny（成员都能点）/ Permanently deny（只有 Space 主人，`ownerOnlyOptions`，ws-hub 的 ask.answer 判）。
 *   批准 ⇒ 拿那条连接当初的 hello 补走对账、welcome、上线；决定落主机表 + 聊天一行系统消息。请求落盘，Studio 重启后重开卡（不再推送）。
 *   成员的 iPhone 插件房间（`iphone:<userId>`，见下）没有聊天，也就没有卡：请求照样落在主机行上，第一次来问时只推给主人一条，
 *   主人在 Plugins › iPhone 里作答（`decideApproval`，带他看到的那份请求的 `key`），走同一段 `settle`。
 *   老程序（hello 不带 machine）不弹卡、照旧接入，主机表标 `outdated`（只在内存）—— 只限从没出示过密钥的主机：表里已有 `machine` 的主机来一条不带密钥的 hello
 *   ⇒ `reject machine_key_required` + 1008（不然拿偷来的 token、故意不带密钥就绕过了批准）。
 *   数据面要这台有一条已接入的连接，或已接入的那条断开还不到 `lostAfterOfflineMs`（断网重连的那几秒里，主机上照跑的任务的输出 / 产物不能被拒丢）；
 *   其余（这一任 Studio 里从没接入过 / 只有等批准的连接 / 断开超过窗口）⇒ 409 `host_not_admitted`。
 * - **成员的 iPhone 插件房间 `iphone:<userId>`**：不是项目，是一位成员自己的那条连接。同一份代码、同一张主机表，房间 id 当项目 id 用。
 *   至多一台主机；房间活着 = 这个人还在、还是这台 Studio 的成员、不是演示账号（`deps.privateRoomAlive`，主机侧每个入口与每一帧都问）；
 *   不往聊天里写系统消息，主机表变了不发 `remoteAssist` 帧，改告诉调用方（`deps.privateRoomChanged` ⇒ 这个人的 `plugins` 帧）。
 * - **手机（只给插件房间）**：hello 的 `agent.caps`（`live` = 能给手机实时画面）记在已接入的那条连接上、进主机表。
 *   `phoneOp`：主人的检查 / 绑定 / 释放 = 一条作业（当下的 `skills/remote-iphone/iphone.py` 作为作业文件，`python3 iphone.py check --json [--do …]`），等它结束、读 stdout 最后的 JSON。
 *   实时画面：Studio → 主机 `live{id,on:true,script,sha256,fps,scale,quality}` / `live{id,on:false}` / `liveIn{id,input}`（输入重建过，`phoneLiveInput`）/ `liveAck{id,seq}`；
 *   主机 → Studio `liveState{id,state,reason?,w?,h?}` 与**二进制帧** `[u32 BE 头长][头 JSON {t:"liveFrame",id,seq,w,h}][JPEG]` —— 二进制只收已接入那条连接上、
 *   帧头是 liveFrame 的（别的二进制照旧关 1003），会话 id 对得上才 ack 并转给 phone-view.ts（`RemoteLiveSink`）；一条连接至多一个会话，连接没了会话就没了。
 */
import { createHash, randomBytes, type Hash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, extname, join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { S2C } from "@genkiai-studio/shared/protocol";
import { parseIphoneRoom } from "@genkiai-studio/shared/staff";
import type { AskOption, IphoneDeleteReply, PhoneViewInput, RemoteArtifactInfo, RemoteBlockedMachine, RemoteHostCommands, RemoteHostInfo, RemoteJobInfo, RemoteJobLog, RemoteJobState, RemotePairIssue, RemotePhoneCheck, RemotePhoneOp } from "@genkiai-studio/shared/types";
import { createLogger } from "../log.js";
import { newId } from "../ids.js";
import { withdrawalReason, type AskRegistry } from "../internal-ask.js";
import { remoteHostsSection, remoteQuote, remoteToken } from "./prompt.js";
import { PhoneLocks } from "./phone-lock.js";
import { PhoneNotes, phoneJobArgsOk, phoneJobFileOk } from "./phone-notes.js";
import { PhoneHooks } from "./phone-hooks.js";
import {
  assistSegment,
  HOSTS_PER_PROJECT,
  isRetiredRemoteRoom,
  LABEL_MAX,
  machineBootOf,
  machineFingerprint,
  machinePubOf,
  normalizeLabel,
  normalizeMeta,
  PAIR_CODE_TTL_MS,
  RESERVED_SEGMENT_PREFIX,
  verifyMachineHello,
  type HelloVerdict,
  type RemoteHostIdentity,
  type RemoteHostMeta,
  type RemoteHostRecord,
  type RemoteHostTable,
  type RemoteReconnectRequest,
} from "./host-table.js";

const log = createLogger("remote-assist");

export const RA_LIMITS = Object.freeze({
  heartbeatMs: 20_000,
  offlineAfterMs: 60_000,
  lostAfterOfflineMs: 5 * 60_000,
  helloWaitMs: 10_000,
  /** 一条主机连接隔多久才再去盘上的主机表核一次（见 `socketCurrent`） */
  tableRecheckMs: 1_000,
  queuePerHost: 32,
  frameBytes: 256 * 1024,
  outChunkBytes: 64 * 1024,
  outBytesPerJob: 64 * 1024 * 1024,
  artifactPartBytes: 4 * 1024 * 1024,
  artifactBytes: 32 * 1024 * 1024,
  projectBytes: 2 * 1024 * 1024 * 1024,
  jobsPerProjectInMemory: 200,
  jobsPerHostInSnapshot: 20,
  logChunkBytes: 256 * 1024,
  logWaitMaxMs: 25_000,
  inboxTtlMs: 10 * 60_000,
  /** 席位 `requestId` 的回执：任务 / 上传离开内存之后还记多久、至多记几个（满了先丢最老的）。 */
  requestIdTtlMs: 10 * 60_000,
  requestIdsMax: 4096,
  /** 一台主机急停之后这么久不收它的新 run / shot：盖住急停前已经在路上的请求（AI 那一轮的 CLI 此刻还可能有一发没到）。 */
  emergencyFenceMs: 10_000,
  /** 2026-10-21 · genkiai-assist 守护的警告每台至多这么久往聊天里写一条；最近一次事件在主机信息里留这么久。 */
  guardWarnEveryMs: 10 * 60_000,
  guardShownMs: 60 * 60_000,
  /** 守护帧每台每分钟至多处理这么多条，超出的不记日志、不广播、不写聊天（已接入的主机也不能无限写库）。 */
  guardFramesPerMinute: 30,
  /** stop 每台每 `guardWarnEveryMs` 至多往聊天里写这么多条；同一个任务 id 的 stop 只收一次（记住最近这么多个 id）。 */
  guardStopNotices: 10,
  guardStopIdsKept: 64,
  /** 席位文件按片送（回调桥一个请求 ≤ 8 MiB、http.ts 的 JSON 正文 ≤ 2 MB ⇒ 1 MiB 原始字节 / 片，base64 后约 1.4 MB）。 */
  inboxChunkBytes: 1024 * 1024,
  inboxPerProject: 64,
  /** 席位 `get` 一次最多取这么多（回包整帧 base64 过回调桥，帧上限 16 MiB）。 */
  getChunkBytes: 4 * 1024 * 1024,
  jobTimeoutDefaultMs: 10 * 60_000,
  jobTimeoutMaxMs: 6 * 60 * 60_000,
  scriptBytes: 64 * 1024,
  filesPerJob: 16,
  artifactsPerJob: 32,
  hostsPerProject: HOSTS_PER_PROJECT,
  sweepMs: 10_000,
  broadcastCoalesceMs: 300,
  /** 2026-11-21 · 手机实时画面（`/ws/phoneview`）：主机发来的一帧 JPEG 至多这么大（genkiai-assist 自己先丢 > 240 KiB 的），头 JSON 至多这么大。 */
  liveFrameBytes: 240 * 1024,
  liveHeaderBytes: 1024,
  /** 每台每秒至多转这么多帧（helper 至多 15 fps；多出来的照回 liveAck、不转给观看端）。 */
  liveFramesPerSecond: 30,
  /** 手机检查 / 绑定 / 释放（`phoneOp`）的作业时限；HTTP 等到作业结束、至多再多等 `phoneOpGraceMs`。
   *  setup 加等待要在 100 s 以内：现网前面的 Cloudflare 约 100 s 就断开源站请求（524），作业还在跑、人却看到报错。 */
  phoneCheckMs: 45_000,
  phoneSetupMs: 80_000,
  phoneOpGraceMs: 10_000,
  /** 删整条连接（`deleteRoomConnection`）在主机上至多等这么久：先等这台上还没结束的手机作业，再等自己的 release（作业时限 + `phoneOpGraceMs`）。
   *  整条 DELETE 要在租户 relay 的 60 s（之后回 504）以内答；到点没结束的作业照常 term、5 s 后 kill（不再等它），接着收回主机。 */
  phoneDeleteWaitMs: 45_000,
  /** 删除里那一条 release 的作业时限上限（等过别的作业之后按剩下的时间再收短）。 */
  phoneDeleteReleaseMs: 35_000,
  /** 等完别的作业之后剩下的作业时限不到这么多 ⇒ 不再起 release（起了也跑不完）。 */
  phoneDeleteReleaseMinMs: 5_000,
  /** 等到超时还没结束的手机作业：先发 term，这么久之后还没到终态 ⇒ 再发 kill。 */
  phoneOpKillAfterMs: 5_000,
  /** 读 `iphone.py check` 的输出时只看 stdout 的最后这么多字节（结果在最后一行）。 */
  phoneOutTailBytes: 64 * 1024,
});

/** `deleteRoomConnection` 的结果：删了（释放那一步怎样）或没动（确认时看到的主机换了）。 */
export type RoomDeleteResult =
  | { ok: true; released: IphoneDeleteReply["released"]; message?: string; hostId: string | null }
  | { ok: false; code: "host_changed"; message: string };

/** 成员的 iPhone 插件房间（`iphone:<userId>`）至多一台主机（待接入的也算）。 */
export const HOSTS_PER_PRIVATE_ROOM = 1;
/** 房间 id 是不是成员的 iPhone 插件房间：名额、批准的办法、通知、启动命令按它分。 */
const isPrivateRoom = (projectId: string): boolean => parseIphoneRoom(projectId) !== null;

/** 五个发布目标的文件名（build.mjs / relay `/dl/` / 面板都用这一份）。 */
export const ASSIST_BINARIES = Object.freeze({
  windows: "genkiai-assist-windows-amd64.exe",
  linuxAmd64: "genkiai-assist-linux-amd64",
  linuxArm64: "genkiai-assist-linux-arm64",
  darwinArm64: "genkiai-assist-darwin-arm64",
  darwinAmd64: "genkiai-assist-darwin-amd64",
});
export const SHELLS = ["powershell", "cmd", "bash", "sh"] as const;
export type RemoteShell = (typeof SHELLS)[number];
/** 控制 WS 的关闭码：token 认不出（收回了 / 本来就没有）。主机见它 ⇒ 停掉在跑的、删本地状态、退出（不再重连）。 */
export const RA_CLOSE_UNAUTHORIZED = 4401;
/** 控制 WS 的关闭码：项目拒绝了这次重新接入（卡上点了 Deny，或还在拒绝冷却里）。主机见它 ⇒ 留着配对、退 5（服务管理器不再拉起）。 */
export const RA_CLOSE_DENIED = 4403;
/** 重新接入卡的四个选项（文字就是协议：ws-hub 按文字判谁能点、这里按文字认决定；web / iOS 的卡按 `ownerOnlyOptions` 置灰）。 */
export const RA_APPROVAL = Object.freeze({ allow: "Allow", trust: "Trust this machine", deny: "Deny", denyForever: "Permanently deny" });
/** 插件房间里主人作答用的四个词（`POST …/remote-assist/approval` 的 `decision`）→ 上面同一个决定。 */
const APPROVAL_DECISIONS: Readonly<Record<string, string>> = Object.freeze({ allow: RA_APPROVAL.allow, trust: RA_APPROVAL.trust, deny: RA_APPROVAL.deny, block: RA_APPROVAL.denyForever });
/**
 * 一份重新接入请求的标识（`RemoteHostInfo.approval.key`）：哪把密钥、哪次开机、什么时候第一次来问。主人作答时带回他看到的那一个；
 * 这三样有一样变了（换了密钥、又开了一次机、拒过之后再来问）就对不上，要他看过新的再答。
 */
const approvalKeyOf = (req: RemoteReconnectRequest): string => createHash("sha256").update(`${req.fp}\n${req.boot}\n${req.at}`, "utf8").digest("base64url").slice(0, 22);
const APPROVAL_OPTIONS: AskOption[] = [
  { label: RA_APPROVAL.allow, description: "Let it connect until it restarts" },
  { label: RA_APPROVAL.trust, description: "Allow now and do not ask again when it restarts" },
  { label: RA_APPROVAL.deny, description: "Refuse this time. It can ask again later" },
  { label: RA_APPROVAL.denyForever, description: "Delete this host and block this machine (owner only)" },
];
/** 席位请求的幂等键：8–64 个 `[A-Za-z0-9_-]`。 */
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** 产物 / 送去的文件名：一段、不藏目录、不以点开头（所以点开头的名字可以留给半截的临时文件）。 */
export const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,118}[A-Za-z0-9]$|^[A-Za-z0-9]$/;

export class RemoteAssistError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface RemoteRunSpec {
  title?: string;
  shell?: RemoteShell | null;
  script: string;
  cwd?: string | null;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** 先经 `acceptInbox` 送上来的文件（席位 `--file local=remote`）。 */
  files?: Array<{ name: string; fileId: string }>;
  /** 主机跑完后要带回来的产物（相对 cwd 的 glob）。 */
  artifacts?: string[];
  /** 幂等键（CLI 断线重发同一个 run 不会跑第二遍）。 */
  requestId?: string | null;
  /** 2026-11-24 · 只给 Studio 自己的推送记录作业（phone-notes.ts）：`poll` = 等到达的短作业，`read` = 读通知中心。不进主机的任务列表；席位面从不带它。 */
  system?: "poll" | "read";
}

interface Job {
  info: RemoteJobInfo;
  projectId: string;
  dir: string;
  spec: { shell: RemoteShell | null; script: string; cwd: string | null; env: Record<string, string>; timeoutMs: number; files: string[]; artifacts: string[] } | null;
  shot: { screen: number; format: "png" } | null;
  seen: { out: number; err: number };
  parts: Map<string, { next: number; of: number; tmp: string; bytes: number }>;
  waiters: Set<() => void>;
  bytes: number;
  /** 要过的停止信号：每次主机重连 hello 之后补发（任务还在途时），kill 盖过 term。 */
  signal: "term" | "kill" | null;
  /** 是急停停的（收尾时 error 写 `emergency stop`，AI 读得到为什么停）。 */
  estop: boolean;
  /** 2026-11-24 · Studio 自己的推送记录作业（`RemoteRunSpec.system`）：不进主机的任务列表。 */
  system?: "poll" | "read";
}
interface HostLive {
  id: string;
  projectId: string;
  ws: WebSocket | null;
  lastSeenAt: number | null;
  online: boolean;
  onlineSince: number | null;
  offlineSince: number | null;
  meta: RemoteHostMeta;
  enrolledAt: number;
  /** 任务 id，老的在前。 */
  jobs: string[];
  /** 已接入的那条连接是不认重新接入批准的老 genkiai-assist（hello 不带 machine）：面板标「请更新」。只在内存，接入时按那条 hello 定：新程序接入才清掉，等批准、被拒的不动它。 */
  outdated: boolean;
  /** 已接入那条连接的开机（新程序才有）：主人收回信任时留作 `approvedBoot`（这次开机批过了，下次开机才再问）。 */
  boot: string | null;
  /** 等批准的那条连接：不算在线、不派活、帧不处理、不顶掉已接入的 `ws`；批准时拿它的 hello 补走对账与 welcome。`seenAt` = 它最近一次有动静（sweep 掐死连接）。 */
  held: { ws: WebSocket; frame: Record<string, unknown>; boot: string; fp: string; seenAt: number } | null;
  /** 2026-10-21 · 机器内存占用（%），status / guard 帧带来；离线不报。 */
  memLoad: number | null;
  /** 2026-10-21 · 守护最近一次事件（`guard` 帧）与上一次把警告写进聊天的时刻（警告每台至多 `guardWarnEveryMs` 一条）。 */
  guard: { level: "warn" | "stop"; reason: string; at: number; jobId?: string } | null;
  guardWarnAt: number;
  /** 守护帧的每分钟计数窗口；stop 写聊天的计数窗口与已收过 stop 的任务 id（去重）。 */
  guardFrames: { at: number; n: number };
  guardStops: { at: number; n: number; ids: string[] };
  /** 升级了、还没发 hello 的连接：收回时与已接入 / 等批准的连接一起关。 */
  pendingHello: Set<WebSocket>;
  /** 2026-11-21 · 已接入那条连接的 hello 报的能力（`agent.caps`，`live` = 能给手机实时画面）。只在内存，接入时按那条 hello 定。 */
  caps: string[];
  /** 这条连接上开着的手机实时画面（每条连接至多一个，`live on` 新开就顶掉旧的）；连接断了 / 收到 `ended` / 关掉 ⇒ null。 */
  live: LiveSession | null;
  /** 实时画面帧的每秒计数窗口（超过 `liveFramesPerSecond` 的帧照回 ack、不转）。 */
  liveRate: { at: number; n: number };
}
/** 一个手机实时画面会话（`live on` 发出去到 `ended` / 关掉）：只有 id 对得上的帧才收；计数进 ended 那一行日志。 */
interface LiveSession {
  id: string;
  startedAt: number;
  frames: number;
  bytes: number;
  /** 没转出去的帧（过大 / 不是 JPEG / 超速）。 */
  dropped: number;
}

/** 手机实时画面的出口（phone-view.ts 的 `PhoneViewManager`）：主机发来的帧与状态、主机上下线 / 被收回都报给它。 */
export interface RemoteLiveSink {
  frame(projectId: string, hostId: string, liveId: string, f: { seq: number; w: number; h: number; jpeg: Buffer }): void;
  state(projectId: string, hostId: string, liveId: string, s: { state: "starting" | "live" | "ended"; reason: string | null; w: number | null; h: number | null }): void;
  /** `online` = 一条连接刚接入（含顶掉旧连接的重连）；`offline` = 已接入的连接没了；`dropped` = 主机被收回 / 删掉。 */
  hostChanged(projectId: string, hostId: string, why: "online" | "offline" | "dropped"): void;
}

/** `liveStart` 的结果：不成 ⇒ 码（offline / outdated / no_host / no_script / too_large）与一句给人看的话。 */
export type LiveStartResult = { ok: true; id: string } | { ok: false; code: "no_host" | "offline" | "outdated" | "no_script" | "too_large"; message: string };

const LIVE_KEYS: ReadonlySet<string> = new Set(["home", "lock", "volup", "voldown", "backspace", "enter"]);
const frac = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000 : null);
const msIn = (v: unknown, lo: number, hi: number, dflt: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v))) : dflt);
/** 手机上打字的上限（字符数，按码点）。 */
export const PHONE_TEXT_MAX = 1000;

/**
 * 观看端送来的一条手机输入 ⇒ 只留白名单字段、逐项钳制后**重建**的对象（不认识 / 形状不对 ⇒ null）。原始 JSON 绝不转给主机：
 * 坐标是画面的比例 0..1（钳到区间、留 4 位小数），时长钳到 `iphone.py live` 认的区间，文字去掉控制字符（换行与 tab 留着）、至多 1000 字，键只认六个。
 */
export function phoneLiveInput(raw: unknown): PhoneViewInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  switch (r["t"]) {
    case "tap": {
      const x = frac(r["x"]);
      const y = frac(r["y"]);
      return x === null || y === null ? null : { t: "tap", x, y };
    }
    case "long": {
      const x = frac(r["x"]);
      const y = frac(r["y"]);
      return x === null || y === null ? null : { t: "long", x, y, ms: msIn(r["ms"], 300, 5000, 800) };
    }
    case "swipe": {
      const x1 = frac(r["x1"]);
      const y1 = frac(r["y1"]);
      const x2 = frac(r["x2"]);
      const y2 = frac(r["y2"]);
      return x1 === null || y1 === null || x2 === null || y2 === null ? null : { t: "swipe", x1, y1, x2, y2, ms: msIn(r["ms"], 50, 5000, 250) };
    }
    case "text": {
      if (typeof r["text"] !== "string") return null;
      const text = [...r["text"].replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")].slice(0, PHONE_TEXT_MAX).join("");
      return text ? { t: "text", text } : null;
    }
    case "key": {
      const key = r["key"];
      return typeof key === "string" && LIVE_KEYS.has(key) ? { t: "key", key: key as Extract<PhoneViewInput, { t: "key" }>["key"] } : null;
    }
    default:
      return null;
  }
}
/** hello 的 `agent.caps`：至多 16 个、每个 1–24 个 `[a-z0-9_-]`，别的丢掉。 */
const capsOf = (frame: Record<string, unknown>): string[] => {
  const raw = ((frame["agent"] ?? {}) as Record<string, unknown>)["caps"];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((c): c is string => typeof c === "string" && /^[a-z0-9_-]{1,24}$/.test(c)))].slice(0, 16);
};
/** 主机报来的一句话（状态原因 / 手机名）：去控制字符、收空白、截断。 */
const cleanLine = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

export interface RemoteAssistDeps {
  dataDir: string;
  table: RemoteHostTable;
  broadcast: (projectId: string, frame: S2C) => void;
  projectName: (projectId: string) => string | null;
  /** 配对页（这台 Studio 的公网 https 地址）与下载根（relay 的 `/dl/`）；缺一 ⇒ 能力关着（`preview-caps.remote=false`、面板不显示入口）。 */
  urls: () => { joinBase: string; downloadBase: string } | null;
  now?: () => number;
  /** 每项目磁盘账上限；缺省 `RA_LIMITS.projectBytes`（冒烟用小值验配额）。 */
  projectBytesLimit?: number;
  /** 重新接入卡的询问卡注册表（studio.ts 给同一个 `asks`）。缺席（冒烟的小 manager）⇒ 照样 hold，只是没有卡。 */
  asks?: Pick<AskRegistry, "registerLocal" | "withdraw">;
  /** 卡上的决定在项目聊天里落一行系统消息（ws-hub `remoteAssistNotice`，照急停的做法）。插件房间没有聊天，不经它。 */
  notice?: (projectId: string, text: string, tone: "success" | "warn" | "danger") => void;
  /** 插件房间（`iphone:<userId>`）有主机来问重新接入：只推给这位成员（studio.ts）。缺席 ⇒ 不推。 */
  pushRoomOwner?: (projectId: string, body: string) => void;
  /** 这台 Studio 此刻全部的房间 id（项目 id 与每位成员的 `iphone:<userId>`）：配对前的撞名检查（`assertNoNameClash`）用。缺席 ⇒ 不查。 */
  roomIds?: () => Iterable<string>;
  /** 插件房间（`iphone:<userId>`）活着吗：这个人还在、还是这台 Studio 的成员、不是演示账号（studio.ts 接库）。主机侧的每个入口都先问它（`roomAlive`）；
   *  不活 ⇒ 按「已收回」拒。缺席 ⇒ 插件房间一律不活。项目不经它。 */
  privateRoomAlive?: (projectId: string) => boolean;
  /** 插件房间的主机表变了（主机上下线、等批准、建了、删了）：studio.ts 据此给这位成员重发 `plugins` 帧。缺席 ⇒ 不通知。 */
  privateRoomChanged?: (projectId: string) => void;
  /** 2026-11-21 · `skills/remote-iphone/iphone.py` 的路径（studio.ts 按发布树 `platformSkillsDir` 拼）：手机检查作业与实时画面都送这一份。缺席 ⇒ 这两样不可用。 */
  iphoneScriptPath?: string;
  /** 2026-11-24 · 手机操作锁（phone-lock.ts）问「这一方的席位此刻有没有轮在跑」：`staff:<id>` ⇒ 那只 Assistant 的席位（studio.ts 接 StaffManager）。缺席 ⇒ 一律不忙。 */
  seatBusy?: (partyId: string) => boolean;
  /** 2026-11-24 · 这一方还用得了主人的 iPhone 吗（Assistant 被共享了 ⇒ 不能）：不能的持锁方当场放锁、排队的出队。缺席 ⇒ 一律能。 */
  seatEligible?: (partyId: string) => boolean;
  /** 2026-11-24 · 开推送记录（phone-notes.ts：插件房间常驻到达作业、读通知中心）。只有 studio.ts 开；冒烟的小 manager 缺省不开。 */
  phoneNotes?: boolean;
  /** 2026-11-24 · 推送 hook（phone-hooks.ts）怎么起 Assistant 的轮：投递、撤掉排队的上一发、能不能触发。缺席 ⇒ 没有 hook。 */
  phoneHooks?: Pick<import("./phone-hooks.js").PhoneHooksDeps, "deliver" | "dropQueued" | "eligible" | "confirm">;
}

/** 配置 → 两个公网地址；publicUrl 不是 https 或没有下载根（config.ts `assistDownloadBase`：自节点自托管的 `<publicUrl>/dl`，否则门户的 `/dl`）⇒ null（能力关着）。 */
export function remoteAssistUrlsOf(cfg: { publicUrl: string | null; assistDownloadBase: string | null }): { joinBase: string; downloadBase: string } | null {
  const pub = (cfg.publicUrl ?? "").replace(/\/+$/, "");
  const download = (cfg.assistDownloadBase ?? "").replace(/\/+$/, "");
  if (!/^https:\/\/[^/]+$/i.test(pub) || !/^https:\/\/[^/]+(\/[^/]+)*$/i.test(download)) return null;
  return { joinBase: pub, downloadBase: download };
}

const FINISHED: ReadonlySet<RemoteJobState> = new Set(["done", "failed", "killed", "timeout", "lost"]);
/** 手机作业的结果里由 Studio 判的那几种缺项（主机不在、没有 python3、作业没成 / 超时）：有它们 ⇒ iphone.py 没把这一步做完。 */
const PHONE_OP_STUDIO_CODES: ReadonlySet<string> = new Set(["host_offline", "no_python", "host_failed"]);
/** 手机作业的命令 → 哪一步（`phoneOp` 起的命令：`python3 iphone.py check --json [--do setup|release]`）；不是这种命令 ⇒ null。 */
const phoneOpOfScript = (script: string): RemotePhoneOp | null =>
  /^python3 iphone\.py check --json --do release$/.test(script) ? "release" : /^python3 iphone\.py check --json --do setup$/.test(script) ? "setup" : /^python3 iphone\.py check --json$/.test(script) ? "check" : null;
/** exit 帧（或 hello 里已结束任务的 `exit`）→ 终态。 */
const stateOfExit = (code: number | null, signal: string | null, error: string | null): RemoteJobState =>
  signal === "timeout" ? "timeout" : signal ? "killed" : error && code === null ? "failed" : code === 0 ? "done" : "failed";
const sha256File = (path: string): string => {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
};
const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".txt": "text/plain", ".log": "text/plain", ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv", ".xml": "text/xml", ".html": "text/html", ".pdf": "application/pdf", ".zip": "application/zip",
};
export const artifactTypeOf = (name: string): string => MIME[extname(name).toLowerCase()] ?? "application/octet-stream";
const lastLineOf = (chunk: Buffer): string | null => {
  const text = chunk.toString("utf8");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1]!.slice(0, 200) : null;
};

export class RemoteAssistManager {
  readonly root: string;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: RA_LIMITS.frameBytes });
  private readonly hosts = new Map<string, HostLive>();
  private readonly jobs = new Map<string, Job>();
  private readonly projectBytes = new Map<string, number>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  /** 席位送来的文件（按片收齐、核过 sha256 才 `complete`）；字节记在项目账上，认领进任务时转到任务名下。 */
  private readonly inbox = new Map<string, { projectId: string; name: string; path: string; bytes: number; at: number; hash: Hash; complete: boolean }>();
  /** `<项目>:<动作>:<requestId>` → 第一次做出来的任务 / 上传 id（老的在前）；`at` = 最近一次还认得这个 id 的时刻。 */
  private readonly requests = new Map<string, { id: string; at: number }>();
  private readonly requestsFile: string;
  /** 主机 → 急停闸到期时刻（`emergencyStop`）。 */
  private readonly fences = new Map<string, number>();
  /** 主机 → 它那张开着的重新接入卡（每台至多一张；`fp` = 卡上写的那把密钥）。 */
  private readonly cards = new Map<string, { askId: string; fp: string }>();
  /** 正在按「Permanently deny」收回的主机：dropHost 给它的连接发 `bye revoked permanent`。 */
  private readonly permanent = new Set<string>();
  /** 已经为它记过 WARN 的不活房间（每间只记一次，房间又活了就摘）。 */
  private readonly deadRooms = new Set<string>();
  private readonly sweeper: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private readonly bytesLimit: number;
  private closed = false;
  /** 手机实时画面的出口（phone-view.ts，studio.ts 装好之后 `attachLiveSink`）；没装 ⇒ 帧照回 ack、不转。 */
  private liveSink: RemoteLiveSink | null = null;
  /**
   * 主机 → 它的手机检查 / 绑定 / 释放作业的 id。同一台一次只跑一个（第二个 409 `phone_busy`），而且按**作业**算、不按 HTTP 请求算：
   * 请求等到超时返回了，作业可能还排在主机上 / 还在跑（绑定随时可能变），所以作业到终态或离开内存（主机被收回 / 删）之前一直占着。
   * lost 不占（不然主机一直不回来就永远卡住），但 id 留着：主机重连说它还在跑、被改回 running 时，它又占上（同时收补发的 kill）。
   */
  private readonly phoneBusy = new Map<string, Set<string>>();
  /** 插件房间 → 在做的「删掉整条连接」（`deleteRoomConnection`）：同一间房的删除一个做完才做下一个。 */
  private readonly roomDeletes = new Map<string, Promise<unknown>>();
  /** 正在被删的主机：删除在途时人面不再起新的手机作业（`phoneOp` 回 409 phone_busy），删除自己的 release 例外。 */
  private readonly deletingHosts = new Set<string>();
  /** 2026-11-24 · 插件房间的手机操作锁（phone-lock.ts）：席位的 `run` 先过它（routes.ts），推送记录借它插空。 */
  readonly phoneLocks: PhoneLocks;
  /** 2026-11-24 · 插件房间的推送记录（phone-notes.ts）；没开（`deps.phoneNotes` 不为真、或没有 iphone.py）⇒ null。 */
  readonly phoneNotes: PhoneNotes | null;
  /** 2026-11-24 · 推送 hook（phone-hooks.ts）：推送记录开着且 studio.ts 给了投递口才有。 */
  readonly phoneHooks: PhoneHooks | null;

  constructor(private readonly deps: RemoteAssistDeps) {
    this.now = deps.now ?? Date.now;
    this.bytesLimit = deps.projectBytesLimit ?? RA_LIMITS.projectBytes;
    this.root = join(deps.dataDir, "remote-assist");
    // 任务只活在内存里：上一任进程留下的目录没人认领，整个清掉再起
    rmSync(this.root, { recursive: true, force: true });
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    // 回执活过重启：上一任接下的 run 若回包没送到，重启后的重发要认得出（它的任务已不在 ⇒ 409 request_done）
    this.requestsFile = join(deps.dataDir, "remote-assist-requests.json");
    this.loadRequests();
    deps.table.onTokenInvalidated((hostId, why) => this.dropHost(hostId, why));
    this.sweeper = setInterval(() => this.sweep(), RA_LIMITS.sweepMs);
    this.sweeper.unref();
    this.phoneLocks = new PhoneLocks({
      busy: (partyId) => deps.seatBusy?.(partyId) ?? false,
      eligible: (partyId) => deps.seatEligible?.(partyId) ?? true,
      jobLive: (jobId) => {
        const job = this.jobs.get(jobId);
        return !!job && !FINISHED.has(job.info.state);
      },
      now: this.now,
    });
    this.phoneNotes =
      deps.phoneNotes && deps.iphoneScriptPath
        ? new PhoneNotes({
            dataDir: deps.dataDir,
            locks: this.phoneLocks,
            rooms: () => this.phoneRoomsOnline(),
            roomAlive: (room) => this.roomAlive(room),
            startJob: (room, hostId, args, title, timeoutMs, system, files) => this.systemPhoneJob(room, hostId, args, title, timeoutMs, system, files),
            dropJob: (room, jobId) => {
              const job = this.jobs.get(jobId);
              if (job && job.projectId === room && job.system && FINISHED.has(job.info.state)) this.dropJob(jobId);
            },
            finished: async (room, jobId, ms) => {
              const job = this.jobs.get(jobId);
              if (!job || job.projectId !== room) return null;
              if (ms > 0) await this.waitFinished(job, ms);
              // 读通知中心的结果在产物 notes.json 里（iphone.py 封顶 200 KiB）：有就拿它当 out
              const art = job.system === "read" ? this.artifactOf(room, jobId, "notes.json") : null;
              const out = art && art.info.bytes <= 1024 * 1024 ? readFileSync(art.path, "utf8") : this.tailLog(job, "out", RA_LIMITS.phoneOutTailBytes);
              // 失败行要答「为什么、跑了多久」（Bug qmx8ejldc）：作业记录里的退出码、收尾原因（被哪个信号停 / 起不来）与起止时刻一并交出
              const runMs = job.info.startedAt !== null && job.info.endedAt !== null ? job.info.endedAt - job.info.startedAt : null;
              return { state: job.info.state, out, err: this.tailLog(job, "err", 16 * 1024), exit: job.info.exit, error: job.info.error ?? null, ms: runMs };
            },
            stopJob: (room, jobId) => {
              try {
                this.signal(room, jobId, "term");
              } catch {
                /* 已经结束 */
              }
            },
            now: this.now,
            onRecorded: (room, notes) => this.phoneHooks?.onRecorded(room, notes),
          })
        : null;
    const notes = this.phoneNotes;
    this.phoneHooks =
      notes && deps.phoneHooks
        ? new PhoneHooks({ dataDir: deps.dataDir, ...deps.phoneHooks, recordsSince: (room, seq) => notes.recordsSince(room, seq), generation: (room) => notes.generation(room), now: this.now })
        : null;
  }

  /** 推送记录用：此刻在线、已接入的插件房间主机（每间房至多一台）。 */
  private phoneRoomsOnline(): Array<{ room: string; hostId: string }> {
    const out: Array<{ room: string; hostId: string }> = [];
    for (const host of this.hosts.values()) {
      if (!isPrivateRoom(host.projectId) || !host.online || !host.ws || host.ws.readyState !== WebSocket.OPEN) continue;
      if (!this.roomAlive(host.projectId) || this.deletingHosts.has(host.id)) continue;
      const row = this.deps.table.get(host.id);
      if (!row || row.pending || row.projectId !== host.projectId) continue;
      out.push({ room: host.projectId, hostId: host.id });
    }
    return out;
  }

  /**
   * 推送记录的作业（插件房间）：带上 Studio 这份 iphone.py，在这台主机上跑 `python3 iphone.py <args>`。`args` 只来自 phone-notes.ts，只认 `phoneJobArgsOk` 的三种形状；
   * 另带的作业文件只认 `phoneJobFileOk`（`clear.txt`：`keyOf` 的哈希与份数，不上命令行）。
   * 主机不在线 / 没有 iphone.py / 排不进 ⇒ null。作业照常进主机的任务表（主人在 Plugins › iPhone 看得到）。
   */
  private systemPhoneJob(room: string, hostId: string, args: string, title: string, timeoutMs: number, system: "poll" | "read", extra: Array<{ name: string; text: string }> = []): string | null {
    if (!isPrivateRoom(room) || !phoneJobArgsOk(args) || !extra.every((f) => phoneJobFileOk(f.name, f.text))) return null;
    const script = this.iphoneScript();
    if (!script) return null;
    try {
      const file = this.acceptInboxChunk(room, { name: "iphone.py", fileId: null, off: 0, data: script.buf, final: true, sha256: script.sha256 });
      const files = [{ name: "iphone.py", fileId: file.fileId }];
      for (const f of extra) {
        const data = Buffer.from(f.text, "utf8");
        files.push({ name: f.name, fileId: this.acceptInboxChunk(room, { name: f.name, fileId: null, off: 0, data, final: true, sha256: createHash("sha256").update(data).digest("hex") }).fileId });
      }
      // 读通知中心的结果走产物（notes.json），不走输出：主机终端的输出预览里看不到它
      return this.run(room, hostId, { title, script: `python3 iphone.py ${args}`, files, timeoutMs, system, artifacts: system === "read" ? ["notes.json"] : [] }).id;
    } catch (err) {
      log.warn("iphone notifications job not started", { room, hostId, title, err: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  enabled(): boolean {
    return this.deps.urls() !== null;
  }

  // ─── 主人 / 席位面 ───────────────────────────────────────────────────

  /**
   * 「Create」（Ethan 2026-10-12：点了就进 n/6）：登记一台待接入主机（占名额、可带备注名与系统）并签一枚绑在它身上的配对码；
   * 项目内已有同名 ⇒ 409 `label_taken`，满员 ⇒ 409 `host_limit`，都不建。带 `hostId` ⇒ 给那台待接入主机换一枚新码（旧码作废）。
   */
  pair(projectId: string, issuedBy: string, opts: { label?: unknown; os?: unknown; arch?: unknown; hostId?: unknown } = {}): RemotePairIssue {
    const urls = this.deps.urls();
    if (!urls) throw new RemoteAssistError(503, "remote_unavailable", "Remote Instance needs this Studio's public https address and the portal download address");
    if (!this.roomAlive(projectId)) throw new RemoteAssistError(404, "no_project", "Project does not exist");
    this.assertNoNameClash(projectId);
    if (typeof opts.hostId === "string" && opts.hostId) {
      const row = this.deps.table.get(opts.hostId);
      if (!row || row.projectId !== projectId) throw new RemoteAssistError(404, "no_host", "that host is not in this project");
      const r = this.deps.table.reissue(row.id, issuedBy);
      if (r === "no_host") throw new RemoteAssistError(404, "no_host", "that host is not in this project");
      if (r === "paired") throw new RemoteAssistError(409, "host_paired", "that host is already connected");
      return { ...this.issueOf(urls, projectId, r.code, r.expiresAt, this.deps.table.countOf(projectId)), label: row.label, hostId: row.id };
    }
    const label = this.labelOf(opts.label);
    const os = opts.os === "windows" || opts.os === "linux" || opts.os === "darwin" ? opts.os : "";
    // macOS 缺省 arm64（Apple silicon），Linux 缺省 amd64
    const arch = os === "windows" ? "amd64" : os === "linux" ? (opts.arch === "arm64" ? "arm64" : "amd64") : os === "darwin" ? (opts.arch === "amd64" ? "amd64" : "arm64") : "";
    // 插件房间一台封顶（待接入的也算）：要换一台先删掉现有的
    if (isPrivateRoom(projectId) && this.deps.table.countOf(projectId) >= HOSTS_PER_PRIVATE_ROOM) {
      throw new RemoteAssistError(409, "remote_room_limit", "You already have a connection. Delete it before you create another.");
    }
    const r = this.deps.table.create(projectId, issuedBy, { label, os, arch });
    if (!r.ok && r.code === "host_limit") throw new RemoteAssistError(409, "host_limit", `This project already has ${RA_LIMITS.hostsPerProject} hosts — delete one first`);
    if (!r.ok) throw new RemoteAssistError(409, "label_taken", `Another host in this project is already called "${label}"`);
    this.scheduleBroadcast(projectId);
    log.info("remote host created", { projectId, hostId: r.id, os: os || null });
    return { ...this.issueOf(urls, projectId, r.code, r.expiresAt, this.deps.table.countOf(projectId)), label: r.label, hostId: r.id };
  }

  /**
   * 配对前的撞名检查：成员的插件房间 `iphone:<userId>` 与 `iphone_<userId>` 这类项目在 genkiai-assist 的机器上落成同一个名字（`assistSegment`：配对目录、
   * 单元 / LaunchAgent 标签），同一个系统账户里会互相顶掉。只查这一对：这个房间的名字以 `iphone_` 起头时，另一类房间（插件房间 ↔ 项目）里
   * 有同名（不分大小写）的 ⇒ 409 `remote_room_conflict`。新项目已不许用这种 id（projects.ts），这里兜住老项目与插件房间两头。
   */
  private assertNoNameClash(projectId: string): void {
    const mine = assistSegment(projectId).toLowerCase();
    if (!mine.startsWith(RESERVED_SEGMENT_PREFIX)) return;
    for (const other of this.deps.roomIds?.() ?? []) {
      if (other === projectId || isPrivateRoom(other) === isPrivateRoom(projectId)) continue;
      if (assistSegment(other).toLowerCase() === mine) {
        throw new RemoteAssistError(409, "remote_room_conflict", "A project id conflicts with the name of an iPhone plugin connection. Rename or remove that project first.");
      }
    }
  }

  /**
   * 主机侧入口的房间闸：插件房间要此刻活着（`deps.privateRoomAlive`：这个人还在、还是成员、不是演示账号）；退役的 `staff:` 房间一律不活
   * （`isRetiredRemoteRoom`，不看开机迁移有没有把它的行清掉）；项目一律放行。不活 ⇒ 调用方按「已收回」拒（token 认不出 ⇒ 主机得到 4401、码无效、
   * 主机不在、不 welcome、不派任务、每一帧都拒），WARN 每间记一次。成员离开时他的主机已经收回（`revokeRoom`）；没收到的残留行在每个入口都被拒，是死的。
   */
  private roomAlive(projectId: string): boolean {
    if (!isPrivateRoom(projectId) && !isRetiredRemoteRoom(projectId)) return true;
    if (isPrivateRoom(projectId) && this.deps.privateRoomAlive?.(projectId)) {
      this.deadRooms.delete(projectId);
      return true;
    }
    if (!this.deadRooms.has(projectId)) {
      this.deadRooms.add(projectId);
      log.warn("remote assist room is gone; its hosts and pairing codes are refused", { projectId });
    }
    return false;
  }

  /** 主人或席位 AI（`genkiai-remote rename`）改备注名（空 = 清掉，界面退回主机名）；`by` 只进日志。 */
  rename(projectId: string, hostId: string, raw: unknown, by = "owner"): RemoteHostInfo {
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId) throw new RemoteAssistError(404, "no_host", "that host is not paired with this project");
    const label = this.labelOf(raw);
    const r = this.deps.table.setLabel(hostId, label);
    if (r === "no_host") throw new RemoteAssistError(404, "no_host", "that host is not paired with this project");
    if (r === "taken") throw new RemoteAssistError(409, "label_taken", `Another host in this project is already called "${label}"`);
    // 在线的主机当场换控制台标题（离线的下次 welcome 带上）
    const live = this.hosts.get(hostId);
    if (live) this.send(live, { t: "label", label });
    this.scheduleBroadcast(projectId);
    log.info("remote host renamed", { projectId, hostId, label: label || null, by });
    return this.hostsOf(projectId, { withOutput: true }).find((h) => h.id === hostId)!;
  }

  private labelOf(raw: unknown): string {
    if (raw !== undefined && raw !== null && typeof raw !== "string") throw new RemoteAssistError(400, "bad_label", "label must be a string");
    if (typeof raw === "string" && [...raw.trim()].length > LABEL_MAX) throw new RemoteAssistError(400, "bad_label", `label is limited to ${LABEL_MAX} characters`);
    return normalizeLabel(raw);
  }

  /** 配对页（`GET /remote-assist/join/<code>`）：对一枚已铸的码重算同一份指令（不再铸码）。 */
  pairPreview(projectId: string, code: string, expiresAt: number): RemotePairIssue {
    const urls = this.deps.urls();
    if (!urls) throw new RemoteAssistError(503, "remote_unavailable", "Remote Instance needs this Studio's public https address and the portal download address");
    return { ...this.issueOf(urls, projectId, code, expiresAt, this.deps.table.countOf(projectId)), label: this.deps.table.peekCode(code)?.label ?? "" };
  }

  private issueOf(urls: { joinBase: string; downloadBase: string }, projectId: string, code: string, expiresAt: number, used: number): Omit<RemotePairIssue, "label"> {
    const joinUrl = `${urls.joinBase}/remote-assist/join/${code}`;
    return {
      code,
      expiresAt,
      joinUrl,
      downloadBase: urls.downloadBase,
      binaries: { ...ASSIST_BINARIES },
      // 先切到主目录：新开的终端可能落在不可写的目录（Windows 上常是 C:\WINDOWS\System32 ⇒ curl 23）。
      // 先下到 `.part` 再换名：一台机器可以配多个项目（每个项目一个 genkiai-assist 进程），主目录里那份可能正在跑，
      // 直接写它会失败（Linux ETXTBSY、Windows 文件锁），第二个项目就配不上（review #19）。
      // Linux / macOS：`mv -f` 只换目录项，跑着的进程继续用旧文件。Windows：跑着的 exe 不能覆盖，换名失败就静默跳过、用现有的 exe 配对。
      // Windows PowerShell 5.1 没有 `&&`，用 `if ($?)` 让下载失败时不再跑后半句。
      commands: {
        windows: `cd $HOME; curl.exe -fsSLo genkiai-assist.part.exe ${urls.downloadBase}/${ASSIST_BINARIES.windows}; if ($?) { Move-Item -Force genkiai-assist.part.exe genkiai-assist.exe -ErrorAction SilentlyContinue; .\\genkiai-assist.exe --join ${joinUrl} }`,
        linuxAmd64: `cd ~ && curl -fsSLo genkiai-assist.part ${urls.downloadBase}/${ASSIST_BINARIES.linuxAmd64} && chmod +x genkiai-assist.part && mv -f genkiai-assist.part genkiai-assist && ./genkiai-assist --join ${joinUrl}`,
        linuxArm64: `cd ~ && curl -fsSLo genkiai-assist.part ${urls.downloadBase}/${ASSIST_BINARIES.linuxArm64} && chmod +x genkiai-assist.part && mv -f genkiai-assist.part genkiai-assist && ./genkiai-assist --join ${joinUrl}`,
        darwinArm64: `cd ~ && curl -fsSLo genkiai-assist.part ${urls.downloadBase}/${ASSIST_BINARIES.darwinArm64} && chmod +x genkiai-assist.part && mv -f genkiai-assist.part genkiai-assist && ./genkiai-assist --join ${joinUrl}`,
        darwinAmd64: `cd ~ && curl -fsSLo genkiai-assist.part ${urls.downloadBase}/${ASSIST_BINARIES.darwinAmd64} && chmod +x genkiai-assist.part && mv -f genkiai-assist.part genkiai-assist && ./genkiai-assist --join ${joinUrl}`,
      },
      hosts: { used, limit: this.limitOf(projectId) },
    };
  }

  /** 配对页用：码属于哪个项目（名字给人看）；`plugin` = 它是一位成员的 iPhone 插件房间（页上的话不同）。 */
  peekCode(code: string): { projectId: string; projectName: string; expiresAt: number; label: string; plugin: boolean } | null {
    const hit = this.deps.table.peekCode(code);
    if (hit && !this.roomAlive(hit.projectId)) return null;
    return hit ? { ...hit, projectName: this.deps.projectName(hit.projectId) ?? hit.projectId, plugin: isPrivateRoom(hit.projectId) } : null;
  }

  /**
   * 配对码换主机 token。新程序带 `machine{pub}` 与这次开机的 `boot`：公钥形状不对 ⇒ `bad_machine`（码不花）；这把密钥被项目永久拒绝过 ⇒
   * `machine_denied`（码不花）；否则公钥与开机一起记在主机上 —— 配完的第一条连接（同一次开机）不再问。老程序不带 ⇒ 照旧。
   */
  enroll(
    code: string,
    meta: Partial<RemoteHostMeta>,
    identity: { machine?: unknown; boot?: unknown } = {},
  ): { ok: true; hostId: string; token: string; label: string; project: { id: string; name: string } } | { ok: false; code: "bad_code" | "host_limit" | "machine_denied" | "bad_machine" } {
    let machine: { pub: string; fp: string; boot: string } | null = null;
    if (identity.machine !== undefined && identity.machine !== null) {
      const pub = typeof identity.machine === "object" ? (identity.machine as Record<string, unknown>)["pub"] : undefined;
      const raw = machinePubOf(pub);
      if (!raw) return { ok: false, code: "bad_machine" };
      machine = { pub: pub as string, fp: machineFingerprint(raw), boot: machineBootOf(identity.boot) };
    }
    // 码属于一间已经不活的插件房间 ⇒ 与无效的码一样（码不花）
    const target = this.deps.table.peekCode(code);
    if (target && !this.roomAlive(target.projectId)) return { ok: false, code: "bad_code" };
    const r = this.deps.table.enroll(code, meta, machine);
    if (!r.ok) {
      if (r.code === "machine_denied") log.warn("remote host enroll refused: this machine was permanently denied", { fingerprint: machine?.fp ?? null });
      return r;
    }
    this.liveOf({ id: r.id, projectId: r.projectId });
    this.scheduleBroadcast(r.projectId);
    log.info("remote host enrolled", { projectId: r.projectId, hostId: r.id, os: meta.os ?? null, arch: meta.arch ?? null, fingerprint: machine?.fp ?? null });
    return { ok: true, hostId: r.id, token: r.token, label: this.deps.table.get(r.id)?.label ?? "", project: { id: r.projectId, name: this.deps.projectName(r.projectId) ?? r.projectId } };
  }

  /** 主机 token → 身份（WS 升级与数据面都经这里）：认不出、或它的插件房间已经不活 ⇒ null（与收回同样拒）。 */
  identityOf(token: string): RemoteHostIdentity | null {
    const identity = this.deps.table.hostOf(token);
    return identity && this.roomAlive(identity.projectId) ? identity : null;
  }

  /** 主机表（每台最近 20 条任务）。缺省不带输出（广播 / 进房快照 / 成员）；`withOutput` 只给主人与席位的读口。 */
  /** 席位每轮开头的主机现状段（prompt.ts；广播口径、不带输出）；项目没配主机 ⇒ ""。 */
  promptSection(projectId: string): string {
    return remoteHostsSection(this.hostsOf(projectId), this.limitOf(projectId), this.now());
  }

  /** 这个房间能配几台：项目 `RA_LIMITS.hostsPerProject`，插件房间 `HOSTS_PER_PRIVATE_ROOM`。 */
  limitOf(projectId: string): number {
    return isPrivateRoom(projectId) ? HOSTS_PER_PRIVATE_ROOM : RA_LIMITS.hostsPerProject;
  }

  /** `withApproval`：只给插件房间的主人自己读主机表时用（http.ts 的人面路由）—— 等他决定的那份请求带上 `approval {key, text}`。席位面、提示词都不带。
   *  退役的 `staff:` 房间不列主机（表里留着的行是死的）。 */
  hostsOf(projectId: string, opts: { withOutput?: boolean; withApproval?: boolean } = {}): RemoteHostInfo[] {
    if (isRetiredRemoteRoom(projectId)) return [];
    return this.deps.table.hostsOf(projectId).map((row) => {
      // 待接入：还没有连接与任务（不建 HostLive —— 接入时从表里现建）
      if (row.pending) return { id: row.id, label: row.label, name: "", os: row.os, arch: row.arch, user: "", version: "", online: false, lastSeenAt: null, enrolledAt: row.enrolledAt, jobs: [], pending: true };
      const live = this.liveOf(row, row);
      const jobs = live.jobs
        .map((id) => this.jobs.get(id))
        .filter((j): j is Job => !!j && !j.system)
        .map((j) => j.info)
        .slice(-RA_LIMITS.jobsPerHostInSnapshot)
        .reverse()
        .map(({ lastLine, ...j }) => ({ ...j, ...(opts.withOutput && lastLine ? { lastLine } : {}), artifacts: [...j.artifacts], bytes: { ...j.bytes } }));
      const os = live.meta.os || row.os;
      const arch = live.meta.arch || row.arch;
      // 重新接入批准（Ethan 2026-10-13）：等批准 / 老程序 / 信任过 / 指纹 / 下次怎么启动与更新 —— 只在有值时带（老客户端、老冒烟的形状不变）。
      // 指纹：挂着请求 ⇒ 正在问的那把（密钥变了时面板与聊天卡写同一个），否则批准过的那把
      const fingerprint = row.request?.fp ?? row.machine?.fp;
      const commands = this.commandsOf(projectId, os, arch);
      return {
        id: row.id,
        label: row.label,
        name: live.meta.name || row.name,
        os,
        arch,
        user: live.meta.user || row.user,
        version: live.meta.version || row.version,
        online: live.online,
        lastSeenAt: live.lastSeenAt,
        enrolledAt: row.enrolledAt,
        jobs,
        ...(row.request ? { awaiting: { since: row.request.at, keyChanged: row.request.keyChanged } } : {}),
        ...(row.request && opts.withApproval && isPrivateRoom(projectId) ? { approval: { key: approvalKeyOf(row.request), text: this.cardText(row, row.request) } } : {}),
        ...(live.outdated ? { outdated: true } : {}),
        ...(row.trusted ? { trusted: true } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        ...(commands ? { commands } : {}),
        ...(live.online && live.memLoad !== null ? { memLoad: live.memLoad } : {}),
        ...(live.guard && this.now() - live.guard.at < RA_LIMITS.guardShownMs ? { guard: { ...live.guard } } : {}),
        ...(live.caps.length ? { caps: [...live.caps] } : {}),
      };
    });
  }

  /**
   * 已接入主机下次怎么启动 / 怎么更新（Windows 登录时由任务计划程序自启、主目录里有 restart.bat，Ethan 2026-10-20；Linux 默认装用户服务；macOS 装 LaunchAgent，登录时自启）。
   * 只动这一个项目：同一台机器可以配多个项目（每个项目一个 genkiai-assist），另起一份同项目的，接入时顶掉在跑的那份（`replaced`，
   * 它按正常退出收尾任务；等批准期间老的那份照常干活），别的项目不受影响（review #22）。所以 Windows 的启动命令只起本项目、不跑 restart.bat
   * （restart.bat 起全部配对，留给重启后双击）。
   * 更新 = 下最新的 genkiai-assist 换掉主目录那份、用保存的配对再起（不需要新码）。Windows 跑着的 exe 不能覆盖、能改名：
   * 先把它改成 `genkiai-assist.old-<时刻>.exe`（别的项目的那份接着跑旧文件，新程序下次启动时删掉不再跑的旧副本），
   * 绝不按进程名结束 —— 强行结束不收尾，Windows 上任务进程会留下没人管，同机别的项目也会掉线（review #22）。
   * 系统不是 windows / linux / darwin、或能力关着 ⇒ 没有。
   */
  private commandsOf(projectId: string, os: string, arch: string): RemoteHostCommands | undefined {
    const urls = this.deps.urls();
    // 项目 id 进 shell 命令：只认 slug 形状的（实际都是）与插件房间 `iphone:<slug>`，别的不拼
    if (!urls || !/^(?:iphone:)?[A-Za-z0-9._-]+$/.test(projectId)) return undefined;
    // 服务单元 / LaunchAgent 的名字与 genkiai-assist 的 safeSegment 同一条规则（assistSegment；slug 原样）
    const seg = assistSegment(projectId);
    const dl = urls.downloadBase;
    if (os === "windows") {
      const start = `.\\genkiai-assist.exe --project ${projectId}`;
      return {
        start: `cd $HOME; ${start}`,
        update: `cd $HOME; curl.exe -fsSLo genkiai-assist.part.exe ${dl}/${ASSIST_BINARIES.windows}; if ($?) { Move-Item -Force genkiai-assist.exe "genkiai-assist.old-$(Get-Date -Format yyyyMMddHHmmssfff).exe" -ErrorAction SilentlyContinue; Move-Item -Force genkiai-assist.part.exe genkiai-assist.exe; if ($?) { ${start} } }`,
      };
    }
    if (os === "linux") {
      const unit = `genkiai-assist-${seg}.service`;
      const bin = arch === "arm64" ? ASSIST_BINARIES.linuxArm64 : ASSIST_BINARIES.linuxAmd64;
      return {
        start: `systemctl --user restart ${unit} 2>/dev/null || (cd ~ && ./genkiai-assist --project ${projectId})`,
        update: `cd ~ && curl -fsSLo genkiai-assist.part ${dl}/${bin} && chmod +x genkiai-assist.part && mv -f genkiai-assist.part genkiai-assist && (systemctl --user restart ${unit} 2>/dev/null || ./genkiai-assist --project ${projectId})`,
      };
    }
    if (os === "darwin") {
      // LaunchAgent（标签 genkiai-assist-<项目>）：plist 在 ⇒ 先 kickstart 在跑的，没载入就 bootstrap 它；都不行、或 plist 不在，就在主目录前台跑。
      // 要先看 plist：`--autostart off` 删掉 plist 之后 launchd 还留着载入过的那份，kickstart 会成功，但被它拉起来的程序见自启已关就退出 0，
      // 后面的前台启动不会再跑，机器就一直离线。
      const label = `genkiai-assist-${seg}`;
      const plist = `~/Library/LaunchAgents/${label}.plist`;
      const launch = `([ -f ${plist} ] && (launchctl kickstart -k gui/$(id -u)/${label} 2>/dev/null || launchctl bootstrap gui/$(id -u) ${plist} 2>/dev/null))`;
      const bin = arch === "amd64" ? ASSIST_BINARIES.darwinAmd64 : ASSIST_BINARIES.darwinArm64;
      return {
        start: `${launch} || (cd ~ && ./genkiai-assist --project ${projectId})`,
        update: `cd ~ && curl -fsSLo genkiai-assist.part ${dl}/${bin} && chmod +x genkiai-assist.part && mv -f genkiai-assist.part genkiai-assist && (${launch} || ./genkiai-assist --project ${projectId})`,
      };
    }
    return undefined;
  }

  // ─── 重新接入批准：主人面 ────────────────────────────────────────────

  /** 主人收回「Trust this machine」：这台下次开机又要批准（此刻已接入的那条连接这次开机批过，不受影响）。回改过的那台。 */
  untrust(projectId: string, hostId: string): RemoteHostInfo {
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId || row.pending) throw new RemoteAssistError(404, "no_host", "that host is not paired with this project");
    const live = this.hosts.get(hostId);
    const keep = live?.ws && live.ws.readyState === WebSocket.OPEN && live.boot ? live.boot : null;
    if (!this.deps.table.untrust(hostId, keep)) throw new RemoteAssistError(404, "no_host", "that host is not paired with this project");
    this.scheduleBroadcast(projectId);
    log.info("remote host untrusted", { projectId, hostId, keptBoot: !!keep });
    return this.hostsOf(projectId, { withOutput: true }).find((h) => h.id === hostId)!;
  }

  /** 主人：这个项目永久拒绝的机器（新的在前）。 */
  blockedOf(projectId: string): RemoteBlockedMachine[] {
    return this.deps.table.blockedOf(projectId).map(({ fingerprint, title, os, at, by }) => ({ fingerprint, title, os, at, by }));
  }

  /** 主人解封一台机器（按指纹）：它可以再拿新码配对、再来问。已经不在表里也照样回现在的表（连点两下不报错）。 */
  unblock(projectId: string, fingerprint: string): RemoteBlockedMachine[] {
    if (!/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/.test(fingerprint)) throw new RemoteAssistError(400, "bad_fingerprint", "fingerprint looks like XXXX-XXXX-XXXX-XXXX");
    if (this.deps.table.unblock(projectId, fingerprint)) log.info("remote machine unblocked", { projectId, fingerprint });
    return this.blockedOf(projectId);
  }

  /** Studio 开机：上一任挂着的重新接入请求各重开一张卡（不再推送 —— 推送在请求来的那一刻已发过）。回重开了几张。
   *  插件房间没有卡：请求就在主机行上，主人读主机表时看得到，这里不用做什么。 */
  reopenApprovals(): number {
    let rows: RemoteHostRecord[];
    try {
      rows = this.deps.table.withRequests();
    } catch (err) {
      // 主机表读不出（权限宽了 / 坏表）不能拖垮 Studio 开机：记一行，主机重连时照样 hold 并开卡
      log.error("remote assist approval cards not reopened: host table unreadable", { err: err instanceof Error ? err.message : String(err) });
      return 0;
    }
    let n = 0;
    // 不活的房间（退役的 `staff:` 房间）不重开卡
    for (const row of rows) if (this.roomAlive(row.projectId) && this.ensureCard(row, false)) n += 1;
    if (n) log.info("remote assist approval cards reopened", { cards: n });
    return n;
  }

  /**
   * 数据面（`/remote-assist/jobs/…`、`/shots/…`）放不放行：
   * - 这台此刻有一条已接入的连接 ⇒ 放；
   * - 已接入的那条断开还不到 `lostAfterOfflineMs`（与在途任务记 lost 同一个窗口）且之后没有等批准的新连接、也没有别的开机挂着请求 ⇒ 放 ——
   *   断网后到重连接入之间那几秒，主机上照跑的任务还在传输出与产物，genkiai-assist 把 409 当终态就会丢掉它们；
   * - 其余（这一任 Studio 里从没接入过、只有等批准的连接、断开超过窗口、换了一次开机在等批准）⇒ 409 `host_not_admitted`。
   */
  assertAdmitted(identity: RemoteHostIdentity): void {
    const live = this.hosts.get(identity.id);
    if (live?.ws && live.ws.readyState === WebSocket.OPEN) return;
    if (live && !live.held && !live.online && live.offlineSince !== null && this.now() - live.offlineSince < RA_LIMITS.lostAfterOfflineMs) {
      const request = this.deps.table.get(identity.id)?.request ?? null;
      if (!request || request.boot === live.boot) return;
    }
    throw new RemoteAssistError(409, "host_not_admitted", "this host has no admitted connection (it is waiting for approval in the project, or was not connected recently) — retry after it is connected");
  }

  revoke(projectId: string, hostId: string): boolean {
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId) return false;
    const had = this.deps.table.revoke(hostId); // → onTokenInvalidated → dropHost
    // 待接入的主机没有 HostLive，dropHost 找不到它就不广播 ⇒ 这里补一帧，各端的主机表当场少这一行（不用重进 app）
    if (had) this.scheduleBroadcast(projectId);
    return had;
  }

  /**
   * 把一批房间的远程这一侧整个收掉（`match` 按房间 id 挑）：主机行（连着的收 `bye revoked` + 4401，主机程序据此删掉本机的配对）、配对码、
   * 永久拒绝表、还没认领的收件、房间的数据目录。成员离开时收他的插件房间（`revokeRoom`），开机迁移收旧的 `staff:` 房间。幂等。
   */
  purgeRooms(match: (projectId: string) => boolean): { rooms: string[]; hosts: number; codes: number; blocked: number } {
    const out = this.deps.table.purge(match); // → onTokenInvalidated → dropHost（关连接、在跑的记 lost、任务目录删掉）
    for (const projectId of out.rooms) {
      for (const [id, f] of [...this.inbox]) if (f.projectId === projectId) this.dropInbox(id);
      this.projectBytes.delete(projectId);
      const dir = join(this.root, projectId);
      if (dirname(dir) === this.root) rmSync(dir, { recursive: true, force: true });
      this.scheduleBroadcast(projectId);
    }
    if (out.rooms.length) log.info("remote assist rooms purged", { rooms: out.rooms.length, hosts: out.hosts, codes: out.codes, blocked: out.blocked });
    return out;
  }

  /** 收掉一间房（成员离开 ⇒ 他的 `iphone:<userId>`）。回收了几台主机。 */
  revokeRoom(projectId: string): number {
    return this.purgeRooms((id) => id === projectId).hosts;
  }

  /**
   * 成员删掉自己 iPhone 插件房间的整条连接（`DELETE /api/plugins/iphone {hostId}`）。`hostId` = 本人确认删除时看到的那台。
   * 同一间房的删除排成一条队：第二个等第一个做完，再按此刻的主机表判（那时多半已经没有主机 ⇒ skipped），不会收回两次。
   * 进队之后先判两样，判不过就原样回、什么都不碰：
   *   - 房间里没有主机行 ⇒ released skipped（不看 `hostId`，可以重复调）；只顺手作废房间里剩下的配对码。
   *   - 此刻的主机不是 `hostId` ⇒ `host_changed`（确认之后主机被删、又配了一台新的）。
   * 判过之后一定删完，手机忙不忙都不挡收回（主机程序能让一条作业一直不结束，不能因此删不掉它）：
   * 1. 这台记成「正在删」（人面不再起新的手机作业），`closeLive`（调用方给的，phone-view 的 `closeRoom`）关掉这间房的手机实时画面、删完之前不收新的观看端；
   *    这台还开着会话 ⇒ 再停一次（主机收 `live off`）：释放手机要停 WDA。
   * 2. 主机在线且已接入（不是待接入、没在等批准）：这台上有还没结束的手机作业（检查 / 准备 / 释放，`phoneBusyJob`）⇒ 等它结束，
   *    在主机上一共至多等 `phoneDeleteWaitMs`。它结束了、剩下的时间还够 ⇒ 跑一条 release（作业时限 = 剩下的时间减宽限，至多 `phoneDeleteReleaseMs`）
   *    并等它：成了 ⇒ done；没成、超时（照常 term / kill）、起不来、手机还绑在这里 ⇒ failed + 原因。到点还在忙（或剩下的时间不够）⇒ 不跑 release，
   *    failed「Your iPhone was busy, so it was not released.」。离线、待接入、等批准 ⇒ skipped。
   *    忙不忙只看经 `phoneOp` 起的作业：席位用 `genkiai-remote run` 自己跑的 iphone.py 不在占位里，这里看不见，release 可能和它同时跑。
   *    从「看到不忙」到自己的 release 占上位置之间没有 await；删除在途时人面的 `phoneOp` 一律 409，插不进来。
   * 3. 不论第 2 步怎样，都按删除主机的同一条路收回它（`revoke`：连着的主机收 `bye revoked` + 4401，genkiai-assist 删掉本机的配对与开机自启），
   *    房间里没用掉的配对码全部作废，再当场告诉这位成员（`plugins` 帧 host none）。
   * 机器离线时删的：手机绑定留在那台机器上（`~/.genkiai-iphone/config.json`），这里够不着。
   */
  deleteRoomConnection(projectId: string, hostId: string, hooks: { closeLive?: () => () => void } = {}): Promise<RoomDeleteResult> {
    const run = (this.roomDeletes.get(projectId) ?? Promise.resolve()).then(() => this.deleteRoomConnectionNow(projectId, hostId, hooks));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.roomDeletes.set(projectId, tail);
    void tail.then(() => {
      if (this.roomDeletes.get(projectId) === tail) this.roomDeletes.delete(projectId);
    });
    return run;
  }

  private async deleteRoomConnectionNow(projectId: string, hostId: string, hooks: { closeLive?: () => () => void }): Promise<RoomDeleteResult> {
    if (!isPrivateRoom(projectId)) throw new RemoteAssistError(404, "no_such_route", "unknown remote-assist route");
    const host = this.hostsOf(projectId)[0];
    if (!host) {
      const codes = this.deps.table.dropCodesOfRoom(projectId);
      this.deps.privateRoomChanged?.(projectId);
      log.info("remote plugin connection deleted", { projectId, hostId: null, released: "skipped", codes });
      return { ok: true, released: "skipped", hostId: null };
    }
    if (host.id !== hostId) {
      log.info("remote plugin connection delete refused: host changed", { projectId, hostId: host.id, asked: hostId.slice(0, 40) });
      return { ok: false, code: "host_changed", message: "The iPhone connection changed. Look at it again before you delete it." };
    }
    const startedAt = this.now();
    const deadline = startedAt + RA_LIMITS.phoneDeleteWaitMs;
    this.deletingHosts.add(host.id);
    const reopen = hooks.closeLive?.();
    try {
      const live = this.hosts.get(host.id)?.live;
      if (live) this.liveStop(projectId, host.id, live.id, "connection deleted");
      let released: IphoneDeleteReply["released"] = "skipped";
      let message: string | undefined;
      let releaseRan = false;
      let busy: { jobId: string; op: RemotePhoneOp | null; elapsedMs: number } | null = null;
      if (host.online && !host.pending && !host.awaiting) {
        busy = await this.waitPhoneIdle(host.id, deadline);
        const jobMs = Math.min(RA_LIMITS.phoneDeleteReleaseMs, deadline - this.now() - RA_LIMITS.phoneOpGraceMs);
        if (this.phoneBusyJob(host.id) || jobMs < RA_LIMITS.phoneDeleteReleaseMinMs) {
          released = "failed";
          message = "Your iPhone was busy, so it was not released.";
        } else {
          releaseRan = true;
          try {
            const r = await this.phoneOp(projectId, host.id, "release", { timeoutMs: jobMs, deleting: true });
            const studioSide = r.missing.find((m) => PHONE_OP_STUDIO_CODES.has(m.code));
            if (studioSide) message = r.message ?? studioSide.text;
            else if (r.message) message = r.message;
            else if (r.binding === "this") message = "The phone is still set up for this connection.";
            released = message === undefined ? "done" : "failed";
          } catch (err) {
            released = "failed";
            message = err instanceof Error ? err.message : String(err);
          }
        }
      }
      this.revoke(projectId, host.id);
      const codes = this.deps.table.dropCodesOfRoom(projectId);
      // 等不到合并广播：回包之前这位成员的 `plugins` 帧就是 host none
      this.deps.privateRoomChanged?.(projectId);
      log.info("remote plugin connection deleted", {
        projectId,
        hostId: host.id,
        released,
        releaseRan,
        codes,
        ms: this.now() - startedAt,
        ...(busy ? { busyJobId: busy.jobId, busyOp: busy.op, busyMs: busy.elapsedMs } : {}),
      });
      return { ok: true, released, ...(message !== undefined ? { message: message.slice(0, 500) } : {}), hostId: host.id };
    } finally {
      this.deletingHosts.delete(host.id);
      reopen?.();
    }
  }

  /** 等这台上的手机作业结束，至多到 `deadline`。回第一条挡着的作业（id、哪一步、那时已经跑了多久，取自作业记录）；没有挡着的 ⇒ null。 */
  private async waitPhoneIdle(hostId: string, deadline: number): Promise<{ jobId: string; op: RemotePhoneOp | null; elapsedMs: number } | null> {
    let first: { jobId: string; op: RemotePhoneOp | null; elapsedMs: number } | null = null;
    for (let id = this.phoneBusyJob(hostId); id !== null && this.now() < deadline; id = this.phoneBusyJob(hostId)) {
      const job = this.jobs.get(id);
      if (!job) break;
      first ??= { jobId: id, op: phoneOpOfScript(job.spec?.script ?? ""), elapsedMs: this.now() - job.info.createdAt };
      await this.waitFinished(job, deadline - this.now());
    }
    return first;
  }

  run(projectId: string, hostId: string, spec: RemoteRunSpec): RemoteJobInfo {
    // 重发的同一个 run（第一次已建任务、回包丢在路上）：回那个任务，不再建（第一次的 --file 已认领，再验也过不了）
    const again = this.replayJob(projectId, "run", spec.requestId);
    if (again) return again;
    this.assertNotFenced(hostId);
    const host = this.hostOf(projectId, hostId);
    const script = typeof spec.script === "string" ? spec.script : "";
    if (!script.trim()) throw new RemoteAssistError(400, "bad_script", "script is empty");
    if (Buffer.byteLength(script) > RA_LIMITS.scriptBytes) throw new RemoteAssistError(413, "script_too_large", `script is limited to ${RA_LIMITS.scriptBytes} bytes`);
    if (spec.shell != null && !SHELLS.includes(spec.shell)) throw new RemoteAssistError(400, "bad_shell", `shell must be one of ${SHELLS.join(", ")}`);
    const timeoutMs = Math.min(RA_LIMITS.jobTimeoutMaxMs, Math.max(1_000, Math.floor(Number(spec.timeoutMs) || RA_LIMITS.jobTimeoutDefaultMs)));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || typeof v !== "string" || v.length > 4096) throw new RemoteAssistError(400, "bad_env", `bad env entry ${k.slice(0, 40)}`);
      env[k] = v;
    }
    const artifacts = (spec.artifacts ?? []).map((g) => String(g).slice(0, 200)).filter(Boolean);
    if (artifacts.length > RA_LIMITS.artifactsPerJob) throw new RemoteAssistError(400, "too_many_artifacts", `at most ${RA_LIMITS.artifactsPerJob} artifact patterns`);
    const files = spec.files ?? [];
    if (files.length > RA_LIMITS.filesPerJob) throw new RemoteAssistError(400, "too_many_files", `at most ${RA_LIMITS.filesPerJob} files per job`);
    const staged: Array<{ name: string; fileId: string; from: string; bytes: number }> = [];
    for (const f of files) {
      if (!REMOTE_NAME_RE.test(f.name)) throw new RemoteAssistError(400, "bad_file_name", `bad file name ${String(f.name).slice(0, 40)}`);
      // 同一份上传点两次（第二次搬的时候源已不在）/ 两份落成同一个名字（后一个静默盖掉前一个）：一律在建任务之前拒
      if (staged.some((s) => s.fileId === f.fileId)) throw new RemoteAssistError(400, "duplicate_file", `file ${String(f.fileId).slice(0, 40)} is listed twice`);
      if (staged.some((s) => s.name === f.name)) throw new RemoteAssistError(400, "duplicate_file_name", `two files would land as ${f.name}`);
      const inbox = this.inbox.get(f.fileId);
      if (!inbox || inbox.projectId !== projectId || !inbox.complete) throw new RemoteAssistError(404, "no_file", `uploaded file ${String(f.fileId).slice(0, 40)} is not here (upload it completely first, within ${RA_LIMITS.inboxTtlMs / 60_000} minutes)`);
      staged.push({ name: f.name, fileId: f.fileId, from: inbox.path, bytes: inbox.bytes });
    }
    this.assertQueueRoom(host);
    // genkiai-assist 一次只跑一个作业：推送记录的等待作业（至多 20 s）先让开，别的作业不排在它后面
    if (spec.system !== "poll") this.phoneNotes?.yieldHost(projectId);
    const title = (spec.title?.trim() || script.split(/\r?\n/).find((l) => l.trim())?.trim() || "job").slice(0, 120);
    const job = this.newJob(host, "run", title);
    if (spec.system) job.system = spec.system;
    job.spec = { shell: spec.shell ?? null, script, cwd: typeof spec.cwd === "string" && spec.cwd ? spec.cwd.slice(0, 1024) : null, env, timeoutMs, files: staged.map((f) => f.name), artifacts };
    mkdirSync(join(job.dir, "files"), { recursive: true, mode: 0o700 });
    for (const f of staged) {
      renameSync(f.from, join(job.dir, "files", f.name));
      this.inbox.delete(f.fileId);
      // 字节从 inbox 转到任务名下（项目账不变）
      this.addBytes(projectId, -f.bytes);
      this.account(job, f.bytes);
    }
    this.dispatch(host, job);
    this.remember(projectId, "run", spec.requestId, job.info.id);
    return this.infoOf(job);
  }

  shot(projectId: string, hostId: string, opts: { screen?: number; requestId?: string | null } = {}): RemoteJobInfo {
    const again = this.replayJob(projectId, "shot", opts.requestId);
    if (again) return again;
    this.assertNotFenced(hostId);
    const host = this.hostOf(projectId, hostId);
    this.assertQueueRoom(host);
    const screen = Math.max(0, Math.min(15, Math.floor(Number(opts.screen) || 0)));
    const job = this.newJob(host, "shot", screen ? `Screenshot (screen ${screen})` : "Screenshot");
    job.shot = { screen, format: "png" };
    this.dispatch(host, job);
    this.remember(projectId, "shot", opts.requestId, job.info.id);
    return this.infoOf(job);
  }

  /**
   * 一台主机的急停（主机页签与 All 卡片上的「Emergency stop」，2026-10-12 Ethan：按主机分开，只停这一台，AI 这一轮照跑）：这台主机上每个没结束的任务都 kill ——
   * 排队的就地作废，送出 / 在跑的发 kill（主机离线 ⇒ 记在任务上、重连补发），记成 lost 的也记上 kill（它若其实还活着，重连 hello 改回 running 后立刻补发）。
   * 先关这台的闸：之后 `emergencyFenceMs` 内对它的 run / shot 回 409 `emergency_stop`；别的主机不受影响。闸过了照常可用。
   * `jobs` = 这次停的任务数，`pending` = 其中要等主机重连才送得到的，`host` = 界面上的名字（系统消息用）。
   */
  emergencyStop(projectId: string, hostId: string): { host: string; jobs: number; pending: number } {
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId) throw new RemoteAssistError(404, "no_host", "that host is not in this project");
    this.fences.set(hostId, this.now() + RA_LIMITS.emergencyFenceMs);
    let jobs = 0;
    let pending = 0;
    for (const job of this.jobs.values()) {
      if (job.projectId !== projectId || job.info.hostId !== hostId) continue;
      const state = job.info.state;
      if (state === "queued") {
        this.finish(job, "killed", null, null, "emergency stop");
        jobs += 1;
        continue;
      }
      if (state !== "sent" && state !== "running" && state !== "lost") continue;
      job.signal = "kill";
      job.estop = true;
      jobs += 1;
      const host = this.hosts.get(hostId);
      if (state === "lost" || !host?.online || !this.send(host, { t: "signal", jobId: job.info.id, kind: "kill" })) pending += 1;
    }
    // 插件房间：手机锁里排着的席位一律出队，急停那一刻在等的命令之后也不跑（phone-lock.ts emergencyStop）
    if (isPrivateRoom(projectId)) this.phoneLocks.emergencyStop(projectId);
    // 急停也停手机实时画面（helper 是这台主机上在跑的东西）：观看端看到 error「Emergency stop」，Retry 再开
    const estopHost = this.hosts.get(hostId);
    if (estopHost?.live) {
      const id = estopHost.live.id;
      this.send(estopHost, { t: "live", id, on: false });
      this.endLive(estopHost, "emergency stop");
      this.toSink((k) => k.state(projectId, hostId, id, { state: "ended", reason: "Emergency stop", w: null, h: null }));
    }
    log.warn("remote assist emergency stop", { projectId, hostId, jobs, pending });
    return { host: row.label || row.name || hostId, jobs, pending };
  }

  /** `pending` ⇒ 主机这会儿不在线，信号记在任务上、重连之后补发。 */
  signal(projectId: string, jobId: string, kind: "term" | "kill", requestId: string | null = null): { job: RemoteJobInfo; pending: boolean } {
    const job = this.jobOfOrThrow(projectId, jobId);
    if (kind !== "term" && kind !== "kill") throw new RemoteAssistError(400, "bad_signal", "kind must be term or kill");
    // 重发的同一次 signal：回现在的态，不再送（任务在这期间结束了也不报 job_finished）
    if (this.replayOf(projectId, "signal", requestId) === jobId) return { job: this.infoOf(job), pending: !!job.signal && !FINISHED.has(job.info.state) && !this.hosts.get(job.info.hostId)?.online };
    if (FINISHED.has(job.info.state)) throw new RemoteAssistError(409, "job_finished", `job is already ${job.info.state}`);
    const host = this.hosts.get(job.info.hostId);
    if (!host) throw new RemoteAssistError(404, "no_host", "that host is not paired with this project");
    this.remember(projectId, "signal", requestId, jobId);
    if (job.info.state === "queued") {
      // 还没送出去：就地作废
      this.finish(job, "killed", null, null, "cancelled before dispatch");
      return { job: this.infoOf(job), pending: false };
    }
    job.signal = kind === "kill" || job.signal === "kill" ? "kill" : "term";
    const delivered = host.online && this.send(host, { t: "signal", jobId, kind: job.signal });
    return { job: this.infoOf(job), pending: !delivered };
  }

  jobOf(projectId: string, jobId: string): RemoteJobInfo | null {
    const job = this.jobs.get(jobId);
    return job && job.projectId === projectId ? this.infoOf(job) : null;
  }

  /** 输出读口（主人面板轮询 / 席位 `log --follow` 长轮询）：从 `cursor` 起各最多 256 KiB；没新东西且任务没结束 ⇒ 等到有 / 结束 / `waitMs`。 */
  async logOf(projectId: string, jobId: string, cursor: { out: number; err: number }, waitMs = 0): Promise<RemoteJobLog> {
    const job = this.jobOfOrThrow(projectId, jobId);
    const read = (): RemoteJobLog => {
      const out = this.readLog(job, "out", cursor.out);
      const err = this.readLog(job, "err", cursor.err);
      return { job: this.infoOf(job), out: out.text, err: err.text, next: { out: out.next, err: err.next } };
    };
    let r = read();
    const deadline = this.now() + Math.min(RA_LIMITS.logWaitMaxMs, Math.max(0, waitMs));
    while (!r.out && !r.err && !FINISHED.has(r.job.state) && this.now() < deadline && !this.closed) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.max(1, deadline - this.now()));
        function done() {
          clearTimeout(t);
          job.waiters.delete(done);
          resolve();
        }
        job.waiters.add(done);
      });
      r = read();
    }
    return r;
  }

  artifactOf(projectId: string, jobId: string, name: string): { path: string; info: RemoteArtifactInfo } | null {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId) return null;
    const info = job.info.artifacts.find((a) => a.name === name);
    return info ? { path: join(job.dir, "artifacts", name), info } : null;
  }

  /**
   * 席位 `run --file` 先把本地文件按片送到这里（`POST /internal/remote/file`，每片 ≤ 1 MiB，偏移严格 = 已收），最后一片带 `final` 与 `sha256`，
   * 核对上了才算收齐；拿 fileId 再 `run` 点名。10 min 没动静就扫掉。第一片不带 fileId（新开一份），之后每片都带。
   */
  acceptInboxChunk(projectId: string, p: { name: string; fileId: string | null; off: number; data: Buffer; final: boolean; sha256: string | null; requestId?: string | null }): { fileId: string; bytes: number; complete: boolean } {
    if (!REMOTE_NAME_RE.test(p.name)) throw new RemoteAssistError(400, "bad_file_name", "file name must be a single path segment");
    if (p.data.length > RA_LIMITS.inboxChunkBytes) throw new RemoteAssistError(413, "chunk_too_large", `file chunks are limited to ${RA_LIMITS.inboxChunkBytes} bytes`);
    // 重发的第一片（第一次已开了这份上传、回包丢在路上）：接着那一份，下面按偏移回 409 out_of_order / file_complete（带 fileId）让 CLI 对齐
    let fileId = p.fileId || this.replayOf(projectId, "file", p.requestId);
    let f = fileId ? this.inbox.get(fileId) : undefined;
    if (!fileId) {
      if (p.off !== 0) throw new RemoteAssistError(409, "out_of_order", "a new upload starts at offset 0", { expected: 0 });
      if ([...this.inbox.values()].filter((x) => x.projectId === projectId).length >= RA_LIMITS.inboxPerProject) throw new RemoteAssistError(429, "inbox_full", `at most ${RA_LIMITS.inboxPerProject} uploads may wait at once`);
      const dir = join(this.root, projectId, "inbox");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      fileId = newId("f");
      f = { projectId, name: p.name, path: join(dir, fileId), bytes: 0, at: this.now(), hash: createHash("sha256"), complete: false };
      writeFileSync(f.path, Buffer.alloc(0), { mode: 0o600 });
      this.inbox.set(fileId, f);
      this.remember(projectId, "file", p.requestId, fileId);
    }
    if (!f || f.projectId !== projectId || f.name !== p.name) throw new RemoteAssistError(404, "no_file", "no such upload (it expired or belongs elsewhere) — start again");
    if (f.complete) throw new RemoteAssistError(409, "file_complete", "that upload is already complete", { fileId, bytes: f.bytes });
    if (p.off !== f.bytes) throw new RemoteAssistError(409, "out_of_order", "chunks must arrive in order", { expected: f.bytes, fileId });
    if (f.bytes + p.data.length > RA_LIMITS.artifactBytes) {
      this.dropInbox(fileId);
      throw new RemoteAssistError(413, "file_too_large", `files are limited to ${RA_LIMITS.artifactBytes} bytes`);
    }
    if (p.data.length) {
      if (!this.ensureRoom(projectId, p.data.length)) throw new RemoteAssistError(413, "project_full", `Remote Instance storage for this project is full (${this.bytesLimit} bytes)`);
      appendFileSync(f.path, p.data, { mode: 0o600 });
      f.hash.update(p.data);
      f.bytes += p.data.length;
      this.addBytes(projectId, p.data.length);
    }
    f.at = this.now();
    if (p.final) {
      const got = f.hash.digest("hex");
      if (p.sha256 && p.sha256.toLowerCase() !== got) {
        this.dropInbox(fileId);
        throw new RemoteAssistError(400, "bad_sha256", "the received bytes do not match sha256 — upload again");
      }
      f.complete = true;
    }
    return { fileId, bytes: f.bytes, complete: f.complete };
  }

  /** 席位 `get`：产物按偏移分段读（一次 ≤ 4 MiB），整份的 sha256 / 大小跟着回，席位收齐后自己核。 */
  artifactChunk(projectId: string, jobId: string, name: string, off: number, len: number): { info: RemoteArtifactInfo; off: number; data: Buffer } | null {
    const hit = this.artifactOf(projectId, jobId, name);
    if (!hit) return null;
    if (!Number.isInteger(off) || off < 0 || off > hit.info.bytes) throw new RemoteAssistError(400, "bad_offset", `off must be within 0..${hit.info.bytes}`);
    const n = Math.min(RA_LIMITS.getChunkBytes, Math.max(1, Math.floor(len) || RA_LIMITS.getChunkBytes), hit.info.bytes - off);
    const data = Buffer.alloc(n);
    if (n > 0) {
      const h = openSync(hit.path, "r");
      try {
        readSync(h, data, 0, n, off);
      } finally {
        closeSync(h);
      }
    }
    return { info: hit.info, off, data };
  }

  // ─── 主机数据面 ──────────────────────────────────────────────────────

  acceptOut(host: RemoteHostIdentity, jobId: string, fd: "out" | "err", off: number, body: Buffer): { seen: { out: number; err: number }; capped?: true } {
    const job = this.hostJob(host, jobId);
    if (job.info.kind !== "run") throw new RemoteAssistError(409, "not_a_run", "screenshot jobs have no output");
    const seen = job.seen[fd];
    let chunk: Buffer | null = null;
    if (off === seen) chunk = body;
    else if (off < seen && off + body.length > seen) chunk = body.subarray(seen - off);
    const total = job.seen.out + job.seen.err;
    let capped = false;
    if (chunk && chunk.length) {
      const room = RA_LIMITS.outBytesPerJob - total;
      if (chunk.length > room) {
        chunk = chunk.subarray(0, Math.max(0, room));
        capped = true;
      }
      // 项目账腾不出地方（已结束的都丢光了）⇒ 与每任务封顶同一个处理：停收、标记截断
      if (chunk.length && !this.ensureRoom(job.projectId, chunk.length, job.info.id)) {
        chunk = chunk.subarray(0, 0);
        capped = true;
      }
      if (chunk.length) {
        appendFileSync(join(job.dir, `${fd}.log`), chunk, { mode: 0o600 });
        job.seen[fd] += chunk.length;
        job.info.bytes[fd] = job.seen[fd];
        this.account(job, chunk.length);
        const line = lastLineOf(chunk);
        if (line) job.info.lastLine = line;
      }
      if (capped) job.info.truncated = true;
      if (job.info.state === "sent") this.mark(job, "running");
      this.wake(job);
      this.scheduleBroadcast(job.projectId);
    } else if (total >= RA_LIMITS.outBytesPerJob) capped = true;
    this.touch(host);
    return capped ? { seen: { ...job.seen }, capped: true } : { seen: { ...job.seen } };
  }

  fileOf(host: RemoteHostIdentity, jobId: string, name: string): string | null {
    const job = this.hostJob(host, jobId);
    this.touch(host);
    if (!job.spec?.files.includes(name)) return null;
    const path = join(job.dir, "files", name);
    return existsSync(path) ? path : null;
  }

  /** 产物分片（`PUT …/artifacts/<name>?part=n&of=m`，1 起）：严格按序，错序 409 `expected`；最后一片落成 `artifacts/<name>` 并算 sha256。 */
  acceptArtifact(host: RemoteHostIdentity, jobId: string, name: string, part: number, of: number, body: Buffer): { ok: true; received: number; done: boolean } {
    const job = this.hostJob(host, jobId);
    this.touch(host);
    if (!REMOTE_NAME_RE.test(name)) throw new RemoteAssistError(400, "bad_artifact_name", "artifact name must be a single path segment");
    if (!Number.isInteger(part) || !Number.isInteger(of) || part < 1 || of < 1 || part > of || of > Math.ceil(RA_LIMITS.artifactBytes / RA_LIMITS.artifactPartBytes)) throw new RemoteAssistError(400, "bad_part", "part / of out of range");
    if (body.length > RA_LIMITS.artifactPartBytes || (part < of && body.length === 0)) throw new RemoteAssistError(413, "part_too_large", `parts are limited to ${RA_LIMITS.artifactPartBytes} bytes`);
    // 产物在终态之前传完（exit 在上传之后才发）；`lost` 例外 —— 那是 Studio 这头判的，主机可能还在传
    if (FINISHED.has(job.info.state) && job.info.state !== "lost") throw new RemoteAssistError(409, "job_finished", `job is already ${job.info.state}`);
    if (job.info.artifacts.some((a) => a.name === name)) throw new RemoteAssistError(409, "artifact_exists", "that artifact was already uploaded");
    // 名额按「已完成 + 进行中」数：只传第 1 片的名字也占一个
    if (!job.parts.has(name) && job.info.artifacts.length + job.parts.size >= RA_LIMITS.artifactsPerJob) throw new RemoteAssistError(409, "too_many_artifacts", `at most ${RA_LIMITS.artifactsPerJob} artifacts per job`);
    const dir = join(job.dir, "artifacts");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let p = job.parts.get(name);
    if (!p) {
      if (part !== 1) throw new RemoteAssistError(409, "out_of_order", "parts must arrive in order", { expected: 1 });
      // 半截的落在点开头的名字上：产物名不以点开头，`x` 的临时文件撞不上叫 `x.part` 的产物
      p = { next: 1, of, tmp: join(dir, `.${name}.part`), bytes: 0 };
      rmSync(p.tmp, { force: true });
      job.parts.set(name, p);
    }
    if (part !== p.next || of !== p.of) throw new RemoteAssistError(409, "out_of_order", "parts must arrive in order", { expected: p.next });
    if (p.bytes + body.length > RA_LIMITS.artifactBytes) {
      this.dropPart(job, name);
      throw new RemoteAssistError(413, "artifact_too_large", `artifacts are limited to ${RA_LIMITS.artifactBytes} bytes`);
    }
    // 先占再写：项目账腾不出来就不落盘
    if (body.length && !this.ensureRoom(job.projectId, body.length, job.info.id)) {
      if (!p.bytes) job.parts.delete(name);
      throw new RemoteAssistError(413, "project_full", `Remote Instance storage for this project is full (${this.bytesLimit} bytes)`);
    }
    appendFileSync(p.tmp, body, { mode: 0o600 });
    p.bytes += body.length;
    p.next += 1;
    this.account(job, body.length);
    if (part < of) return { ok: true, received: part, done: false };
    const final = join(dir, name);
    renameSync(p.tmp, final);
    job.parts.delete(name);
    job.info.artifacts.push({ name, bytes: p.bytes, sha256: sha256File(final), type: artifactTypeOf(name) });
    this.wake(job);
    this.scheduleBroadcast(job.projectId);
    return { ok: true, received: part, done: true };
  }

  /** 截屏 = 产物上传的别名：`PUT /remote-assist/shots/<id>?part&of[&name]`，缺省名 `screen-<ts>.png`。 */
  acceptShot(host: RemoteHostIdentity, shotId: string, name: string | null, part: number, of: number, body: Buffer): { ok: true; received: number; done: boolean; name: string } {
    const job = this.hostJob(host, shotId);
    if (job.info.kind !== "shot") throw new RemoteAssistError(409, "not_a_shot", "that job is not a screenshot");
    const file = name ?? (job.parts.size ? [...job.parts.keys()][0]! : `screen-${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}.png`);
    const r = this.acceptArtifact(host, shotId, file, part, of, body);
    return { ...r, name: file };
  }

  // ─── 控制 WS ────────────────────────────────────────────────────────

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuse = (status: number, why: string): void => {
      log.warn("remote assist upgrade rejected", { reason: why, origin: String(req.headers.origin ?? "").slice(0, 120) });
      if (socket.writable) socket.write(`HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Service Unavailable"}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (this.closed) return refuse(503, "shutting_down");
    if (req.headers.origin) return refuse(403, "browser_origin");
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!bearer) return refuse(401, "no_token");
    let identity: RemoteHostIdentity | null;
    try {
      identity = this.identityOf(bearer);
    } catch (err) {
      // 主机表读不出来不等于 token 作废：回 503，主机照常重连
      log.error("remote host table unreadable", { err: err instanceof Error ? err.message : String(err) });
      return refuse(503, "table_unreadable");
    }
    if (!identity) {
      // 先升级再关 4401：经中继时握手的 HTTP 401 到不了主机（中继先升级了外层、本地握手失败只回 1011），关闭码能原样过去
      log.warn("remote assist upgrade rejected", { reason: "bad_token" });
      this.wss.handleUpgrade(req, socket, head, (ws) => ws.close(RA_CLOSE_UNAUTHORIZED, "unauthorized"));
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(identity, ws, bearer));
  }

  /**
   * 一条主机连接此刻还算数吗（这条连接上的每一帧、含 hello，处理之前都问）：内存里的主机还是升级时那一个（收回会把它摘掉）、
   * 它的房间还活着（`roomAlive`；项目恒活）、这把 token 在盘上的主机表里还认得出就是这台（没被收回、没换代）。
   * 不算数 ⇒ 调用方按收回关掉连接、帧丢掉。主机表读不出 ⇒ 抛（调用方关 1011，主机照常重连）。
   * 前两样每帧都查，都在内存与库里，便宜。盘上的主机表一条连接至多隔 `tableRecheckMs` 核一次：它每次都是读盘加解析，
   * 每帧都读的话一台配对过的主机狂发小帧就能拖住事件循环。本进程里的收回不等这一秒：`dropHost` 当场摘掉内存里的主机并关掉它的连接。
   */
  private socketCurrent(host: HostLive, token: string, ws: WebSocket): boolean {
    if (this.hosts.get(host.id) !== host || !this.roomAlive(host.projectId)) return false;
    // 单调钟：系统时间往回拨也不会把「刚核过」拉长
    const now = performance.now();
    const at = this.tableCheckedAt.get(ws);
    if (at !== undefined && now - at < RA_LIMITS.tableRecheckMs) return true;
    if (this.deps.table.hostOf(token)?.id !== host.id) return false;
    this.tableCheckedAt.set(ws, now);
    return true;
  }
  /** 每条主机连接上一次去盘上核主机表的时刻（`performance.now()`） */
  private readonly tableCheckedAt = new WeakMap<WebSocket, number>();

  private attach(identity: RemoteHostIdentity, ws: WebSocket, token: string): void {
    const host = this.liveOf(identity);
    host.pendingHello.add(ws);
    // 先发 challenge（重新接入批准）：新程序用机器密钥签这个 nonce 证明是哪台机器；老程序不认这一帧、照旧直接发 hello。
    // 不在这里顶掉已接入的那条 —— 只有接入（admit）时才顶，等批准的新连接踢不掉在线的那台（偷到 token 的人不能把真主机挤下线）
    const nonce = randomBytes(24).toString("base64url");
    this.sendTo(ws, { t: "challenge", nonce });
    let helloed = false;
    const helloTimer = setTimeout(() => {
      if (!helloed) {
        this.sendTo(ws, { t: "reject", reason: "no_hello" });
        ws.close(1002, "hello expected");
      }
    }, RA_LIMITS.helloWaitMs);
    helloTimer.unref();
    ws.on("message", (data: RawData, isBinary: boolean) => {
      // 二进制只收已接入那条连接上的手机实时画面帧（`onLiveFrame` 再认帧头）；还没 hello、等批准、被顶掉的连接发二进制照旧关 1003
      if (isBinary && (!helloed || host.ws !== ws)) return ws.close(1003, "text frames only");
      let frame: Record<string, unknown> = { t: "liveFrame" };
      if (!isBinary) {
        try {
          frame = JSON.parse(String(data)) as Record<string, unknown>;
        } catch {
          return ws.close(1003, "bad json");
        }
        if (!frame || typeof frame !== "object") return;
      }
      // 每一帧先认一次这条连接：收回 / 换代 / 房间没了 ⇒ 按收回关掉，这一帧不处理
      let current: boolean;
      try {
        current = this.socketCurrent(host, token, ws);
      } catch (err) {
        log.error("remote host table unreadable at a host frame", { hostId: host.id, err: err instanceof Error ? err.message : String(err) });
        return ws.close(1011, "host table unreadable");
      }
      if (!current) {
        host.pendingHello.delete(ws);
        log.warn("remote host frame refused: the host or its room is no longer current", { projectId: host.projectId, hostId: host.id, frame: String(frame["t"] ?? "").slice(0, 24) });
        this.sendTo(ws, { t: "bye", reason: "revoked" });
        ws.close(RA_CLOSE_UNAUTHORIZED, "revoked");
        setTimeout(() => ws.terminate(), 2_000).unref();
        return;
      }
      if (!helloed) {
        if (frame["t"] !== "hello") return ws.close(1002, "hello expected");
        helloed = true;
        host.pendingHello.delete(ws);
        clearTimeout(helloTimer);
        this.onHello(host, ws, frame, nonce);
        return;
      }
      if (isBinary) return this.onLiveFrame(host, ws, rawBuffer(data));
      if (host.ws === ws) return this.onFrame(host, frame);
      // 等批准的连接：帧一律不处理（不置在线、不认任务帧），只记它还活着；被顶掉 / 收尾中的连接什么都不记
      if (host.held?.ws === ws) host.held.seenAt = this.now();
    });
    // 等批准期间新程序未必发 status，但每 5 s 一个 ws ping：同样算活着
    ws.on("ping", () => {
      if (host.held?.ws === ws) host.held.seenAt = this.now();
    });
    ws.on("close", (code, reason) => {
      clearTimeout(helloTimer);
      host.pendingHello.delete(ws);
      if (host.held?.ws === ws) host.held = null;
      if (host.ws !== ws) return;
      host.ws = null;
      // 实时画面跟着这条连接走：连接没了 ⇒ 会话没了（主机那头同样停 helper）
      this.setOffline(host, { cause: "ws_close", code, reason: [...redactSecrets(reason?.toString() ?? "")].slice(0, 64).join("") });
      this.endLive(host, "host disconnected");
      this.toSink((k) => k.hostChanged(host.projectId, host.id, "offline"));
    });
    ws.on("error", (err) => log.warn("remote assist socket error", { hostId: host.id, err: err.message }));
  }

  /**
   * hello 分流（Ethan 2026-10-13）：
   * - 不带 `machine` ⇒ 老程序：照今天接入，标 `outdated`（不弹卡）—— 表里这台已有密钥 ⇒ `reject machine_key_required` + 1008（降级绕过）；
   * - 公钥 / 签名不对 ⇒ `reject bad_signature` + 1008；
   * - 其余按主机表 `helloVerdict`：接入 / 永久拒绝过 ⇒ 收回 / 拒绝冷却 ⇒ `bye denied` + 4403 / 等批准 ⇒ `hold` + 卡。
   */
  private onHello(host: HostLive, ws: WebSocket, frame: Record<string, unknown>, nonce: string): void {
    const m = frame["machine"];
    if (!m || typeof m !== "object") {
      // 不带密钥的 hello 只认从没出示过密钥的主机（真的老程序）；表里已有密钥 ⇒ 降级绕过批准，拒（不标 outdated、不上线）
      let keyed: boolean;
      try {
        keyed = !!this.deps.table.get(host.id)?.machine;
      } catch (err) {
        log.error("remote host table unreadable at hello", { hostId: host.id, err: err instanceof Error ? err.message : String(err) });
        ws.close(1011, "host table unreadable");
        return;
      }
      if (keyed) {
        log.warn("remote host hello without a machine key on a host that has one — refused", { projectId: host.projectId, hostId: host.id });
        this.sendTo(ws, { t: "reject", reason: "machine_key_required" });
        ws.close(1008, "machine key required");
        return;
      }
      host.boot = null;
      this.admit(host, ws, frame);
      return;
    }
    const boot = str(frame["boot"]);
    const fp = verifyMachineHello(host.id, boot, nonce, (m as Record<string, unknown>)["pub"], (m as Record<string, unknown>)["sig"]);
    if (!fp) {
      log.warn("remote host hello rejected: bad machine signature", { projectId: host.projectId, hostId: host.id });
      this.sendTo(ws, { t: "reject", reason: "bad_signature" });
      ws.close(1008, "bad signature");
      return;
    }
    let verdict: HelloVerdict;
    try {
      verdict = this.deps.table.helloVerdict(host.id, { boot, pub: str((m as Record<string, unknown>)["pub"]), fp, meta: this.metaOf(frame) });
    } catch (err) {
      // 主机表读不出来不等于作废也不等于批准：关 1011，主机照常重连
      log.error("remote host table unreadable at hello", { hostId: host.id, err: err instanceof Error ? err.message : String(err) });
      ws.close(1011, "host table unreadable");
      return;
    }
    switch (verdict.kind) {
      case "admit":
        host.boot = boot;
        this.admit(host, ws, frame);
        return;
      case "gone":
        ws.close(RA_CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      case "blocked":
        log.warn("remote host hello from a permanently denied machine — revoking the host", { projectId: host.projectId, hostId: host.id, fingerprint: fp });
        this.revokePermanently(host.projectId, host.id, ws);
        return;
      case "denied":
        this.sendTo(ws, { t: "bye", reason: "denied", retryAfterMs: verdict.retryAfterMs });
        ws.close(RA_CLOSE_DENIED, "denied");
        return;
      case "hold":
        this.hold(host, ws, frame, verdict.request, verdict.fresh);
        return;
    }
  }

  private metaOf(frame: Record<string, unknown>): Partial<RemoteHostMeta> {
    const h = (frame["host"] ?? {}) as Record<string, unknown>;
    const a = (frame["agent"] ?? {}) as Record<string, unknown>;
    return { name: str(h["hostname"]), os: str(h["os"]), arch: str(h["arch"]), user: str(h["user"]), version: str(a["version"]) };
  }

  private markOutdated(host: HostLive, outdated: boolean): void {
    if (host.outdated === outdated) return;
    host.outdated = outdated;
    this.scheduleBroadcast(host.projectId);
  }

  /**
   * 接入一条连接（老程序 / 批过这次开机 / 信任过 / 卡上刚被允许）：这时才顶掉已接入的那条（`bye replaced`），然后照 hello 刷新自述、
   * 对账、welcome、上线、补发排队与信号。等批准的连接被允许时也走这里（拿它当初的 hello）。
   */
  private admit(host: HostLive, ws: WebSocket, frame: Record<string, unknown>): void {
    if (host.held?.ws === ws) host.held = null;
    if (ws.readyState !== WebSocket.OPEN) return;
    // 接入（welcome）前再认一次房间：升级之后房间没了 ⇒ 与收回同样关 4401
    if (!this.roomAlive(host.projectId)) {
      this.sendTo(ws, { t: "bye", reason: "revoked" });
      ws.close(RA_CLOSE_UNAUTHORIZED, "revoked");
      return;
    }
    const admittedAt = this.now();
    const replacedLive = host.online && !!host.ws && host.ws !== ws;
    const prevSinceSeenMs = host.lastSeenAt === null ? null : Math.max(0, admittedAt - host.lastSeenAt);
    const downMs = host.offlineSince === null ? null : Math.max(0, admittedAt - host.offlineSince);
    if (host.ws && host.ws !== ws) {
      const old = host.ws;
      host.ws = null;
      this.sendTo(old, { t: "bye", reason: "replaced" });
      setTimeout(() => old.terminate(), 500).unref();
    }
    host.ws = ws;
    // 能力与实时画面都跟着已接入的那条连接走：新连接重报能力；旧连接上的会话随旧连接没了（helper 在旧进程里）
    host.caps = capsOf(frame);
    this.endLive(host, "host reconnected");
    // 「请更新」跟着已接入的那条连接走：等批准、被拒的新程序不动它，不然拒掉以后在线的老程序就没了更新命令（review #23）
    const m = frame["machine"];
    this.markOutdated(host, !m || typeof m !== "object");
    const meta = this.metaOf(frame);
    try {
      this.deps.table.touch(host.id, meta);
    } catch (err) {
      log.warn("remote host table touch failed", { hostId: host.id, err: err instanceof Error ? err.message : String(err) });
    }
    host.meta = normalizeMeta(meta, host.meta); // 与落盘那份同一条规整（截断 + 去控制字符）：在线那份也进提示与 CLI 输出
    host.lastSeenAt = this.now();
    // 对账（主机列出它还记得的每个任务；已结束的带 exit）：
    // - 带 exit ⇒ 按它收尾（断线期间跑完的：exit 帧还在主机的待发队列里，hello 先到）；我们记成 lost 的也改成真实终态
    // - 没带 exit、我们记成 lost（离线 5 min 判的）⇒ 它其实还在 ⇒ 改回 running / sent
    // - 我们记为 sent / running 而主机没列的 ⇒ lost（主机重启丢了它的队列）
    const theirs = new Map<string, Record<string, unknown>>();
    for (const j of Array.isArray(frame["jobs"]) ? frame["jobs"] : []) {
      const id = str((j as Record<string, unknown>)?.["id"]);
      if (id) theirs.set(id, j as Record<string, unknown>);
    }
    for (const id of host.jobs) {
      const job = this.jobs.get(id);
      if (!job) continue;
      const t = theirs.get(id);
      const live = job.info.state === "sent" || job.info.state === "running" || job.info.state === "lost";
      if (t && live && t["exit"] && typeof t["exit"] === "object") {
        const x = t["exit"] as Record<string, unknown>;
        const code = num(x["code"]);
        const signal = str(x["signal"]) || null;
        const error = str(x["error"]) || null;
        this.finish(job, stateOfExit(code, signal, error), code, signal, error, num(x["at"]) ?? this.now(), true);
      } else if (t && job.info.state === "lost") this.reopen(job, t["state"] === "queued" ? "sent" : "running");
      else if (!t && (job.info.state === "sent" || job.info.state === "running")) this.finish(job, "lost", null, null, "the host no longer has this job");
    }
    this.send(host, {
      t: "welcome",
      project: { id: host.projectId, name: this.deps.projectName(host.projectId) ?? host.projectId },
      host: { id: host.id, label: this.deps.table.get(host.id)?.label ?? "" },
      heartbeatMs: RA_LIMITS.heartbeatMs,
      limits: { queue: RA_LIMITS.queuePerHost, frameBytes: RA_LIMITS.frameBytes, outChunkBytes: RA_LIMITS.outChunkBytes, outBytes: RA_LIMITS.outBytesPerJob, artifactPartBytes: RA_LIMITS.artifactPartBytes, artifactBytes: RA_LIMITS.artifactBytes },
    });
    this.setOnline(host, admittedAt);
    for (const id of host.jobs) {
      const job = this.jobs.get(id);
      if (job?.info.state === "queued") this.dispatch(host, job);
      // 断线期间要停的（或送出时连接其实已死）：重连之后补发
      else if (job?.signal && (job.info.state === "sent" || job.info.state === "running")) this.send(host, { t: "signal", jobId: id, kind: job.signal });
    }
    log.info("remote host online", { projectId: host.projectId, hostId: host.id, downMs, replacedLive, ...(replacedLive ? { prevSinceSeenMs } : {}), os: host.meta.os, arch: host.meta.arch, version: host.meta.version, outdated: host.outdated, ...(host.caps.length ? { caps: host.caps.join(",") } : {}) });
    this.toSink((k) => k.hostChanged(host.projectId, host.id, "online"));
  }

  /**
   * 等批准：请求已由 `helloVerdict` 落盘。这条连接记成 `held`（同一台更早的那条等批准的收 `bye replaced`；已接入的那条不动），
   * 回 `hold{since, fingerprint}`，确保项目里有一张卡，广播主机表（`awaiting`）。
   * 插件房间没有卡：这把密钥第一次来问（`fresh`）时推给主人一条，之后同一把密钥再连上来不重复推，Studio 重启后也不重推（请求在主机行上）。
   */
  private hold(host: HostLive, ws: WebSocket, frame: Record<string, unknown>, request: RemoteReconnectRequest, fresh: boolean): void {
    const prev = host.held;
    if (prev && prev.ws !== ws) {
      this.sendTo(prev.ws, { t: "bye", reason: "replaced" });
      const old = prev.ws;
      setTimeout(() => old.terminate(), 500).unref();
    }
    host.held = { ws, frame, boot: request.boot, fp: request.fp, seenAt: this.now() };
    this.sendTo(ws, { t: "hold", reason: "approval", since: request.at, fingerprint: request.fp });
    const row = this.deps.table.get(host.id);
    if (row && isPrivateRoom(host.projectId)) {
      if (fresh) this.deps.pushRoomOwner?.(host.projectId, this.approvalPushText(row, request));
    } else if (row) this.ensureCard(row, true);
    this.scheduleBroadcast(host.projectId);
    log.info("remote host awaiting approval", { projectId: host.projectId, hostId: host.id, fingerprint: request.fp, keyChanged: request.keyChanged });
  }

  // ─── 重新接入卡 ─────────────────────────────────────────────────────

  /**
   * 这台主机挂着请求 ⇒ 保证项目聊天里有且只有一张卡（`registerLocal`，不绑任何轮、不随谁的轮撤）。`notify` = 推送（缺省受众 = 项目成员）；
   * Studio 开机重开 / 自由文本作答后重开不推（空受众）。已开着一张且卡上的密钥就是现在请求的那把 ⇒ 不动（同一台更晚一次开机的请求落在同一张卡上，
   * 答案作用于主机此刻的请求）；换了一把密钥 ⇒ 撤掉旧卡重开 —— 不能让人对着旧指纹点 Allow、放进来的却是另一把。回有没有新开一张。
   * 插件房间没有聊天，不开卡（主人在 Plugins › iPhone 里答，`decideApproval`）。
   */
  private ensureCard(row: RemoteHostRecord, notify: boolean): boolean {
    const asks = this.deps.asks;
    const req = row.request;
    if (!asks || !req || isPrivateRoom(row.projectId)) return false;
    const open = this.cards.get(row.id);
    if (open && open.fp === req.fp) return false;
    if (open) {
      this.cards.delete(row.id);
      asks.withdraw(open.askId, withdrawalReason("this card was replaced because the machine now shows a different key."));
    }
    let by: { name: string; id: string | null } | null = null;
    const { ask, answer } = asks.registerLocal({
      projectId: row.projectId,
      header: "Remote Instance",
      question: this.cardText(row, req),
      options: APPROVAL_OPTIONS.map((o) => ({ ...o })),
      multiSelect: false,
      ownerOnlyOptions: [RA_APPROVAL.denyForever],
      seat: null,
      ...(notify ? {} : { audience: [] }),
      onAnswered: (who) => {
        by = who;
      },
    });
    this.cards.set(row.id, { askId: ask.id, fp: req.fp });
    void answer
      .then((picked) => {
        if (this.cards.get(row.id)?.askId === ask.id) this.cards.delete(row.id);
        this.settle(row.projectId, row.id, picked.trim(), by);
      })
      .catch((err: unknown) => log.warn("remote assist approval could not be settled", { hostId: row.id, err: String(err).slice(0, 200) }));
    return true;
  }

  /** 插件房间里有主机来问时推给主人的那一句：哪台、密钥变没变、去哪里答。短句（推送正文有长度上限，结尾那句不能被截掉）。 */
  private approvalPushText(row: RemoteHostRecord, req: RemoteReconnectRequest): string {
    const title = remoteQuote(row.label || normalizeMeta(req.meta ?? {}, row).name || row.id);
    return `${title} wants to reconnect after a restart${req.keyChanged ? " with a different machine key" : ""}. Open Plugins › iPhone to answer.`;
  }

  /**
   * 卡片正文（一段；插件房间里就是 `RemoteHostInfo.approval.text`）：谁、主机名、OS 用户、系统 / 架构、程序版本、机器密钥（变了 / 第一次出示）、上次在线。
   * 主机自报的值用这条连接的自述（落盘前已过 `normalizeMeta`），一律截断加引号（prompt.ts 同一个口径），系统 / 架构只留 `[A-Za-z0-9._-]`。
   */
  private cardText(row: RemoteHostRecord, req: RemoteReconnectRequest): string {
    const meta = normalizeMeta(req.meta ?? {}, row);
    const title = remoteQuote(row.label || meta.name || row.id);
    const key = req.keyChanged
      ? " — this key is different from the one allowed before."
      : row.machine
        ? " — the same key as before."
        : " — first time this machine shows a key.";
    const seenAt = this.hosts.get(row.id)?.lastSeenAt ?? null;
    const seen = seenAt ? `Last online ${new Date(seenAt).toISOString().slice(0, 16).replace("T", " ")} UTC.` : "Last online: not since this Studio started.";
    return `${title} wants to reconnect after a restart. Host name ${remoteQuote(meta.name || "?", 64)}, OS user ${remoteQuote(meta.user || "?", 64)}, ${remoteToken(meta.os)}/${remoteToken(meta.arch)}, genkiai-assist ${remoteQuote(meta.version || "?", 32)}. Machine key ${req.fp}${key} ${seen}`;
  }

  /**
   * 插件房间的主人在 Plugins › iPhone 里对重新接入请求作答（`POST …/remote-assist/approval`；调用方已认过他就是这间房的主人）。
   * `key` 得是此刻挂着的那份请求的（`approval.key`）：没有请求、或请求已经不是他看到的那一份（换了密钥、又开了一次机）⇒ 409 `approval_changed`，
   * 什么都不改，他读过新的主机表再答。之后与卡上的决定走同一段 `settle`：允许时把等着的那条连接接进来，永久拒绝时封掉这把密钥并收回主机。
   */
  decideApproval(projectId: string, hostId: string, key: unknown, decision: unknown, by: { id: string; name: string }): void {
    if (!isPrivateRoom(projectId)) throw new RemoteAssistError(404, "no_such_route", "unknown remote-assist route");
    const picked = typeof decision === "string" && Object.hasOwn(APPROVAL_DECISIONS, decision) ? APPROVAL_DECISIONS[decision] : undefined;
    if (!picked) throw new RemoteAssistError(400, "bad_decision", "decision must be allow, trust, deny or block");
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId || row.pending || !this.roomAlive(projectId)) throw new RemoteAssistError(404, "no_host", "that host is not in your iPhone plugin");
    const changed = new RemoteAssistError(409, "approval_changed", "This request has changed. Check the connection again before you answer.");
    if (typeof key !== "string" || !key || !row.request || approvalKeyOf(row.request) !== key) throw changed;
    if (!this.settle(projectId, hostId, picked, { name: by.name, id: by.id }, key)) throw changed;
  }

  /** 项目聊天里落一行系统消息；插件房间没有聊天，不写。 */
  private notice(projectId: string, text: string, tone: "success" | "warn" | "danger"): void {
    if (!isPrivateRoom(projectId)) this.deps.notice?.(projectId, text, tone);
  }

  /**
   * 重新接入请求的决定（`by` = 谁点的；撤回 / 项目清扫 / Studio 关停 ⇒ null，请求留着）。四个选项之外的自由文本 ⇒ 请求还在，重开一张卡（不推）。
   * `key`（插件房间的作答带它）：只对这一份请求生效，主机表在同一把锁里再核一次。回这个决定有没有落下去。
   */
  private settle(projectId: string, hostId: string, picked: string, by: { name: string; id: string | null } | null, key?: string): boolean {
    if (!by) return false;
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId || row.pending) return false;
    const only = key === undefined ? undefined : (req: RemoteReconnectRequest): boolean => approvalKeyOf(req) === key;
    const title = remoteQuote(row.label || row.name || row.id);
    const host = this.hosts.get(hostId);
    switch (picked) {
      case RA_APPROVAL.allow:
      case RA_APPROVAL.trust: {
        const trust = picked === RA_APPROVAL.trust;
        const req = this.deps.table.approve(hostId, trust, only);
        if (!req) return false;
        const held = host?.held;
        // 等着的那条连接还开着、就是这份请求（同一次开机、同一把密钥）⇒ 当场接入（补走它当初 hello 的对账）
        if (host && held && held.boot === req.boot && held.fp === req.fp && held.ws.readyState === WebSocket.OPEN) {
          host.boot = held.boot;
          this.admit(host, held.ws, held.frame);
        }
        this.notice(projectId, trust ? `${by.name} trusted ${title}. It will not ask again after a restart.` : `${by.name} allowed ${title} to reconnect.`, "success");
        this.scheduleBroadcast(projectId);
        log.info("remote host reconnect approved", { projectId, hostId, by: by.id, trusted: trust, fingerprint: req.fp, admitted: host?.ws === held?.ws && !!held });
        return true;
      }
      case RA_APPROVAL.deny: {
        const d = this.deps.table.deny(hostId, only);
        if (!d) return false;
        const held = host?.held;
        if (host && held) {
          host.held = null;
          this.sendTo(held.ws, { t: "bye", reason: "denied", retryAfterMs: d.retryAfterMs });
          held.ws.close(RA_CLOSE_DENIED, "denied");
        }
        this.notice(projectId, `${by.name} denied ${title}.`, "warn");
        this.scheduleBroadcast(projectId);
        log.info("remote host reconnect denied", { projectId, hostId, by: by.id, denyCount: d.denyCount, retryAfterMs: d.retryAfterMs });
        return true;
      }
      case RA_APPROVAL.denyForever: {
        // 项目的卡：「只有主人能点」由 ws-hub 的 ask.answer 按 `ownerOnlyOptions` 判过了。插件房间：作答的人就是这间房的主人，请求还得是他看到的那一份
        if (only && !(row.request && only(row.request))) return false;
        const fp = row.request?.fp ?? row.machine?.fp ?? null;
        if (fp) this.deps.table.block({ projectId, fingerprint: fp, title: row.label || row.name || row.id, os: row.os, by: by.name });
        this.revokePermanently(projectId, hostId);
        this.notice(projectId, `${by.name} permanently denied ${title}.`, "danger");
        log.warn("remote host permanently denied", { projectId, hostId, by: by.id, fingerprint: fp });
        return true;
      }
      default:
        if (row.request) this.ensureCard(row, false);
        return false;
    }
  }

  /** 卡被撤（主机被删 / 自退）。 */
  private withdrawCard(hostId: string): void {
    const open = this.cards.get(hostId);
    if (!open) return;
    this.cards.delete(hostId);
    this.deps.asks?.withdraw(open.askId, withdrawalReason("this card was withdrawn because the Remote Instance host was deleted."));
  }

  /** 永久拒绝：走现有收回（删行、名额腾出、在跑的记 lost），它的连接收 `bye revoked permanent` + 4401；`pending` = 还没进 `ws` / `held` 的那条（hello 判出来的）。 */
  private revokePermanently(projectId: string, hostId: string, pending?: WebSocket): void {
    this.permanent.add(hostId);
    try {
      this.deps.table.revoke(hostId); // → onTokenInvalidated → dropHost
    } finally {
      this.permanent.delete(hostId);
    }
    if (pending) {
      this.sendTo(pending, { t: "bye", reason: "revoked", permanent: true });
      pending.close(RA_CLOSE_UNAUTHORIZED, "revoked");
      setTimeout(() => pending.terminate(), 2_000).unref();
    }
    this.scheduleBroadcast(projectId);
  }

  private onFrame(host: HostLive, frame: Record<string, unknown>): void {
    host.lastSeenAt = this.now();
    if (!host.online) this.setOnline(host, this.now());
    const t = frame["t"];
    if (t === "guard") {
      this.onGuard(host, frame);
      return;
    }
    if (t === "liveState") {
      this.onLiveState(host, frame);
      return;
    }
    if (t === "status") {
      host.memLoad = loadOf(frame["memLoad"]) ?? host.memLoad;
      for (const j of Array.isArray(frame["jobs"]) ? frame["jobs"] : []) {
        const id = str((j as Record<string, unknown>)?.["id"]);
        const job = id ? this.jobs.get(id) : undefined;
        if (job && job.info.hostId === host.id && job.info.state === "sent" && (j as Record<string, unknown>)["state"] === "running") this.mark(job, "running");
      }
      return;
    }
    const jobId = str(frame["jobId"]);
    const job = jobId ? this.jobs.get(jobId) : undefined;
    if (!job || job.info.hostId !== host.id) return;
    if (t === "start") {
      if (job.info.state === "sent" || job.info.state === "queued") {
        job.info.startedAt = num(frame["at"]) ?? this.now();
        this.mark(job, "running");
      }
      return;
    }
    if (t === "exit") {
      // 记成 lost 之后同一台主机补来的 exit（断线重连后待发队列重放）照收：lost 是我们猜的，exit 是事实
      const code = num(frame["code"]);
      const signal = str(frame["signal"]) || null;
      const error = str(frame["error"]) || null;
      this.finish(job, stateOfExit(code, signal, error), code, signal, error, num(frame["at"]) ?? this.now(), true);
      return;
    }
    if (t === "done") {
      // 产物都传完了：清掉半截的分片（连同它们占的账）；态已由 exit 定
      for (const name of [...job.parts.keys()]) this.dropPart(job, name);
      this.wake(job);
      this.scheduleBroadcast(job.projectId);
    }
  }

  /**
   * genkiai-assist 按内存判断。整机占用达到 90% 且任务内存连续两次增长、合计至少 64 MB，任务内存到上限，或整机内存将尽时，
   * 主机停止任务（或它留下的进程）并发 `guard` 帧。进程数只用于诊断。这里记一行 WARN、记在主机上（面板 /
   * `genkiai-remote hosts` / 每轮现状段），并在项目聊天里落一行系统消息：stop 是 danger，warn 每台至多 `guardWarnEveryMs` 一条。
   * 主机不可全信（review @ 146ea197）：每台每分钟至多处理 `guardFramesPerMinute` 帧；stop 必须带任务 id，不能是别的主机的任务，
   * 同一个 id 只收一次（genkiai-assist 每棵树至多停一次）；stop 每台每 `guardWarnEveryMs` 至多写 `guardStopNotices` 条聊天。
   * Studio 重启后不认识的 id 照收：任务留下的进程可能在重启后才被停。
   */
  private onGuard(host: HostLive, frame: Record<string, unknown>): void {
    const at = this.now();
    if (at - host.guardFrames.at >= 60_000) host.guardFrames = { at, n: 0 };
    if (++host.guardFrames.n > RA_LIMITS.guardFramesPerMinute) {
      if (host.guardFrames.n === RA_LIMITS.guardFramesPerMinute + 1) log.warn("remote assist guard frames dropped", { projectId: host.projectId, hostId: host.id, perMinute: RA_LIMITS.guardFramesPerMinute });
      return;
    }
    const level = frame["level"] === "stop" ? "stop" : "warn";
    const reason = str(frame["reason"]).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300);
    if (!reason) return;
    const jobId = str(frame["jobId"]).slice(0, 64);
    if (level === "stop") {
      const job = jobId ? this.jobs.get(jobId) : undefined;
      if (!jobId || (job && job.info.hostId !== host.id) || host.guardStops.ids.includes(jobId)) return;
      host.guardStops.ids = [...host.guardStops.ids, jobId].slice(-RA_LIMITS.guardStopIdsKept);
    }
    host.guard = { level, reason, at, ...(jobId ? { jobId } : {}) };
    host.memLoad = loadOf(frame["memLoad"]) ?? host.memLoad;
    log.warn("remote assist guard", { projectId: host.projectId, hostId: host.id, level, jobId: jobId || null, reason, procs: num(frame["procs"]), memBytes: num(frame["memBytes"]), memLoad: host.memLoad });
    this.scheduleBroadcast(host.projectId);
    if (level === "warn") {
      if (at - host.guardWarnAt < RA_LIMITS.guardWarnEveryMs) return;
      host.guardWarnAt = at;
    } else {
      if (at - host.guardStops.at >= RA_LIMITS.guardWarnEveryMs) {
        host.guardStops.at = at;
        host.guardStops.n = 0;
      }
      if (++host.guardStops.n > RA_LIMITS.guardStopNotices) return;
    }
    const row = this.deps.table.get(host.id);
    const title = remoteQuote(row?.label || host.meta.name || host.id);
    this.notice(
      host.projectId,
      level === "stop" ? `genkiai-assist on ${title} stopped job ${jobId}: ${reason}` : `genkiai-assist on ${title}: ${reason}`,
      level === "stop" ? "danger" : "warn",
    );
  }

  // ─── 手机（只给成员的 iPhone 插件房间）：检查 / 绑定 / 释放的作业与实时画面 ─────────

  /** phone-view.ts 的 `PhoneViewManager` 接上来（studio.ts 装配时）：主机的实时画面帧、状态与上下线都报给它。 */
  attachLiveSink(sink: RemoteLiveSink | null): void {
    this.liveSink = sink;
  }

  /** 报给实时画面的出口：它抛了只记一行（不能让观看端那头的错掀翻主机连接的帧处理）。 */
  private toSink(fn: (sink: RemoteLiveSink) => void): void {
    if (!this.liveSink) return;
    try {
      fn(this.liveSink);
    } catch (err) {
      log.warn("remote live sink failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * `skills/remote-iphone/iphone.py` 的全文与 sha256（检查作业作为作业文件送、实时画面随 `live on` 帧送）。每次现读（只在起会话 / 跑检查时读，
   * 约 100 KB）：发布树里的文件换了，下一次就送新的。只读发布树（studio.ts 按 `platformSkillsDir` 给路径），不碰租户树。没配路径 / 读不出 ⇒ null。
   */
  iphoneScript(): { buf: Buffer; text: string; sha256: string } | null {
    const path = this.deps.iphoneScriptPath;
    if (!path) return null;
    try {
      const buf = readFileSync(path);
      return { buf, text: buf.toString("utf8"), sha256: createHash("sha256").update(buf).digest("hex") };
    } catch (err) {
      log.warn("iphone helper unreadable", { path, err: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * 一间插件房间的那台主机（实时画面用；一间房至多一台）：待接入的 `pending`；不是插件房间 / 房间不活 / 没有 ⇒ null。读主机表（读盘），只在起会话与主机事件时调。
   */
  roomHost(projectId: string): { id: string; label: string; online: boolean; caps: string[]; pending: boolean } | null {
    if (!isPrivateRoom(projectId) || !this.roomAlive(projectId)) return null;
    const row = this.deps.table.hostsOf(projectId)[0];
    if (!row) return null;
    const live = this.hosts.get(row.id);
    const label = row.label || live?.meta.name || row.name || row.id;
    if (row.pending) return { id: row.id, label, online: false, caps: [], pending: true };
    const online = !!live?.online && !!live.ws && live.ws.readyState === WebSocket.OPEN;
    return { id: row.id, label, online, caps: live ? [...live.caps] : [], pending: false };
  }

  /**
   * 在这台主机上开手机实时画面（只给插件房间）：发 `live on`（带 iphone.py 全文与 sha256、帧率 / 缩放 / 画质），回会话 id。
   * 这条连接上已有会话 ⇒ 先发 `live off` 顶掉。主机不在线 / 没报 `live` 能力 / 没有 iphone.py / 帧太大 ⇒ 不发、回码。
   */
  liveStart(projectId: string, hostId: string, opts: { fps?: number; scale?: number; quality?: number } = {}): LiveStartResult {
    const row = this.deps.table.get(hostId);
    if (!isPrivateRoom(projectId) || !row || row.projectId !== projectId || row.pending || !this.roomAlive(projectId)) {
      return { ok: false, code: "no_host", message: "There is no connected host." };
    }
    const host = this.hosts.get(hostId);
    if (!host?.online || !host.ws || host.ws.readyState !== WebSocket.OPEN) return { ok: false, code: "offline", message: "The host is offline." };
    if (!host.caps.includes("live")) return { ok: false, code: "outdated", message: "Update genkiai-assist on the host." };
    const script = this.iphoneScript();
    if (!script) return { ok: false, code: "no_script", message: "The phone helper is not available on this Studio." };
    const id = newId("lv");
    const frame = {
      t: "live",
      id,
      on: true,
      script: script.text,
      sha256: script.sha256,
      fps: msIn(opts.fps, 1, 15, 8),
      scale: msIn(opts.scale, 25, 100, 50),
      quality: msIn(opts.quality, 10, 90, 45),
    };
    // 主机按 welcome 的 frameBytes 收帧：超了它会把整条连接关掉，宁可这里不发
    if (Buffer.byteLength(JSON.stringify(frame)) > RA_LIMITS.frameBytes) return { ok: false, code: "too_large", message: "The phone helper is too large to send to the host." };
    if (host.live) {
      this.send(host, { t: "live", id: host.live.id, on: false });
      this.endLive(host, "replaced");
    }
    if (!this.send(host, frame)) return { ok: false, code: "offline", message: "The host is offline." };
    host.live = { id, startedAt: this.now(), frames: 0, bytes: 0, dropped: 0 };
    host.liveRate = { at: 0, n: 0 };
    log.info("remote live started", { projectId, hostId, liveId: id, fps: frame.fps, scale: frame.scale, quality: frame.quality, scriptSha: script.sha256.slice(0, 12) });
    return { ok: true, id };
  }

  /** 关掉这台主机上的那个会话（id 对得上才关；主机收 `live off`，回来的 `ended` 已经对不上会话、不再转）。 */
  liveStop(projectId: string, hostId: string, liveId: string, why = "stopped"): void {
    const host = this.hosts.get(hostId);
    if (!host || host.projectId !== projectId || host.live?.id !== liveId) return;
    this.send(host, { t: "live", id: liveId, on: false });
    this.endLive(host, why);
  }

  /** 一条观看端输入送到主机（`liveIn`）：再过一遍 `phoneLiveInput`（只发重建过的对象）；会话对不上 / 连接不在 ⇒ false。 */
  liveInput(projectId: string, hostId: string, liveId: string, input: unknown): boolean {
    const host = this.hosts.get(hostId);
    if (!host || host.projectId !== projectId || host.live?.id !== liveId) return false;
    const clean = phoneLiveInput(input);
    if (!clean) return false;
    // 人在实时画面里操作手机：席位的作业等一会儿（phone-lock.ts「人优先」）
    this.phoneLocks.noteHuman(projectId);
    return this.send(host, { t: "liveIn", id: liveId, input: clean });
  }

  /** 会话结束（不发帧）：记一行带计数的日志、清掉。 */
  private endLive(host: HostLive, why: string): void {
    const live = host.live;
    if (!live) return;
    host.live = null;
    log.info("remote live ended", { projectId: host.projectId, hostId: host.id, liveId: live.id, why, ms: this.now() - live.startedAt, frames: live.frames, bytes: live.bytes, dropped: live.dropped });
  }

  /**
   * 已接入连接上的一帧二进制 = 手机实时画面的一帧：`[u32 BE 头长][头 JSON {t:"liveFrame",id,seq,w,h}][JPEG]`。
   * 头不对（太短、头长越界、不是 JSON 对象、`t` 不是 liveFrame）⇒ 照旧按「不收二进制」关 1003。会话 id 对不上（刚关掉的、别的）⇒ 丢，不回 ack。
   * 对得上 ⇒ 先回 `liveAck`（Studio 收到就算，genkiai-assist 至多 2 帧未确认），再转给观看端；过大、不是 JPEG、超速的只计数不转。
   */
  private onLiveFrame(host: HostLive, ws: WebSocket, buf: Buffer): void {
    host.lastSeenAt = this.now();
    let header: Record<string, unknown> | null = null;
    if (buf.length >= 4) {
      const hlen = buf.readUInt32BE(0);
      if (hlen >= 2 && hlen <= RA_LIMITS.liveHeaderBytes && 4 + hlen <= buf.length) {
        try {
          const v = JSON.parse(buf.subarray(4, 4 + hlen).toString("utf8")) as unknown;
          if (v && typeof v === "object" && !Array.isArray(v)) header = v as Record<string, unknown>;
        } catch {
          header = null;
        }
        if (header && header["t"] === "liveFrame") {
          const live = host.live;
          const id = str(header["id"]);
          const seq = num(header["seq"]);
          if (!live || id !== live.id || seq === null || !Number.isInteger(seq) || seq < 0) return;
          this.send(host, { t: "liveAck", id, seq });
          const jpeg = buf.subarray(4 + hlen);
          const w = num(header["w"]);
          const h = num(header["h"]);
          const now = this.now();
          if (now - host.liveRate.at >= 1000) host.liveRate = { at: now, n: 0 };
          const tooFast = ++host.liveRate.n > RA_LIMITS.liveFramesPerSecond;
          const shaped = w !== null && h !== null && Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1 && w <= 8192 && h <= 8192;
          const isJpeg = jpeg.length >= 4 && jpeg.length <= RA_LIMITS.liveFrameBytes && jpeg[0] === 0xff && jpeg[1] === 0xd8;
          if (tooFast || !shaped || !isJpeg) {
            live.dropped += 1;
            return;
          }
          live.frames += 1;
          live.bytes += jpeg.length;
          // 拷一份：`ws` 给的缓冲可能是一整块分片里的视图，观看端那头会排队持有它
          this.toSink((k) => k.frame(host.projectId, host.id, id, { seq, w: w!, h: h!, jpeg: Buffer.from(jpeg) }));
          return;
        }
      }
    }
    log.warn("remote host binary frame refused: not a live frame", { projectId: host.projectId, hostId: host.id, bytes: buf.length });
    ws.close(1003, "text frames only");
  }

  /** `liveState`（starting / live / ended）：会话 id 对得上才转；ended ⇒ 会话收尾。原因与屏幕大小是主机报的，清洗后转。 */
  private onLiveState(host: HostLive, frame: Record<string, unknown>): void {
    const live = host.live;
    const id = str(frame["id"]);
    if (!live || id !== live.id) return;
    const st = frame["state"];
    if (st !== "starting" && st !== "live" && st !== "ended") return;
    const dim = (v: unknown): number | null => {
      const n = num(v);
      return n !== null && Number.isInteger(n) && n >= 1 && n <= 8192 ? n : null;
    };
    const reason = cleanLine(frame["reason"], 300) || null;
    if (st === "ended") this.endLive(host, reason ?? "ended");
    this.toSink((k) => k.state(host.projectId, host.id, id, { state: st, reason, w: dim(frame["w"]), h: dim(frame["h"]) }));
  }

  /**
   * 主人在 Plugins › iPhone 里点的「检查 / 绑定 / 释放」：在他插件房间的主机上跑**一条**作业 —— 当下的 iphone.py 作为作业文件、
   * 命令 `python3 iphone.py check --json [--do setup|release]`，等它结束（check 45 s、setup / release 80 s，再宽限 10 s；`opts.timeoutMs` 换掉作业时限，删整条连接时用），
   * 这台正在被删（`deleteRoomConnection`）⇒ 409 `phone_busy`，删除自己的 release（`opts.deleting`）例外；
   * 读 stdout 最后一个 JSON 对象，逐字段清洗成 `RemotePhoneCheck`。
   * 主机不在线 / 没接入 ⇒ 不跑作业，`missing: host_offline`。没有 JSON：`python3` 找不到 ⇒ `no_python`；别的 ⇒ `host_failed`（最后一行错误）。
   * 等到时限还没结束（比如排在主机上别的作业后面）⇒ 作业收 term、`phoneOpKillAfterMs` 后还在就 kill，回 `host_failed`「did not finish in time and was stopped」。
   * 不是席位起的作业（不经 `/internal/remote`），作业照常进主机的任务表。同一台同时只跑一个（409 `phone_busy`），占位跟着作业走（`phoneBusyJob`）：
   * 作业到终态（lost 也放）、或离开内存（主机被收回 / 删掉）才放；HTTP 先返回不放。记成 lost 的作业挂上 kill：主机重连说它还在跑 ⇒ 改回 running、
   * 又占上，并当场补发 kill。
   */
  async phoneOp(projectId: string, hostId: string, op: RemotePhoneOp, opts: { timeoutMs?: number; deleting?: boolean } = {}): Promise<RemotePhoneCheck> {
    if (op !== "check" && op !== "setup" && op !== "release") throw new RemoteAssistError(400, "bad_op", "op must be check, setup or release");
    if (!isPrivateRoom(projectId)) throw new RemoteAssistError(404, "no_such_route", "unknown remote-assist route");
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId || !this.roomAlive(projectId)) throw new RemoteAssistError(404, "no_host", "that host is not in your iPhone plugin");
    if (this.deletingHosts.has(hostId) && !opts.deleting) throw new RemoteAssistError(409, "phone_busy", "This iPhone connection is being deleted.");
    const at = this.now();
    const studioSays = (code: "host_offline" | "no_python" | "host_failed", text: string, message: string | null = null): RemotePhoneCheck => ({
      op,
      at,
      ready: false,
      phone: null,
      binding: "unknown",
      missing: [{ code, text }],
      message,
    });
    const host = this.hosts.get(hostId);
    if (row.pending || !host?.online || !host.ws || host.ws.readyState !== WebSocket.OPEN) {
      return studioSays("host_offline", "The host is offline. Start genkiai-assist on it, then check again.");
    }
    if (this.phoneBusyJob(hostId)) throw new RemoteAssistError(409, "phone_busy", "A phone check is already running on this host. Wait for it to finish.");
    const script = this.iphoneScript();
    if (!script) throw new RemoteAssistError(503, "phone_helper_missing", "The phone helper is not available on this Studio.");
    // 从查占位到占上之间没有 await：两个并发请求不会都过闸
    const file = this.acceptInboxChunk(projectId, { name: "iphone.py", fileId: null, off: 0, data: script.buf, final: true, sha256: script.sha256 });
    const timeoutMs = opts.timeoutMs ?? (op === "check" ? RA_LIMITS.phoneCheckMs : RA_LIMITS.phoneSetupMs);
    const title = op === "check" ? "iPhone check" : op === "setup" ? "iPhone set up" : "iPhone release";
    const info = this.run(projectId, hostId, { title, script: `python3 iphone.py check --json${op === "check" ? "" : ` --do ${op}`}`, files: [{ name: "iphone.py", fileId: file.fileId }], timeoutMs });
    const job = this.jobs.get(info.id);
    if (!job) return studioSays("host_failed", "The phone check could not be started.");
    const busyIds = this.phoneBusy.get(hostId) ?? new Set<string>();
    busyIds.add(job.info.id);
    this.phoneBusy.set(hostId, busyIds);
    try {
      await this.waitFinished(job, timeoutMs + RA_LIMITS.phoneOpGraceMs);
      const out = this.tailLog(job, "out", RA_LIMITS.phoneOutTailBytes);
      const err = this.tailLog(job, "err", 16 * 1024);
      const parsed = phoneCheckOf(out);
      const state = job.info.state;
      log.info("remote phone op", { projectId, hostId, op, jobId: job.info.id, state, exit: job.info.exit, parsed: !!parsed, ms: this.now() - at });
      if (parsed) return { op, at, ...parsed };
      const lastErr = lastLineOf(Buffer.from(err, "utf8"));
      if (!FINISHED.has(state)) {
        // 时限到了作业还在（排在主机上 / 还在跑 / 主机断着）：停掉它，占位留到它真的结束
        this.stopPhoneJob(job, op);
        return studioSays("host_failed", "The phone check did not finish in time and was stopped. Check again in a moment.", lastErr);
      }
      if (/python3/i.test(err) && /(not found|no such file)/i.test(err)) return studioSays("no_python", "Install Python 3 on the host (python3 must be on the PATH of the user that runs genkiai-assist).");
      if (state === "lost") {
        // lost 是 Studio 猜的：主机重连时若说它还在跑，就会被改回 running —— 挂上 kill，重连接入后当场补发
        job.signal = "kill";
        return studioSays("host_offline", "The host went offline during the phone check. Check again when it is back.");
      }
      if (state === "timeout") return studioSays("host_failed", "The phone check did not finish in time.", lastErr);
      return studioSays("host_failed", lastErr ? `The phone check failed: ${lastErr}` : `The phone check failed (${job.info.error ?? `exit ${job.info.exit ?? "?"}`}).`, lastErr);
    } finally {
      // 作业已到终态 / 不在了 ⇒ 这里就放；还在（刚发了 term）⇒ 占位留着，等它结束时 `phoneBusyJob` 自己清
      this.phoneBusyJob(hostId);
    }
  }

  /**
   * 这台主机此刻被哪条手机作业占着（没有 ⇒ null）：还没到终态的那条。到了终态（lost 除外）或已离开内存的 ⇒ 当场清掉；lost 的不占、id 留着
   * （主机重连说它还在跑 ⇒ 改回 running ⇒ 又占上）。所以占位永远卡不住。冒烟 / 诊断也读它。
   */
  phoneBusyJob(hostId: string): string | null {
    const ids = this.phoneBusy.get(hostId);
    if (!ids) return null;
    let busy: string | null = null;
    for (const id of [...ids]) {
      const job = this.jobs.get(id);
      if (!job || (FINISHED.has(job.info.state) && job.info.state !== "lost")) ids.delete(id);
      else if (!FINISHED.has(job.info.state)) busy ??= id;
    }
    if (!ids.size) this.phoneBusy.delete(hostId);
    return busy;
  }

  /** 等到超时的手机作业：发 term（排着的就地作废；主机断着 ⇒ 记在作业上、重连补发），`phoneOpKillAfterMs` 后还没到终态 ⇒ kill。 */
  private stopPhoneJob(job: Job, op: RemotePhoneOp): void {
    const { projectId } = job;
    const jobId = job.info.id;
    let pending = false;
    try {
      pending = this.signal(projectId, jobId, "term").pending;
    } catch {
      /* 刚好结束了 */
    }
    log.warn("remote phone op timed out; job stopped", { projectId, hostId: job.info.hostId, op, jobId, state: job.info.state, pending });
    const t = setTimeout(() => {
      if (this.closed || this.jobs.get(jobId) !== job || FINISHED.has(job.info.state)) return;
      try {
        this.signal(projectId, jobId, "kill");
        log.warn("remote phone op job still running after term; killed", { projectId, hostId: job.info.hostId, op, jobId });
      } catch {
        /* 刚好结束了 */
      }
    }, RA_LIMITS.phoneOpKillAfterMs);
    t.unref();
  }

  /** 等一条作业到终态（或 `ms` 到、或关停）。 */
  private async waitFinished(job: Job, ms: number): Promise<void> {
    const deadline = this.now() + ms;
    while (!FINISHED.has(job.info.state) && this.now() < deadline && !this.closed && this.jobs.get(job.info.id) === job) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.max(1, Math.min(1_000, deadline - this.now())));
        function done() {
          clearTimeout(t);
          job.waiters.delete(done);
          resolve();
        }
        job.waiters.add(done);
      });
    }
  }

  /** 一条作业某个流的最后 `max` 字节（UTF-8 解，开头可能半个字）。文件长度 = 已收的字节数（`seen`）。 */
  private tailLog(job: Job, fd: "out" | "err", max: number): string {
    const path = join(job.dir, `${fd}.log`);
    const size = job.seen[fd];
    if (size <= 0 || !existsSync(path)) return "";
    const h = openSync(path, "r");
    try {
      const len = Math.min(max, size);
      if (len <= 0) return "";
      const buf = Buffer.alloc(len);
      const n = readSync(h, buf, 0, len, size - len);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(h);
    }
  }

  // ─── 内部 ───────────────────────────────────────────────────────────

  private liveOf(identity: RemoteHostIdentity, row?: { name: string; os: string; arch: string; user: string; version: string; enrolledAt: number }): HostLive {
    let live = this.hosts.get(identity.id);
    if (!live) {
      const rec = row ?? this.deps.table.get(identity.id);
      live = {
        id: identity.id,
        projectId: identity.projectId,
        ws: null,
        lastSeenAt: null,
        online: false,
        onlineSince: null,
        offlineSince: null,
        meta: { name: rec?.name ?? "", os: rec?.os ?? "", arch: rec?.arch ?? "", user: rec?.user ?? "", version: rec?.version ?? "" },
        enrolledAt: rec?.enrolledAt ?? this.now(),
        jobs: [],
        outdated: false,
        boot: null,
        held: null,
        memLoad: null,
        guard: null,
        guardWarnAt: 0,
        guardFrames: { at: 0, n: 0 },
        guardStops: { at: 0, n: 0, ids: [] },
        pendingHello: new Set(),
        caps: [],
        live: null,
        liveRate: { at: 0, n: 0 },
      };
      this.hosts.set(identity.id, live);
    }
    return live;
  }

  private hostOf(projectId: string, hostId: string): HostLive {
    const row = this.deps.table.get(hostId);
    if (!row || row.projectId !== projectId || !this.roomAlive(projectId)) throw new RemoteAssistError(404, "no_host", "that host is not paired with this project");
    if (row.pending) throw new RemoteAssistError(409, "host_pending", "that host was created but its machine has not connected yet — someone in the project runs the install command from Remote Instance on that machine first");
    return this.liveOf(row, row);
  }

  private hostJob(host: RemoteHostIdentity, jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job || job.info.hostId !== host.id || job.projectId !== host.projectId) throw new RemoteAssistError(404, "no_job", "no such job for this host");
    return job;
  }

  private jobOfOrThrow(projectId: string, jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId) throw new RemoteAssistError(404, "no_job", "no such job in this project");
    return job;
  }

  private assertQueueRoom(host: HostLive): void {
    const open = host.jobs.filter((id) => !FINISHED.has(this.jobs.get(id)?.info.state ?? "lost")).length;
    if (open >= RA_LIMITS.queuePerHost) throw new RemoteAssistError(429, "queue_full", `this host already has ${RA_LIMITS.queuePerHost} jobs waiting or running`);
  }

  private newJob(host: HostLive, kind: "run" | "shot", title: string): Job {
    const id = newId("rj");
    const dir = join(this.root, host.projectId, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const job: Job = {
      info: { id, hostId: host.id, kind, title, state: "queued", exit: null, createdAt: this.now(), startedAt: null, endedAt: null, bytes: { out: 0, err: 0 }, truncated: false, artifacts: [] },
      projectId: host.projectId,
      dir,
      spec: null,
      shot: null,
      seen: { out: 0, err: 0 },
      parts: new Map(),
      waiters: new Set(),
      bytes: 0,
      signal: null,
      estop: false,
    };
    this.jobs.set(id, job);
    host.jobs.push(id);
    this.evictMemory(host.projectId);
    return job;
  }

  private dispatch(host: HostLive, job: Job): void {
    // 房间没了：任务不下发（记 lost）
    if (!this.roomAlive(job.projectId)) {
      if (!FINISHED.has(job.info.state)) this.finish(job, "lost", null, null, "the assistant's connection was removed");
      return;
    }
    if (job.info.state !== "queued" || !host.ws || host.ws.readyState !== WebSocket.OPEN || !host.online) {
      this.scheduleBroadcast(job.projectId);
      return;
    }
    const frame = job.info.kind === "shot"
      ? { t: "shot", id: job.info.id, screen: job.shot?.screen ?? 0, format: job.shot?.format ?? "png" }
      : { t: "run", job: { id: job.info.id, shell: job.spec!.shell, script: job.spec!.script, cwd: job.spec!.cwd, env: job.spec!.env, timeoutMs: job.spec!.timeoutMs, files: job.spec!.files, artifacts: job.spec!.artifacts } };
    if (this.send(host, frame)) this.mark(job, "sent");
    else this.scheduleBroadcast(job.projectId);
  }

  private mark(job: Job, state: RemoteJobState): void {
    if (job.info.state === state) return;
    job.info.state = state;
    if (state === "running" && job.info.startedAt === null) job.info.startedAt = this.now();
    this.wake(job);
    this.scheduleBroadcast(job.projectId);
  }

  /** 收尾（幂等：已是终态就不动）。`overLost` ⇒ `lost` 也可以被改成主机报来的真实终态。 */
  private finish(job: Job, state: RemoteJobState, code: number | null, signal: string | null, error: string | null, at: number = this.now(), overLost = false): void {
    if (FINISHED.has(job.info.state) && !(overLost && job.info.state === "lost" && state !== "lost")) return;
    delete job.info.error;
    job.info.state = state;
    job.info.exit = code;
    job.info.endedAt = at;
    if (job.info.startedAt === null && state !== "lost") job.info.startedAt = at;
    if (error) job.info.error = error.slice(0, 500);
    else if (signal && signal !== "timeout") job.info.error = job.estop ? "emergency stop" : `killed by ${signal}`;
    this.wake(job);
    this.scheduleBroadcast(job.projectId);
  }

  /** 我们判了 lost、主机说它还在：回到在途态（之后照常收 exit）。 */
  private reopen(job: Job, state: "sent" | "running"): void {
    job.info.state = state;
    job.info.endedAt = null;
    job.info.exit = null;
    delete job.info.error;
    this.wake(job);
    this.scheduleBroadcast(job.projectId);
  }

  private wake(job: Job): void {
    for (const w of [...job.waiters]) w();
  }

  private send(host: HostLive, frame: Record<string, unknown>): boolean {
    return !!host.ws && this.sendTo(host.ws, frame);
  }

  private sendTo(ws: WebSocket, frame: Record<string, unknown>): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private setOnline(host: HostLive, at: number): void {
    host.onlineSince = at;
    if (host.online) return;
    host.online = true;
    host.offlineSince = null;
    this.scheduleBroadcast(host.projectId);
  }

  private setOffline(host: HostLive, why: { cause: "ws_close"; code: number; reason: string } | { cause: "silent_sweep"; sinceSeenMs: number }): void {
    if (!host.online) return;
    const now = this.now();
    const jobsInFlight = host.jobs.filter((id) => {
      const state = this.jobs.get(id)?.info.state;
      return state === "sent" || state === "running";
    }).length;
    log.info("remote host offline", { projectId: host.projectId, hostId: host.id, ...why,
      onlineMs: Math.max(0, now - (host.onlineSince ?? now)), liveEnded: !!host.live, jobsInFlight });
    host.online = false;
    host.onlineSince = null;
    host.offlineSince = now;
    this.scheduleBroadcast(host.projectId);
  }

  /** 这个 `requestId` 之前做出来的 id（没带 ⇒ null；带了但形状不对 ⇒ 400）。 */
  private replayOf(projectId: string, kind: string, requestId: string | null | undefined): string | null {
    if (!requestId) return null;
    if (!REQUEST_ID_RE.test(requestId)) throw new RemoteAssistError(400, "bad_request_id", "requestId must be 8-64 of [A-Za-z0-9_-]");
    return this.requests.get(`${projectId}:${kind}:${requestId}`)?.id ?? null;
  }

  private remember(projectId: string, kind: string, requestId: string | null | undefined, id: string): void {
    if (!requestId) return;
    while (this.requests.size >= RA_LIMITS.requestIdsMax) this.requests.delete(this.requests.keys().next().value!);
    this.requests.set(`${projectId}:${kind}:${requestId}`, { id, at: this.now() });
    this.saveRequests();
  }

  /** 上一任的回执：时刻一律记成现在（重启那一刻起再留 `requestIdTtlMs`），坏文件当没有。 */
  private loadRequests(): void {
    let rows: unknown;
    try {
      rows = JSON.parse(readFileSync(this.requestsFile, "utf8"));
    } catch {
      return;
    }
    if (!Array.isArray(rows)) return;
    const at = this.now();
    for (const row of rows.slice(-RA_LIMITS.requestIdsMax)) {
      if (Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "string") this.requests.set(row[0], { id: row[1], at });
    }
  }

  private saveRequests(): void {
    const tmp = `${this.requestsFile}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify([...this.requests].map(([key, r]) => [key, r.id])), { mode: 0o600 });
      renameSync(tmp, this.requestsFile);
    } catch (err) {
      log.warn("remote assist: cannot save request receipts", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 一台主机的急停闸：闸内对它的 run / shot 一律 409 `emergency_stop`，过了就撤闸。 */
  private assertNotFenced(hostId: string): void {
    const until = this.fences.get(hostId);
    if (until === undefined) return;
    if (this.now() >= until) {
      this.fences.delete(hostId);
      return;
    }
    throw new RemoteAssistError(409, "emergency_stop", "a project member pressed Emergency stop on this host — its remote jobs were stopped; do not rerun them unless a person asks you to", { retryAfterMs: until - this.now() });
  }

  /** 重发的 run / shot：第一次建的任务（还在 ⇒ 现在的态；已被挤出内存或 Studio 重启过 ⇒ 409，绝不再建一个）。 */
  /** 这个 requestId 已经建过的任务（routes.ts：插件房间的重发不再排手机锁）；没建过 ⇒ null，建过但已不在内存 ⇒ 409 `request_done`。 */
  jobForRequest(projectId: string, kind: "run" | "shot", requestId: string): RemoteJobInfo | null {
    return this.replayJob(projectId, kind, requestId);
  }

  private replayJob(projectId: string, kind: "run" | "shot", requestId: string | null | undefined): RemoteJobInfo | null {
    const id = this.replayOf(projectId, kind, requestId);
    if (!id) return null;
    const job = this.jobs.get(id);
    if (!job) throw new RemoteAssistError(409, "request_done", `this request already made job ${id}, which is no longer kept`, { jobId: id });
    return this.infoOf(job);
  }

  private touch(host: RemoteHostIdentity): void {
    const live = this.hosts.get(host.id);
    if (live) live.lastSeenAt = this.now();
  }

  /** 收回 / token 作废：撤它的重新接入卡、关 WS（已接入的与等批准的）、在跑的记 lost、内存里的条目删掉（任务目录随项目 LRU 走）。 */
  private dropHost(hostId: string, why: string): void {
    this.withdrawCard(hostId);
    const host = this.hosts.get(hostId);
    if (!host) return;
    const bye = this.permanent.has(hostId) ? { t: "bye", reason: "revoked", permanent: true } : { t: "bye", reason: "revoked" };
    // 已接入的、等批准的、还没发 hello 的连接一起关
    for (const ws of [host.ws, host.held?.ws, ...host.pendingHello]) {
      if (!ws) continue;
      this.sendTo(ws, bye);
      ws.close(RA_CLOSE_UNAUTHORIZED, "revoked");
      setTimeout(() => ws.terminate(), 2_000).unref();
    }
    host.ws = null;
    host.held = null;
    host.pendingHello.clear();
    this.endLive(host, "host removed");
    this.phoneBusy.delete(hostId);
    this.toSink((k) => k.hostChanged(host.projectId, hostId, "dropped"));
    for (const id of host.jobs) {
      const job = this.jobs.get(id);
      if (job && !FINISHED.has(job.info.state)) this.finish(job, "lost", null, null, why);
    }
    for (const id of host.jobs) this.dropJob(id);
    this.hosts.delete(hostId);
    this.scheduleBroadcast(host.projectId);
    log.info("remote host dropped", { projectId: host.projectId, hostId, why });
  }

  private dropJob(id: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    this.jobs.delete(id);
    const host = this.hosts.get(job.info.hostId);
    if (host) host.jobs = host.jobs.filter((j) => j !== id);
    this.account(job, -job.bytes);
    for (const w of [...job.waiters]) w();
    rmSync(job.dir, { recursive: true, force: true });
  }

  /** 记账（写之前先 `ensureRoom`）。 */
  private account(job: Job, delta: number): void {
    job.bytes += delta;
    this.addBytes(job.projectId, delta);
  }

  private addBytes(projectId: string, delta: number): void {
    this.projectBytes.set(projectId, Math.max(0, (this.projectBytes.get(projectId) ?? 0) + delta));
  }

  private finishedOldestFirst(projectId: string, except: string | null = null): Job[] {
    return [...this.jobs.values()].filter((j) => j.projectId === projectId && j.info.id !== except && FINISHED.has(j.info.state)).sort((a, b) => (a.info.endedAt ?? 0) - (b.info.endedAt ?? 0));
  }

  /** 要写 `n` 字节：项目账放得下 ⇒ true；放不下先丢最老的已结束任务（正在写的那个不丢），丢光还不够 ⇒ false（调用方不写）。 */
  private ensureRoom(projectId: string, n: number, except: string | null = null): boolean {
    const fits = (): boolean => (this.projectBytes.get(projectId) ?? 0) + n <= this.bytesLimit;
    if (fits()) return true;
    for (const j of this.finishedOldestFirst(projectId, except)) {
      this.dropJob(j.info.id);
      if (fits()) return true;
    }
    return fits();
  }

  /** 丢一个半截产物：删临时文件、退它占的账。 */
  private dropPart(job: Job, name: string): void {
    const p = job.parts.get(name);
    if (!p) return;
    rmSync(p.tmp, { force: true });
    job.parts.delete(name);
    this.account(job, -p.bytes);
  }

  private dropInbox(fileId: string): void {
    const f = this.inbox.get(fileId);
    if (!f) return;
    rmSync(f.path, { force: true });
    this.inbox.delete(fileId);
    this.addBytes(f.projectId, -f.bytes);
  }

  private evictMemory(projectId: string): void {
    const count = [...this.jobs.values()].filter((j) => j.projectId === projectId).length;
    if (count <= RA_LIMITS.jobsPerProjectInMemory) return;
    for (const j of this.finishedOldestFirst(projectId).slice(0, count - RA_LIMITS.jobsPerProjectInMemory)) this.dropJob(j.info.id);
  }

  private readLog(job: Job, fd: "out" | "err", from: number): { text: string; next: number } {
    const path = join(job.dir, `${fd}.log`);
    const size = job.seen[fd];
    const start = Math.min(Math.max(0, Math.floor(from) || 0), size);
    const len = Math.min(RA_LIMITS.logChunkBytes, size - start);
    if (len <= 0) return { text: "", next: start };
    const buf = Buffer.alloc(len);
    const h = openSync(path, "r");
    try {
      const n = readSync(h, buf, 0, len, start);
      return { text: buf.subarray(0, n).toString("utf8"), next: start + n };
    } finally {
      closeSync(h);
    }
  }

  private infoOf(job: Job): RemoteJobInfo {
    return { ...job.info, bytes: { ...job.info.bytes }, artifacts: job.info.artifacts.map((a) => ({ ...a })) };
  }

  private scheduleBroadcast(projectId: string): void {
    if (this.closed || this.pending.has(projectId)) return;
    const t = setTimeout(() => {
      this.pending.delete(projectId);
      try {
        // 插件房间没有订阅它的连接：主机表变了只告诉调用方（这位成员的 `plugins` 帧）；主机表本身他在 Plugins › iPhone 里自己读
        if (isPrivateRoom(projectId)) this.deps.privateRoomChanged?.(projectId);
        else this.deps.broadcast(projectId, { t: "remoteAssist", projectId, hosts: this.hostsOf(projectId) });
      } catch (err) {
        log.warn("remote assist broadcast failed", { projectId, err: err instanceof Error ? err.message : String(err) });
      }
    }, RA_LIMITS.broadcastCoalesceMs);
    t.unref();
    this.pending.set(projectId, t);
  }

  private sweep(): void {
    const now = this.now();
    for (const host of this.hosts.values()) {
      if (host.online && host.lastSeenAt !== null && now - host.lastSeenAt > RA_LIMITS.offlineAfterMs) {
        this.setOffline(host, { cause: "silent_sweep", sinceSeenMs: now - host.lastSeenAt });
        this.endLive(host, "host offline");
        if (host.ws) {
          const ws = host.ws;
          host.ws = null;
          ws.terminate();
        }
        this.toSink((k) => k.hostChanged(host.projectId, host.id, "offline"));
      }
      // 等批准的连接 60 s 没动静（status / ping 都没有）⇒ 掐掉，主机自己重连（同一次开机 ⇒ 回到同一张卡）
      if (host.held && now - host.held.seenAt > RA_LIMITS.offlineAfterMs) {
        const ws = host.held.ws;
        host.held = null;
        ws.terminate();
      }
      if (!host.online && host.offlineSince !== null && now - host.offlineSince > RA_LIMITS.lostAfterOfflineMs) {
        for (const id of host.jobs) {
          const job = this.jobs.get(id);
          if (job && (job.info.state === "sent" || job.info.state === "running")) this.finish(job, "lost", null, null, "the host went offline");
        }
      }
    }
    for (const [id, f] of [...this.inbox]) if (now - f.at > RA_LIMITS.inboxTtlMs) this.dropInbox(id);
    // 回执：任务 / 上传还在内存里就一直留着（重发不放弃，过了 TTL 也不能再建一个），离开内存之后再留 requestIdTtlMs
    let dropped = false;
    for (const [key, r] of [...this.requests]) {
      if (this.jobs.has(r.id) || this.inbox.has(r.id)) r.at = now;
      else if (now - r.at > RA_LIMITS.requestIdTtlMs) {
        this.requests.delete(key);
        dropped = true;
      }
    }
    if (dropped) this.saveRequests();
  }

  /** 冒烟 / 诊断：立刻把合并中的广播发出去。 */
  flush(): void {
    for (const [pid, t] of this.pending) {
      clearTimeout(t);
      this.pending.delete(pid);
      this.deps.broadcast(pid, { t: "remoteAssist", projectId: pid, hosts: this.hostsOf(pid) });
    }
  }

  /** 冒烟 / 诊断：这个项目在磁盘账上记了多少字节（输出 + 产物含半截 + inbox）。 */
  bytesOf(projectId: string): number {
    return this.projectBytes.get(projectId) ?? 0;
  }

  /** 冒烟：当作时间过去了（离线 / lost / inbox 扫描都按 `now` 算）。 */
  sweepNow(): void {
    this.sweep();
  }

  async shutdown(): Promise<void> {
    // 先停推送记录（给到达作业发 term，连接还在才送得到）
    this.phoneHooks?.close();
    this.phoneNotes?.close();
    this.phoneLocks.close();
    this.closed = true;
    clearInterval(this.sweeper);
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
    for (const host of this.hosts.values()) {
      for (const ws of [host.ws, host.held?.ws]) {
        if (!ws) continue;
        this.sendTo(ws, { t: "bye", reason: "shutdown" });
        ws.close(1001, "shutdown");
      }
      host.ws = null;
      host.held = null;
    }
    for (const job of this.jobs.values()) for (const w of [...job.waiters]) w();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    // 目录在下一任启动时清；这里不删（关停要快）
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** 内存占用（%）：0–100 的数取整，别的不认。 */
const loadOf = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n >= 0 && n <= 100 ? Math.round(n) : null;
};

/** `ws` 的消息体 → 一块 Buffer。 */
const rawBuffer = (data: RawData): Buffer => (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));

const PHONE_BINDINGS: ReadonlySet<string> = new Set(["this", "other", "none", "unknown"]);
/**
 * `iphone.py check --json` 的 stdout ⇒ 清洗过的结果（不含 op / at）：从最后一行往前找第一个能解析成「带布尔 `ready` 的对象」的行。
 * 主机上来的都是数据：每个字段按形状取、截断、去控制字符；`missing` 至多 16 条、码只认 `[a-z0-9_]`；手机标识只留安全字符。找不到 ⇒ null。
 */
export function phoneCheckOf(stdout: string): Omit<RemotePhoneCheck, "op" | "at"> | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 50; i--) {
    const line = lines[i]!;
    if (!line.startsWith("{")) continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (!v || typeof v !== "object" || Array.isArray(v) || typeof (v as Record<string, unknown>)["ready"] !== "boolean") continue;
    const o = v as Record<string, unknown>;
    const p = o["phone"];
    let phone: RemotePhoneCheck["phone"] = null;
    if (p && typeof p === "object" && !Array.isArray(p)) {
      const q = p as Record<string, unknown>;
      const udid = typeof q["udid"] === "string" ? q["udid"].replace(/[^A-Za-z0-9-]/g, "").slice(0, 64) : "";
      phone = { udid, name: cleanLine(q["name"], 64), model: cleanLine(q["model"], 32).replace(/[^A-Za-z0-9,._ -]/g, ""), ios: cleanLine(q["ios"], 16).replace(/[^0-9A-Za-z._-]/g, "") };
    }
    const missing: RemotePhoneCheck["missing"] = [];
    for (const m of Array.isArray(o["missing"]) ? (o["missing"] as unknown[]).slice(0, 16) : []) {
      if (!m || typeof m !== "object") continue;
      const code = (m as Record<string, unknown>)["code"];
      if (typeof code !== "string" || !/^[a-z0-9_]{1,32}$/.test(code)) continue;
      missing.push({ code, text: cleanLine((m as Record<string, unknown>)["text"], 300) });
    }
    const binding = typeof o["binding"] === "string" && PHONE_BINDINGS.has(o["binding"]) ? (o["binding"] as RemotePhoneCheck["binding"]) : "unknown";
    const message = cleanLine(o["message"], 500) || null;
    return { ready: o["ready"] === true, phone, binding, missing, message };
  }
  return null;
}
