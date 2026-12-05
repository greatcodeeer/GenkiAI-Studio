/**
 * 主人 iPhone 插件的推送记录（Ethan 2026-11-24）：微信、短信这类通知一到，服务端就把它的 App、标题、正文记下来，
 * 席位用 `genkiai-remote phone notes` 高频读取（可长轮询），不用每次自己去操作手机看消息。手机开着勿扰模式也照样记。
 *
 * 一间插件房间（一台主机）一份：
 * - **到达**：主机上一个常驻进程（`iphone.py notes-daemon`，`notes-poll` 起它、`down` 停它）读手机经 USB 的系统日志：SpringBoard 每存一条通知
 *   就打一行（只有 bundle id 与通知 id，没有正文，勿扰模式不影响），它记进主机上的 `arrivals.jsonl`，带递增的 `n`（只增不减：新建的文件从毫秒时间戳起编号，主机上的 `arrivals.top` 记着写过的最大序号）。日志每次（重新）流起来，
 *   它先记一行缺口（`gap`：之前存的通知没有到达）；Studio 把缺口当成 App 不明的到达（这一批说不清，待划掉的全部不划）。
 *   Studio 用短作业 `iphone.py notes-poll --since <n> --wait 20` 取（`pollLoop`）。genkiai-assist 一次只跑一个作业：只在主机上没有席位作业要跑时起
 *   （`locks.hostFree`），别的作业一派发就先让它停（`yieldHost`，manager.run），所以它不挡席位。读过的 `n` 落盘（`arrivalNext`），重启不重放。
 * - **正文**：收到到达后等 `debounceMs` 攒一批，借手机锁（phone-lock.ts `borrow`：排在所有席位前面，在持锁席位两条作业之间插空），
 *   跑一次 `iphone.py notes`：锁屏上拉开通知中心，展开「勿扰模式期间」汇总卡与折叠的分组，读出全部通知，再把手机还原。
 * - **去重**：每次读到的是通知中心里此刻的全部通知。按 App + 标题 + 正文计数，与上一次的计数比，多出来的才是新的（同一句话来两次也算两条）。
 *   通知被清掉（人看过、App 自己撤回）⇒ 计数变少，不记。这一份计数（`baseline`，键是内容的 sha256，不存原文）与记录一起落盘，Studio 重启后接着比。
 *   读失败（作业失败、输出不对）⇒ 这一批留着，按 `readRetryMs` 退避再读，计数不动。
 *   刚有到达（这一批的、iphone.py 报的、上一任欠的）或计数里还有，却一条都没读到（拉开通知中心那一下没成：iphone.py 已经重开过一次）⇒ 不当成「读全了、是空的」（那样计数清零，下次把旧通知当新的再记一遍），
 *   这一批留着，`emptyRecheckMs` 后再读一次；第二次还是空的才认。
 * - **划掉**（Ethan 2026-11-24：记下的通知在手机上划掉）：记下的新通知的键进 `clear`（份数 + 划过几次），与记录同一次落盘：先记下、再划掉。
 *   之后的读在手机没有席位持锁、也没人排队时（`locks.unclaimed`），而且到了 `clearAt`（记下后 `clearDelayMs`、没划掉 `clearRetryMs`、Studio 开机后
 *   `clearDelayMs`：让推送 hook 起的轮先拿到手机），才带上作业文件 `clear.txt`（`键:份数,…`，`--clear-file=clear.txt`；键不上命令行）：iphone.py
 *   拉开通知中心后先划掉这些（左滑一半，点按钮框与这条通知对得上、框里的卡片还是这个键的「清除」；叠着的、成组折起的不划），再读剩下的。
 *   回来的 `cleared` 先从计数里减掉（同样内容的下一份才算新的），`clearMissed` 记一次没划掉；读全了却不在的（人划掉了、App 撤回）从 `clear` 删掉；
 *   没读全时不按看到的份数压；划了 `clearTriesMax` 次还在的不再划。第一次读种下的计数不记、也不划。读在划掉之后失败 ⇒ 失败的 notes.json
 *   （`{ok:false, cleared}`）带回已确认划掉的（只收请求过的键、份数不超过请求的），写盘失败时也一样，留在 `unsavedCleared`，下一次读先扣掉。读在连续失败、或 `unsavedCleared` 还没扣进计数 ⇒ 不带待划掉的。
 *   **认不准就不划**：一条已记下的卡片被划走、又来一条内容完全相同的（群里连发两个「[图片]」），计数比不出新的，这一条不记、不触发 hook
 *   （已知限制，Ethan 2026-11-24 接受），划掉的就会是新来的那条。所以按到达序号对账：
 *   每条到达由第一次看到它的那次读对账，这次读要有同一个 App 的新通知对上；对不上的 App，它待划掉的（App 不明的也算）不划、留在手机上。
 *   一次读对账的到达 = Studio 取到的这一批（序号 > `reconciledN`）+ iphone.py 报的、它读第一页之前主机上已记下的更新的到达（`seenArrivals`，序号 > `--after`）。
 *   读完 `reconciledN` 推到这一批与 `seenN` 的较大者；之后取到的、序号不大于它的到达不再对账。开机时 `reconciledN` = -1：上一任欠的那一批（`pendingAt`）
 *   当成对不上（全部不划），读过一次之后才划；开机后一直没有新通知、待划掉的排着 ⇒ tick 先起一次普通读（每 `clearRetryMs` 至多一次）。
 *   一批里没对账的到达至多 `batchArrivalsMax` 条，超了也当成说不清。先对账再划：这一批或下一批里还有没对账的到达、取到达不在正常跑 ⇒ 不带待划掉的。
 *   带时 `--after=reconciledN`：iphone.py 每次左滑前、点「清除」前看一眼主机上的到达记录，不停在 `--after`（有更新的、缺口行、序号倒回去）就停手
 *   （`arrivedDuring`；停了手的不算没划掉，`clearRetryMs` 后再试）。换了主机、或主机上的序号倒回去
 *   （到达记录重建）⇒ 序号不再可比：`reconciledN` 归 -1、`arrivalEpoch` 加一，待划掉的全部不划（`resetArrivals`）；读的途中赶上它的那次读不推进对账。
 *   取到达写盘失败 ⇒ 游标不动，这一批下一圈重取。主机上收到达的进程没在跑、或读不到手机的日志 ⇒ iphone.py 也停手（`unwatched`）。
 *   记录写盘失败 ⇒ 这次读对状态的改动整份退回（记录、计数、clear），这一批放回待读，退避后重读、照常起 hook。
 *   读的途中弹出系统弹窗（`interrupted`）⇒ 这次的通知不收，`emptyRecheckMs` 后再读；弹窗之前确认划掉的照样从计数与 clear 扣掉（`applyCleared`）。
 *   这间房第一次读（还没有计数）只记下计数、不出记录：那时通知中心里原有的通知不是「新到的」。
 * - **记录**：`seq` 递增，`at` = 读到的时刻，`arrivedAt` = 这一批里第一条到达的时刻，`when` = 通知中心上显示的时间（「5分钟前」），
 *   `bundle` = 能对上时的 App bundle id（这一批只有一个 App 到达、读出的新通知也只属于一个 App 时学到对应关系，之后一直用）。
 *   落盘 `<dataDir>/iphone-notes/<房间>.json`（0600），至多 `keepRecords` 条、`keepMs`（7 天）：读的时候过滤，`sweepEveryMs` 扫一遍盘删掉过期的
 *   （没有新通知的房间也删）。正文是主人的私人消息：日志只记条数，不记内容；iphone.py 把结果写进作业目录的 `notes.json`（Studio 当产物取回），输出只打印条数（主机终端的末行预览看不到原文）。
 * - **兜底**：取到达的短作业接连失败而上一次读通知中心是成功的 ⇒ 每 `fallbackEveryMs` 读一次。
 * - 主机上的作业命令只有这几种形状（`phoneJobArgsOk`，manager 派发前再验一次）：`notes-poll --since N --wait N`、`notes`、`notes --after=N`、
 *   `notes --clear-file=clear.txt --after=N`；另带的作业文件只认 `clear.txt`（`phoneJobFileOk`）。
 *   带待划掉的作业起不来 ⇒ 当场退回普通读（待划掉的不挡后面的记录与 hook），`clearRetryMs` 后再试。
 * Studio 自己的这两种作业（`system: "poll" | "read"`）不进主机的任务列表；取到达的作业读完就从内存删掉，不挤掉席位的作业。
 * 读取只给这位主人从没共享过的 Assistant（与操作手机同一道准入，http.ts `admitIphoneSeat`）。
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../log.js";
import type { PhoneLocks } from "./phone-lock.js";

const log = createLogger("phone-notes");

export const PHONE_NOTES = Object.freeze({
  tickMs: 15_000,
  /** 取到达的作业一次至多等这么多秒（iphone.py 那边封顶 300）。等得长不挡人：别的作业一派发它就停（`yieldHost`）；
   *  等得长是为了少起作业（genkiai-assist 记着每一个跑过的作业，不清）。 */
  pollWaitS: 300,
  /** 主机上有席位作业时，隔这么久再看一次能不能取。 */
  busyRecheckMs: 1_000,
  /** 取到达失败后的重试间隔（第 1、2、3 次及以后）。 */
  watchRetryMs: [30_000, 2 * 60_000, 10 * 60_000] as readonly number[],
  /** 收到到达后攒这么久再读（一串消息一起读）。 */
  debounceMs: 2_500,
  /** 读通知中心的作业时限（iphone.py 读 55 s 就停、还原至多再 20 s，留出余量）。 */
  captureTimeoutMs: 120_000,
  /** 借手机锁最多等这么久；借不到这次不读，`retryMs` 后再试。 */
  borrowWaitMs: 10 * 60_000,
  retryMs: 60_000,
  /** 读失败后的重试间隔（第 1、2、3 次及以后），这一批一直留着。 */
  readRetryMs: [60_000, 2 * 60_000, 10 * 60_000] as readonly number[],
  /** 两次取到达之间至少隔这么久（主机马上回也一样：不让一台主机把 Studio 拖进空转）。 */
  pollGapMs: 1_000,
  /** 学到的 App 名 → bundle 至多记这么多个。 */
  appsMax: 64,
  /** 隔这么久扫一遍盘，删掉过期的记录。 */
  sweepEveryMs: 60 * 60_000,
  /** 到达作业不在跑时，多久读一次通知中心。 */
  fallbackEveryMs: 10 * 60_000,
  /** 席位要求立刻读（`refresh`）：每间房至多这么久一次。 */
  refreshGapMs: 60_000,
  keepRecords: 1_000,
  keepMs: 7 * 24 * 60 * 60_000,
  pollMaxMs: 25_000,
  /** 一次读出的通知至多这么多条（iphone.py 那边也封顶）。 */
  cellsMax: 200,
  textMax: 4_000,
  /** 记下之后至少等这么久再去划掉（推送 hook 起的轮几秒内来拿手机，先给它）。 */
  clearDelayMs: 30_000,
  /** 有没划掉的：隔这么久再试。 */
  clearRetryMs: 2 * 60_000,
  /** 一条通知至多划这么多次。 */
  clearTriesMax: 3,
  /** 一次 `--clear` 至多这么多个键（iphone.py 也封顶）；待划掉的也至多留这么多个。 */
  clearKeysMax: 40,
  /** 刚有到达、却一条都没读到（或读的途中弹出系统弹窗）：隔这么久再读一次。 */
  emptyRecheckMs: 15_000,
  /** 一批到达至多因为弹窗打断重读这么多次，之后照常收下。 */
  interruptsMax: 2,
  /** 一批里至多留这么多条没对账的到达（与 App）：再多就当成说不清（全部不划），不再记明细（一台不老实的主机能一直报）。 */
  batchArrivalsMax: 200,
});

export interface PhoneNote {
  seq: number;
  at: number;
  arrivedAt: number | null;
  app: string;
  bundle: string | null;
  title: string;
  body: string;
  /** 通知中心上显示的时间（「现在」「5分钟前」「昨天 10:46」），手机的语言。 */
  when: string;
}

export interface PhoneNotesView {
  /** 取到达：`running` 正常；`starting` 还没取成过；`retrying` 失败了、`retryAt` 再试；`degraded` 取得到、但主机上读不到手机的系统日志
   *  （daemon 在重试，这期间按 `fallbackEveryMs` 兜底读）；`off` 主机不在线。 */
  watch: "running" | "starting" | "retrying" | "degraded" | "off";
  retryAt: number | null;
  error: string | null;
  lastArrivalAt: number | null;
  lastReadAt: number | null;
  lastReadMs: number | null;
  lastReadError: string | null;
  /** 收到了到达、还没读出来的批次（等手机锁或在读）。 */
  pending: boolean;
  seeded: boolean;
}

export interface PhoneNotesDeps {
  dataDir: string;
  locks: PhoneLocks;
  /** 此刻在线、已接入的插件房间主机（每间房至多一台）。 */
  rooms: () => Array<{ room: string; hostId: string }>;
  /** 插件房间还活着（主人还在、还是成员）。不活 ⇒ 这间房的记录删掉。 */
  roomAlive: (room: string) => boolean;
  /** 在主机上跑 `python3 iphone.py <args>`（带上 Studio 这份 iphone.py，`files` 是另带的作业文件）；起不来 ⇒ null。`system` 见 manager `RemoteRunSpec.system`。 */
  startJob: (room: string, hostId: string, args: string, title: string, timeoutMs: number, system: "poll" | "read", files?: Array<{ name: string; text: string }>) => string | null;
  /** 等作业结束（至多 `ms`），回 stdout / stderr 的末尾；作业不在了 ⇒ null。 */
  /** `exit` / `error` / `ms`：作业记录里的退出码、收尾原因、起止之间的毫秒（失败行用；没有就缺）。 */
  finished: (room: string, jobId: string, ms: number) => Promise<PhoneJobResult | null>;
  stopJob: (room: string, jobId: string) => void;
  /** 读完的 Studio 作业从内存删掉（只删 `system` 的、已结束的）。 */
  dropJob: (room: string, jobId: string) => void;
  /** 刚记下一批新通知（落盘之后）：推送 hook（phone-hooks.ts）据此触发 Assistant。缺席 ⇒ 不通知。 */
  onRecorded?: (room: string, notes: PhoneNote[]) => void;
  now?: () => number;
  /** 0 ⇒ 不起定时器（冒烟直接调 `tick`）。 */
  tickMs?: number;
}

interface Store {
  v: 1;
  seq: number;
  seeded: boolean;
  /** 主机上 `arrivals.jsonl` 读到的 `n`（下次 `--since`）；还没取过 ⇒ -1（从此刻起）。 */
  arrivalNext: number;
  /** 取到了到达、还没读进记录的那一批从何时起（与 `arrivalNext` 同一次落盘）：Studio 重启后据此先读一次。没有 ⇒ null。 */
  pendingAt?: number | null;
  /** 这份记录的代号（新建一份就换一个）：序号从 1 重来时，推送 hook 据此把自己的游标归零。 */
  gen?: string;
  baseline: Record<string, number>;
  /** 记下了、还在通知中心里等着划掉的（键 = `keyOf`，n = 份数，tries = 划过几次没划掉）。 */
  clear?: Record<string, ClearEntry>;
  apps: Record<string, string>;
  notes: PhoneNote[];
}

/** 待划掉的一条：份数、划过几次没划掉、记下时的 App bundle（不明 ⇒ null）。 */
interface ClearEntry {
  n: number;
  tries: number;
  bundle: string | null;
}

interface Batch {
  bundles: Set<string>;
  firstAt: number;
  /** 还没对账的到达（序号 > `reconciledN`）：这次读要有同一个 App 的新通知对上。 */
  unexplained: Array<{ n: number; bundle: string }>;
  /** 有说不清的到达（上一任 Studio 欠的那一批，或序号不对）：对不了账，待划掉的全部不划。 */
  unknown?: boolean;
  /** 这一批读到过一次 0 条、正在等再读。 */
  recheck?: boolean;
  /** 这一批的读被弹窗打断过几次。 */
  interrupts?: number;
}

interface RoomState {
  room: string;
  hostId: string;
  pollJob: string | null;
  looping: boolean;
  watchState: "running" | "starting" | "retrying" | "degraded" | "off";
  failures: number;
  retryAt: number;
  error: string | null;
  pending: Batch | null;
  timer: ReturnType<typeof setTimeout> | null;
  capturing: boolean;
  again: boolean;
  lastArrivalAt: number | null;
  lastReadAt: number | null;
  lastReadMs: number | null;
  lastReadError: string | null;
  lastReadOk: boolean;
  readFailures: number;
  /** 这份状态建起的时刻（Studio 开机后第一次见到这间房）：兜底读的起算点。 */
  bornAt: number;
  /** 上一次起取到达作业的时刻（两次之间至少 pollGapMs）。 */
  lastPollAt: number;
  lastRefreshAt: number;
  /** 这一刻之后才去划掉（记下后 `clearDelayMs`，没划掉 `clearRetryMs`，开机后 `clearDelayMs`）。 */
  clearAt: number;
  /** 到达对账到了哪个序号（含）；开机 -1（还没读过，不划）。 */
  reconciledN: number;
  /** 到达流的代号：序号重来（换主机、到达记录重建）一次加一。一次读跨过它就不推进 `reconciledN`。 */
  arrivalEpoch: number;
  /** 手机上已确认划掉、还没落进计数的份数（读在划掉之后失败了，或写盘失败）：下一次读先扣掉。 */
  unsavedCleared: Record<string, number>;
  store: Store | null;
  waiters: Set<() => void>;
}

const FINISHED = new Set(["done", "failed", "killed", "timeout", "lost"]);
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

/** `notes-poll` 的一行 JSON：`{ok, arrivals:[{n,bundle,id,at,gap?}], next}`。`gap` = 主机上收到达的进程刚接上手机日志（之前的通知没有到达）。 */
function pollOf(stdout: string): { arrivals: Array<{ bundle: string; at: number | null; n: number | null; gap: boolean }>; next: number; stream: string | null; streamError: string | null } | null {
  const lines = stdout.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(lines[i]!) as Record<string, unknown>;
    } catch {
      continue;
    }
    // 游标只认非负的安全整数（一台不老实的主机回负数会让 Studio 一直走定游标那条不等的路）
    if (j?.["ok"] !== true || !Array.isArray(j["arrivals"]) || !Number.isSafeInteger(j["next"]) || (j["next"] as number) < 0) continue;
    const arrivals = (j["arrivals"] as unknown[]).map((a) => {
      const b = (a as Record<string, unknown>)?.["bundle"];
      const at = (a as Record<string, unknown>)?.["at"];
      const n = (a as Record<string, unknown>)?.["n"];
      return { bundle: typeof b === "string" && /^[A-Za-z0-9._-]{1,155}$/.test(b) ? b : "", at: typeof at === "number" ? at : null, n: Number.isSafeInteger(n) ? (n as number) : null, gap: (a as Record<string, unknown>)?.["gap"] === true };
    });
    return { arrivals, next: j["next"] as number, stream: typeof j["stream"] === "string" ? (j["stream"] as string) : null, streamError: typeof j["streamError"] === "string" ? (j["streamError"] as string).slice(0, 200) : null };
  }
  return null;
}
const FILE_RE = /^iphone_([A-Za-z0-9_-]{1,80})\.json$/;

type ReadResult = { cells: Array<{ app: string; when: string; title: string; body: string }>; complete: boolean; restored: boolean; cleared: Record<string, number>; missed: Record<string, number>; interrupted: boolean; arrivedDuring: boolean; unwatched: boolean; seenN: number | null; seenArrivals: Array<{ n: number; bundle: string }> };
const KEY_RE = /^[A-Za-z0-9_-]{32}$/;
const BUNDLE_RE = /^[A-Za-z0-9._-]{1,155}$/;
/** 主机上的作业命令（`python3 iphone.py <args>`）只认这三种形状。待划掉的键不上命令行（主机上别的用户 `ps` 看得到，内容的哈希能猜），走作业文件 `clear.txt`。 */
const JOB_ARGS_RE = /^(?:notes-poll --since -?\d{1,15} --wait \d{1,3}|notes(?:(?: --clear-file=clear\.txt)? --after=\d{1,15})?)$/;
export const phoneJobArgsOk = (args: string): boolean => JOB_ARGS_RE.test(args);
/** 作业文件 `clear.txt` 的内容：`键:份数,…`（键是 `keyOf` 的哈希）。 */
const CLEAR_FILE_RE = /^[A-Za-z0-9_-]{32}:\d{1,3}(?:,[A-Za-z0-9_-]{32}:\d{1,3}){0,39}$/;
export const phoneJobFileOk = (name: string, text: string): boolean => name === "clear.txt" && CLEAR_FILE_RE.test(text);
/** `{键: 份数}`：键对、份数是 1..cellsMax 的整数的才收。 */
const keyCounts = (v: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, n] of Object.entries(v as Record<string, unknown>).slice(0, PHONE_NOTES.cellsMax)) if (KEY_RE.test(k) && Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= PHONE_NOTES.cellsMax) out[k] = n as number;
  return out;
};

/** `App, [分组,] 时间, 标题, 正文` 的解析在 iphone.py；这里只收形状对的、截长。结果是产物 notes.json 的整份 JSON（manager 拿它当 out）。 */
function cellsOf(text: string): ReadResult | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const cells = (j as { cells?: unknown })?.cells;
  if ((j as { ok?: unknown })?.ok !== true || !Array.isArray(cells)) return null;
  const str = (v: unknown): string => (typeof v === "string" ? v.slice(0, PHONE_NOTES.textMax) : "");
  return {
    cells: cells.slice(0, PHONE_NOTES.cellsMax).map((c) => ({ app: str((c as Record<string, unknown>)?.["app"]), when: str((c as Record<string, unknown>)?.["when"]), title: str((c as Record<string, unknown>)?.["title"]), body: str((c as Record<string, unknown>)?.["body"]) })),
    complete: (j as { complete?: unknown }).complete === true,
    restored: (j as { restored?: unknown }).restored !== false,
    cleared: keyCounts((j as { cleared?: unknown }).cleared),
    missed: keyCounts((j as { clearMissed?: unknown }).clearMissed),
    interrupted: (j as { interrupted?: unknown }).interrupted === true,
    arrivedDuring: (j as { arrivedDuring?: unknown }).arrivedDuring === true,
    unwatched: (j as { unwatched?: unknown }).unwatched === true,
    seenN: Number.isSafeInteger((j as { seenN?: unknown }).seenN) && (j as { seenN: number }).seenN >= -1 ? (j as { seenN: number }).seenN : null,
    seenArrivals: (Array.isArray((j as { seenArrivals?: unknown }).seenArrivals) ? ((j as { seenArrivals: unknown[] }).seenArrivals) : [])
      .slice(0, PHONE_NOTES.cellsMax)
      .map((a) => ({ n: (a as { n?: unknown })?.n, bundle: (a as { bundle?: unknown })?.bundle }))
      .filter((a): a is { n: number; bundle: string } => Number.isSafeInteger(a.n) && typeof a.bundle === "string" && BUNDLE_RE.test(a.bundle)),
  };
}

/** 读失败的作业留下的 `notes.json`（`{ok:false, cleared}`）：失败之前已确认划掉的份数。 */
function failedCleared(text: string): Record<string, number> {
  try {
    const j = JSON.parse(text) as { ok?: unknown; cleared?: unknown };
    return j?.ok === false ? keyCounts(j.cleared) : {};
  } catch {
    return {};
  }
}
const addCounts = (a: Record<string, number>, b: Record<string, number>): Record<string, number> => {
  const out = { ...a };
  for (const [k, n] of Object.entries(b)) out[k] = (out[k] ?? 0) + n;
  return out;
};

/** 计数的键：内容的 sha256（盘上的 `baseline` 不存原文，记录过期后原文就不在了）。 */
const keyOf = (c: { app: string; title: string; body: string }): string => createHash("sha256").update(`${c.app}\n${c.title}\n${c.body}`, "utf8").digest("base64url").slice(0, 32);
/** 旧格式的键（原文）⇒ 换成哈希。 */
const rekey = (baseline: Record<string, number>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(baseline)) {
    const parts = k.split("\n");
    const key = parts.length === 3 ? keyOf({ app: parts[0]!, title: parts[1]!, body: parts[2]! }) : k;
    out[key] = (out[key] ?? 0) + (Number(n) || 0);
  }
  return out;
};
/** 盘上的 `clear` ⇒ 形状对的（键对、份数与次数是非负整数）。 */
const clearOf = (v: unknown): Record<string, ClearEntry> => {
  const out: Record<string, ClearEntry> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, e] of Object.entries(v as Record<string, unknown>).slice(-PHONE_NOTES.clearKeysMax)) {
    const n = (e as { n?: unknown })?.n;
    const tries = (e as { tries?: unknown })?.tries;
    const bundle = (e as { bundle?: unknown })?.bundle;
    if (KEY_RE.test(k) && Number.isSafeInteger(n) && (n as number) >= 1) out[k] = { n: Math.min(n as number, PHONE_NOTES.cellsMax), tries: Number.isSafeInteger(tries) && (tries as number) >= 0 ? (tries as number) : 0, bundle: typeof bundle === "string" && BUNDLE_RE.test(bundle) ? bundle : null };
  }
  return out;
};
const lastLine = (text: string): string | null => text.trim().split(/\r?\n/).filter((l) => l.trim()).pop()?.slice(0, 300) ?? null;

/** 主机上一个 Studio 作业（取到达 / 读通知中心）收尾时交回来的东西。 */
export interface PhoneJobResult {
  state: string;
  out: string;
  err: string;
  exit?: number | null;
  error?: string | null;
  ms?: number | null;
}
/** 作业的结果为什么用不上：固定的原因词（`cause`）。 */
export type PhoneJobCause = "job_gone" | "not_finished" | "timeout" | "killed" | "host_lost" | "exit_nonzero" | "failed_to_run" | "reported_failure" | "output_empty" | "output_not_json" | "output_no_result";
const CAUSE_TEXT: Record<PhoneJobCause, (exit: number | null, jobError: string | null) => string> = {
  job_gone: () => "Studio no longer has the job",
  not_finished: () => "the job did not finish in time",
  timeout: () => "the job ran past its time limit",
  killed: (_e, why) => `the job was stopped${why ? ` (${why})` : ""}`,
  host_lost: () => "the host lost the job (it went offline or restarted)",
  exit_nonzero: (exit) => `the job exited with code ${exit} and wrote no error`,
  failed_to_run: (_e, why) => `the job could not run${why ? `: ${why}` : ""}`,
  reported_failure: () => "iphone.py reported a failure without a reason",
  output_empty: () => "the job printed nothing",
  output_not_json: () => "the job's output was not JSON",
  output_no_result: () => "the job's output had no usable result",
};
/** 输出里 iphone.py 的结果：整份 JSON（notes.json）或从末行往前第一行能解析的 JSON。`ok:false` ⇒ 它自己写的 `error`。 */
function outputVerdict(out: string): { cause: "reported_failure" | "output_empty" | "output_not_json" | "output_no_result"; detail: string | null } {
  const text = out.trim();
  if (!text) return { cause: "output_empty", detail: null };
  for (const line of [text, ...text.split(/\r?\n/).reverse()]) {
    let j: unknown;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (!j || typeof j !== "object" || Array.isArray(j)) continue;
    const o = j as Record<string, unknown>;
    if (o["ok"] === false) return { cause: "reported_failure", detail: typeof o["error"] === "string" ? (o["error"] as string).slice(0, 200) : null };
    return { cause: "output_no_result", detail: null };
  }
  return { cause: "output_not_json", detail: null };
}
/**
 * 一个作业没交出可用结果时，失败行要的格（Bug qmx8ejldc：从前 stderr 空着时 `err` 只把 state 再说一遍）。`cause` 是固定的词；
 * `detail` 只取 iphone.py 自己写的错误（结果 JSON 的 `error`，或 stderr 末行），≤ 200 字 —— 通知的标题与正文不进日志；
 * `why` 是给人看的一句（界面的错误与日志的 `err`）：stderr 末行，没有就 `detail`，再没有就按 `cause` 说。
 */
export function phoneJobFailure(res: PhoneJobResult | null): { cause: PhoneJobCause; detail: string | null; exit: number | null; jobError: string | null; jobMs: number | null; why: string } {
  const exit = typeof res?.exit === "number" ? res.exit : null;
  const jobError = typeof res?.error === "string" && res.error ? res.error.slice(0, 200) : null;
  const jobMs = typeof res?.ms === "number" ? res.ms : null;
  const stderrLast = res ? lastLine(res.err) : null;
  let cause: PhoneJobCause;
  let detail: string | null = null;
  if (!res) cause = "job_gone";
  // 等到点时作业还排着 / 还在跑（主机半路掉线、还没到判丢的时限，或 Studio 在关）：输出还没到，不按输出判
  else if (!FINISHED.has(res.state)) cause = "not_finished";
  else if (res.state === "timeout") cause = "timeout";
  else if (res.state === "killed") cause = "killed";
  else if (res.state === "lost") cause = "host_lost";
  else {
    const v = outputVerdict(res.out);
    if (v.cause === "reported_failure") {
      cause = v.cause;
      detail = v.detail;
    } else if (res.state === "failed") cause = exit !== null && exit !== 0 ? "exit_nonzero" : "failed_to_run";
    else cause = v.cause;
  }
  detail ??= stderrLast?.slice(0, 200) ?? null;
  return { cause, detail, exit, jobError, jobMs, why: stderrLast ?? detail ?? CAUSE_TEXT[cause](exit, jobError) };
}

export class PhoneNotes {
  private readonly states = new Map<string, RoomState>();
  private readonly now: () => number;
  private readonly dir: string;
  private readonly timer: ReturnType<typeof setInterval> | null;
  private closed = false;
  private lastSweepAt = 0;

  constructor(private readonly deps: PhoneNotesDeps) {
    this.now = deps.now ?? Date.now;
    this.dir = join(deps.dataDir, "iphone-notes");
    const every = deps.tickMs ?? PHONE_NOTES.tickMs;
    this.timer = every > 0 ? setInterval(() => this.tick(), every) : null;
    this.timer?.unref?.();
    this.dropDeadRooms();
    this.sweepDisk();
  }

  private fileOf(room: string): string {
    return join(this.dir, `${room.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  }

  /** 主人不在了的房间：记录删掉（私人消息不留）。 */
  private dropDeadRooms(): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      const room = `iphone:${m[1]}`;
      if (this.deps.roomAlive(room)) continue;
      rmSync(join(this.dir, name), { force: true });
      log.info("iphone notifications dropped: room is gone", { room });
    }
  }

  private load(st: RoomState): Store {
    if (st.store) return st.store;
    let store: Store = { v: 1, seq: 0, seeded: false, arrivalNext: -1, baseline: {}, apps: {}, notes: [], gen: randomBytes(6).toString("hex") };
    const path = this.fileOf(st.room);
    if (existsSync(path)) {
      try {
        const j = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
        if (j && j.v === 1 && Array.isArray(j.notes)) {
          store = { v: 1, seq: Number(j.seq) || 0, seeded: j.seeded === true, arrivalNext: Number.isInteger(j.arrivalNext) ? (j.arrivalNext as number) : -1, gen: typeof j.gen === "string" && j.gen ? j.gen : "legacy", pendingAt: typeof j.pendingAt === "number" && j.pendingAt > 0 ? j.pendingAt : null, baseline: j.baseline && typeof j.baseline === "object" ? j.baseline : {}, clear: j.clear, apps: j.apps && typeof j.apps === "object" ? j.apps : {}, notes: j.notes };
        }
      } catch (err) {
        log.warn("iphone notifications file unreadable; starting a new one", { room: st.room, err: err instanceof Error ? err.message : String(err) });
      }
    }
    if (Object.keys(store.baseline).some((k) => k.includes("\n"))) store.baseline = rekey(store.baseline);
    store.clear = clearOf(store.clear);
    st.store = store;
    return store;
  }

  /** 删掉过期的记录；删了 ⇒ true。 */
  private prune(store: Store): boolean {
    const floor = this.now() - PHONE_NOTES.keepMs;
    const before = store.notes.length;
    store.notes = store.notes.filter((n) => n.at >= floor).slice(-PHONE_NOTES.keepRecords);
    return store.notes.length !== before;
  }

  /** 扫一遍盘：过期的记录删掉（没有新通知、没加载的房间也删）。 */
  private sweepDisk(): void {
    this.lastSweepAt = this.now();
    let names: string[] = [];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      const room = `iphone:${m[1]}`;
      const st = this.states.get(room);
      if (st) {
        const store = this.load(st);
        if (this.prune(store)) this.save(st, store);
        continue;
      }
      const store = this.storeOnDisk(room);
      if (!store) continue;
      store.baseline = rekey(store.baseline);
      if (this.prune(store)) this.saveRoom(room, store);
    }
  }

  private save(st: RoomState, store: Store): void {
    this.saveRoom(st.room, store);
  }

  private saveRoom(room: string, store: Store): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = this.fileOf(room);
    const tmp = `${path}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(store));
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  }

  private state(room: string, hostId: string): RoomState {
    let st = this.states.get(room);
    if (!st) {
      st = {
        room,
        hostId,
        pollJob: null,
        looping: false,
        watchState: "off",
        failures: 0,
        retryAt: 0,
        error: null,
        pending: null,
        timer: null,
        capturing: false,
        again: false,
        lastArrivalAt: null,
        lastReadAt: null,
        lastReadMs: null,
        lastReadError: null,
        lastReadOk: false,
        readFailures: 0,
        bornAt: this.now(),
        lastPollAt: 0,
        lastRefreshAt: 0,
        clearAt: this.now() + PHONE_NOTES.clearDelayMs,
        reconciledN: -1,
        arrivalEpoch: 0,
        unsavedCleared: {},
        store: null,
        waiters: new Set(),
      };
      this.states.set(room, st);
    }
    if (st.hostId !== hostId) {
      // 换了主机（删了重连）：旧主机上的 `n` 不再算，从此刻起取
      st.hostId = hostId;
      st.watchState = "off";
      st.failures = 0;
      st.retryAt = 0;
      const store = this.load(st);
      store.arrivalNext = -1;
      this.resetArrivals(st, "host changed");
      try {
        this.save(st, store);
      } catch (err) {
        log.warn("iphone notifications: could not save after a host change", { room, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return st;
  }

  /** 到达的序号不再可比（换了主机、主机上的到达记录重建）：对账归零，待划掉的全部不划（卡片留在手机上），先读一次再说。 */
  private resetArrivals(st: RoomState, why: string): void {
    st.reconciledN = -1;
    st.arrivalEpoch += 1;
    if (st.pending) st.pending.unknown = true;
    const store = this.load(st);
    const dropped = Object.keys(store.clear ?? {}).length;
    store.clear = {};
    log.info("iphone notifications: arrival numbers restarted; recorded notifications stay on the phone", { room: st.room, why, dropped });
  }

  private wake(st: RoomState): void {
    for (const w of [...st.waiters]) w();
  }

  /** 定时：在线的插件房间保证有一个取到达的循环；取到达接连失败而上次读成功过 ⇒ 兜底读。 */
  tick(): void {
    if (this.closed) return;
    const at = this.now();
    const online = new Map(this.deps.rooms().map((r) => [r.room, r.hostId]));
    for (const [room, st] of this.states) {
      if (online.has(room)) continue;
      if (!this.deps.roomAlive(room)) {
        this.states.delete(room);
        if (st.timer) clearTimeout(st.timer);
        rmSync(this.fileOf(room), { force: true });
        this.wake(st);
        log.info("iphone notifications dropped: room is gone", { room });
        continue;
      }
      if (st.watchState !== "off") log.info("iphone notification polling off: host offline", { room, was: st.watchState, failures: st.failures, pending: !!st.pending || st.capturing });
      st.watchState = "off";
    }
    if (at - this.lastSweepAt >= PHONE_NOTES.sweepEveryMs) this.sweepDisk();
    for (const [room, hostId] of online) {
      const st = this.state(room, hostId);
      if (!st.looping && at >= st.retryAt) void this.pollLoop(st);
      // 上一任 Studio 取到了到达、没来得及读（盘上 pendingAt）：先读一次
      const owed = this.load(st).pendingAt;
      if (owed && !st.pending && !st.capturing && !st.timer) {
        st.pending = { bundles: new Set(), firstAt: owed, unexplained: [], unknown: true }; // 上一任没读的那一批，到达说不清
        this.schedule(st, 0);
      }
      // 兜底读：到达取不到（degraded / retrying）、这间房种过计数、读没有在连续失败 ⇒ 每 fallbackEveryMs 读一次（重启后从开机算起）
      if ((st.watchState === "degraded" || st.watchState === "retrying") && this.load(st).seeded && !st.readFailures && at - (st.lastReadAt ?? st.bornAt) >= PHONE_NOTES.fallbackEveryMs) this.schedule(st, 0);
      // 记下了、还没划掉的：到了时候、手机没人用（没有席位持锁或在排）、读没有在连续失败 ⇒ 读一次，顺手划掉
      const store = this.load(st);
      const ready = Object.keys(store.clear ?? {}).length > 0 && at >= st.clearAt && st.watchState === "running" && !st.readFailures && !st.pending && !st.capturing && !st.timer && this.deps.locks.unclaimed(room);
      if (ready && st.reconciledN >= 0) this.schedule(st, 0);
      // 开机后还没对过账（reconciledN -1）、手机一直没有新通知：先读一次普通的，对上账之后再划（每 clearRetryMs 至多一次）
      else if (ready && store.seeded && store.arrivalNext >= 0 && at - (st.lastReadAt ?? 0) >= PHONE_NOTES.clearRetryMs) this.schedule(st, 0);
    }
  }

  private online(st: RoomState): boolean {
    return this.deps.rooms().some((r) => r.room === st.room && r.hostId === st.hostId);
  }

  /** 取到达：主机上没有席位作业要跑时起一条至多等 `pollWaitS` 的短作业；别的作业派发时它先让开（`yieldHost`）。失败 ⇒ 退避，`tick` 再起。 */
  private async pollLoop(st: RoomState): Promise<void> {
    st.looping = true;
    if (st.watchState === "off" || st.watchState === "retrying") st.watchState = "starting";
    try {
      while (!this.closed && this.online(st)) {
        if (!this.deps.locks.hostFree(st.room)) {
          await sleep(PHONE_NOTES.busyRecheckMs);
          continue;
        }
        const store = this.load(st);
        if (!store.seeded && store.arrivalNext >= 0) {
          // 第一次：游标已定（下面 --since -1 那一圈），再读一次通知中心种下计数；之后从游标取，种计数之后到的都会读进记录。
          // 已知的窄窗：正在种计数的那 20 来秒里到的通知会被种进计数、不出记录（每间房只有第一次）
          if (!st.capturing && !st.timer) this.schedule(st, 0);
          await sleep(PHONE_NOTES.busyRecheckMs);
          if (!store.seeded && !st.capturing && !st.timer && st.readFailures) return; // 种的那次读失败：读的退避里会再来，这里先停
          continue;
        }
        const since = store.arrivalNext;
        const wait = store.seeded ? PHONE_NOTES.pollWaitS : 0; // 定游标的那一圈不等
        const pollStarted = this.now();
        // 两次取到达之间至少隔 pollGapMs，哪条路都一样（主机马上回、定游标那一圈、读失败的 continue）
        if (st.lastPollAt && pollStarted - st.lastPollAt < PHONE_NOTES.pollGapMs) await sleep(PHONE_NOTES.pollGapMs - (pollStarted - st.lastPollAt));
        st.lastPollAt = this.now();
        const jobId = this.deps.startJob(st.room, st.hostId, `notes-poll --since ${since} --wait ${wait}`, "iPhone notification check", (wait + 30) * 1000, "poll");
        if (!jobId) {
          this.watchFailed(st, "the notification check could not be started on the host", { cause: "not_started" });
          return;
        }
        st.pollJob = jobId;
        const res = await this.deps.finished(st.room, jobId, (wait + 45) * 1000);
        if (st.pollJob === jobId) st.pollJob = null;
        if (res && !FINISHED.has(res.state)) {
          // 排在主机上别的作业后面还没轮到：停掉，下一圈再来（不算失败）
          this.deps.stopJob(st.room, jobId);
          continue;
        }
        const got = res ? pollOf(res.out) : null;
        this.deps.dropJob(st.room, jobId);
        if (!got) {
          if (res?.state === "killed") continue; // 让开时被停在打印之前
          const f = phoneJobFailure(res);
          this.watchFailed(st, f.why, { jobId, state: res?.state ?? null, cause: f.cause, exit: f.exit, ...(f.jobError ? { jobError: f.jobError } : {}), ...(f.detail && f.detail !== f.why ? { detail: f.detail } : {}), ms: this.now() - pollStarted, jobMs: f.jobMs });
          return;
        }
        st.failures = 0;
        if (got.stream === "down") {
          // 主机上的 daemon 读不到手机的系统日志（拔了线 / go-ios 出错，它自己在重试）：到达会漏，兜底读接上
          if (st.watchState !== "degraded") log.warn("iphone notification arrivals unavailable: the phone's system log is not readable on the host", { room: st.room, reason: got.streamError });
          st.watchState = "degraded";
          st.error = `the phone's system log is not readable on the host (it keeps trying)${got.streamError ? `: ${got.streamError}` : ""}`;
        } else {
          st.watchState = "running";
          st.error = null;
        }
        const first = since < 0;
        // 主机上的序号倒回去了（到达记录重建）：旧的对账不再可比
        if (since >= 0 && got.next < since) this.resetArrivals(st, "arrival numbers went back");
        if (got.next !== store.arrivalNext || (got.arrivals.length && !store.pendingAt)) {
          // 游标与「欠一次读」同一次落盘：重启在攒批 / 等锁 / 读的途中也不丢这一批。写盘失败 ⇒ 游标不动（这一批下一圈重取）
          const prevNext = store.arrivalNext;
          const prevPending = store.pendingAt;
          store.arrivalNext = got.next;
          if (got.arrivals.length && !first) store.pendingAt ??= this.now();
          try {
            this.save(st, store);
          } catch (err) {
            store.arrivalNext = prevNext;
            store.pendingAt = prevPending;
            throw err;
          }
        }
        if (first) continue;
        for (const a of got.arrivals) this.onArrival(st, a.bundle, a.n, a.gap);
      }
    } catch (err) {
      this.watchFailed(st, err instanceof Error ? err.message : String(err), { cause: "exception" });
    } finally {
      st.looping = false;
      st.pollJob = null;
      if (!this.closed && !this.online(st)) st.watchState = "off";
    }
  }

  /** 别的作业要在这台主机上跑：取到达的那条短作业先停（genkiai-assist 一次只跑一个作业）。 */
  yieldHost(room: string): void {
    const st = this.states.get(room);
    const jobId = st?.pollJob;
    if (!st || !jobId) return;
    st.pollJob = null;
    this.deps.stopJob(room, jobId);
  }

  /** `extra` = 这一次的作业格（jobId、state、cause、exit、ms…），进失败行，不进「同一个原因」的比较。 */
  private watchFailed(st: RoomState, why: string, extra: Record<string, unknown> = {}): void {
    st.failures += 1;
    const steps = PHONE_NOTES.watchRetryMs;
    const wait = steps[Math.min(st.failures, steps.length) - 1]!;
    const text = why.slice(0, 300);
    const same = st.error === text;
    st.watchState = "retrying";
    st.retryAt = this.now() + wait;
    st.error = text;
    // 同一个原因反复失败（比如手机还没 set up）只在第一次记 WARN，之后记 INFO：每 10 分钟一行的 WARN 是噪声
    const fields = { room: st.room, failures: st.failures, retryInMs: wait, ...extra, err: text };
    if (same) log.info("iphone notification check failed again", fields);
    else log.warn("iphone notification check failed", fields);
  }

  /** `n` = 主机上这条到达的序号。`gap` = 主机上收到达的进程刚接上手机日志：之前到的通知没有到达，当成 App 不明的到达。 */
  private onArrival(st: RoomState, bundle: string, n: number | null, gap = false): void {
    const at = this.now();
    st.lastArrivalAt = at;
    st.pending ??= { bundles: new Set(), firstAt: at, unexplained: [] };
    if (bundle && st.pending.bundles.size < PHONE_NOTES.batchArrivalsMax) st.pending.bundles.add(bundle);
    // 序号不大于 reconciledN 的：有一次读已经看到它、对过账了。缺口、没有序号、一批攒得太多 ⇒ 说不清（待划掉的全部不划）
    if (gap || n === null) st.pending.unknown = true;
    else if (n > st.reconciledN) {
      if (st.pending.unexplained.length < PHONE_NOTES.batchArrivalsMax) st.pending.unexplained.push({ n, bundle });
      else st.pending.unknown = true;
    }
    this.schedule(st, PHONE_NOTES.debounceMs);
  }

  /** `ms` 后读一次通知中心（已经排了更早的就不动）。 */
  private schedule(st: RoomState, ms: number): void {
    if (this.closed) return;
    if (st.capturing) {
      st.again = true;
      return;
    }
    if (st.timer) return;
    st.timer = setTimeout(() => {
      st.timer = null;
      void this.capture(st);
    }, ms);
    st.timer.unref?.();
  }

  private async capture(st: RoomState): Promise<void> {
    if (st.capturing || this.closed) return;
    st.capturing = true;
    st.again = false;
    const batch = st.pending;
    st.pending = null;
    const capturedN = this.load(st).arrivalNext; // 这一批里的到达序号都不大于它
    const epoch = st.arrivalEpoch; // 读的途中序号重来（换主机等）⇒ 这次读不推进对账
    const started = this.now();
    let retry = false;
    let recheck = false;
    let requeue: Batch | null = null; // 重读时放回的这一批（没有批次时新建的，带 recheck）
    let clearsApplied = false; // 这次读确认划掉的已经由 applyCleared 扣过（读被弹窗打断）
    try {
      const got = await this.deps.locks.borrow(st.room, PHONE_NOTES.borrowWaitMs);
      if (!got) {
        st.lastReadError = "the iPhone stayed busy";
        retry = true;
        return;
      }
      try {
        // 划掉只在手机没人用、到了 clearAt 的时候做（借到锁之后再看一次）：不把席位两条作业之间的空插得更长，推送 hook 起的轮先拿手机
        // 先对账再划：这一批、或等锁期间来的下一批里还有没对账的到达 ⇒ 不划；取到达不在正常跑（到达会漏、对不了账）⇒ 不划
        const store0 = this.load(st);
        const after = Math.max(capturedN, st.reconciledN); // 序号比它大的到达由 iphone.py 报（seenArrivals），这次一起对账
        const later = st.pending as Batch | null; // 等锁期间取到的下一批
        const settled = st.arrivalEpoch === epoch && !batch?.unexplained.length && !batch?.unknown && !later?.unexplained.length && !later?.unknown && st.reconciledN >= 0 && capturedN <= st.reconciledN;
        // 读在连续失败 ⇒ 不划（带划掉的作业在主机上一直失败的话，记录与 hook 不跟着停），等一次普通读成功。
        // 还有已确认划掉、没扣进计数的（unsavedCleared）⇒ 也不划：clear 里还记着它们，等一次读收下、落盘之后再划
        const mayClear = this.deps.locks.unclaimed(st.room) && this.now() >= st.clearAt && settled && st.watchState === "running" && !st.readFailures && !Object.keys(st.unsavedCleared).length;
        let clearArg = mayClear ? this.clearArg(store0) : "";
        const plain = after >= 0 ? `notes --after=${after}` : "notes";
        let jobId = clearArg
          ? this.deps.startJob(st.room, st.hostId, `notes --clear-file=clear.txt --after=${after}`, "iPhone notifications read", PHONE_NOTES.captureTimeoutMs, "read", [{ name: "clear.txt", text: clearArg }])
          : this.deps.startJob(st.room, st.hostId, plain, "iPhone notifications read", PHONE_NOTES.captureTimeoutMs, "read");
        if (!jobId && clearArg) {
          // 带划掉的作业起不来：当场退回普通读，待划掉的不挡后面的记录与 hook
          log.warn("iphone notifications: the read with clears could not start; reading without them", { room: st.room, toClear: Object.keys(store0.clear ?? {}).length, retryInMs: PHONE_NOTES.clearRetryMs });
          st.clearAt = Math.max(st.clearAt, this.now() + PHONE_NOTES.clearRetryMs);
          clearArg = "";
          jobId = this.deps.startJob(st.room, st.hostId, plain, "iPhone notifications read", PHONE_NOTES.captureTimeoutMs, "read");
        }
        if (!jobId) {
          st.lastReadError = "the read could not be started on the host";
          retry = true;
          return;
        }
        const res = await this.deps.finished(st.room, jobId, PHONE_NOTES.captureTimeoutMs + 10_000);
        if (res && !FINISHED.has(res.state)) this.deps.stopJob(st.room, jobId);
        const read = res ? cellsOf(res.out) : null;
        if (res && FINISHED.has(res.state)) this.deps.dropJob(st.room, jobId);
        st.lastReadAt = this.now();
        st.lastReadMs = st.lastReadAt - started;
        if (!read) {
          // 划掉之后才失败（读离开了锁屏、WDA 出错）：已确认划掉的份数在失败的 notes.json 里，下一次读先扣掉。
          // 只收这次请求划掉的键，份数不超过请求的（普通读、没请求的键一律不收：主机报什么都不让它无界涨）
          const gone = res && clearArg ? failedCleared(res.out) : {};
          const asked = new Map(clearArg.split(",").map((x) => [x.slice(0, x.lastIndexOf(":")), Number(x.slice(x.lastIndexOf(":") + 1))] as [string, number]));
          for (const [k, n] of Object.entries(gone)) {
            const want = asked.get(k);
            if (want) st.unsavedCleared[k] = Math.min((st.unsavedCleared[k] ?? 0) + n, want);
          }
          const f = phoneJobFailure(res);
          st.lastReadOk = false;
          st.lastReadError = f.why;
          st.readFailures += 1;
          retry = true;
          if (this.closed) return; // Studio 在关：等待被叫醒时作业还没完，不是一次读失败，不记 WARN
          log.warn("iphone notifications read failed", { room: st.room, jobId, state: res?.state ?? null, cause: f.cause, exit: f.exit, ...(f.jobError ? { jobError: f.jobError } : {}), ...(f.detail && f.detail !== f.why ? { detail: f.detail } : {}), ms: st.lastReadMs, jobMs: f.jobMs, failures: st.readFailures, err: st.lastReadError });
          return;
        }
        st.lastReadOk = true;
        st.readFailures = 0;
        st.lastReadError = read.restored ? null : "the phone could not be put back after the read (it may still be locked)";
        if (!read.restored) log.warn("iphone notifications read: the phone was not put back", { room: st.room, jobId });
        // 带了待划掉的、iphone.py 却停了手（主机上的到达对不上 --after、收到达的进程没在跑）：不算一次没划掉，但 clearRetryMs 后再试，
        // 主机那边一直对不上时也不每次 tick 都借一次手机（在下面每一条提前返回之前）
        if (clearArg && (read.arrivedDuring || read.unwatched)) st.clearAt = Math.max(st.clearAt, this.now() + PHONE_NOTES.clearRetryMs);
        if (read.interrupted) {
          // 读的途中弹出系统弹窗：弹窗下面没读到。这次的通知不收，过一会儿再读（下次开头先关弹窗）；弹窗之前已经确认划掉的照样扣掉（只扣这一次）
          if (clearArg) st.clearAt = Math.max(st.clearAt, this.now() + PHONE_NOTES.clearRetryMs);
          if (Object.keys(read.cleared).length) {
            this.applyCleared(st, read.cleared);
            clearsApplied = true; // 打断满次数、照常收下时，ingest 不再扣第二遍
          }
          if (batch && (batch.interrupts ?? 0) < PHONE_NOTES.interruptsMax) {
            batch.interrupts = (batch.interrupts ?? 0) + 1;
            recheck = true;
            retry = true;
            log.info("iphone notifications read: a system alert came up during the read; reading again", { room: st.room, jobId, inMs: PHONE_NOTES.emptyRecheckMs });
            return;
          }
          if (!batch) return;
        }
        const reported = read.seenArrivals.filter((a) => a.n > after);
        const counted = Object.keys(this.load(st).baseline).length > 0;
        if (!read.cells.length && !Object.keys(read.cleared).length && (((batch?.bundles.size ?? 0) + reported.length) > 0 || batch?.unknown || (read.complete && counted)) && !batch?.recheck) {
          // 一条没有，却刚有到达（这一批的、iphone.py 报的、上一任欠的），或计数里还有：多半是通知中心没拉开（一读全空会把计数清零）。
          // 这一批留着，过一会儿再读一次；再空才认
          requeue = batch ?? { bundles: new Set(reported.map((a) => a.bundle)), firstAt: started, unexplained: [] };
          requeue.recheck = true;
          recheck = true;
          retry = true;
          log.info("iphone notifications read: nothing seen; reading again", { room: st.room, jobId, inMs: PHONE_NOTES.emptyRecheckMs });
          return;
        }
        try {
          this.ingest(st, read, batch, jobId, !!clearArg && !read.arrivedDuring && !read.unwatched, after, clearsApplied);
        } catch (err) {
          // 写盘失败：ingest 已把状态整份退回。这一批放回待读，退避后重读（重读照常记下、起 hook）
          st.lastReadError = `the notification records could not be saved: ${err instanceof Error ? err.message : String(err)}`;
          st.readFailures += 1;
          retry = true;
          log.warn("iphone notifications: records not saved; the batch stays for another read", { room: st.room, jobId, err: st.lastReadError });
          return;
        }
        // 这一批与 iphone.py 看到的更新的到达都对过账了；等锁 / 读的途中取到的、序号不大于它的，从下一批里拿掉。读的途中序号重来了 ⇒ 不推进
        if (st.arrivalEpoch === epoch) {
          st.reconciledN = Math.max(st.reconciledN, capturedN, read.seenN ?? -1);
          const next = st.pending as Batch | null;
          if (next) next.unexplained = next.unexplained.filter((a) => a.n > st.reconciledN);
        }
      } finally {
        this.deps.locks.giveBack(st.room);
      }
    } catch (err) {
      st.lastReadError = err instanceof Error ? err.message : String(err);
      log.warn("iphone notifications read threw", { room: st.room, err: st.lastReadError });
    } finally {
      st.capturing = false;
      if (retry) {
        // 这一批还没读到（锁借不到 / 读失败）：并回待读，稍后再来。没有批次（第一次种计数、兜底读）也留一个空批次，照样重读
        const cur = st.pending as Batch | null; // 等锁期间又来的到达
        const mine = requeue ?? batch ?? { bundles: new Set<string>(), firstAt: started, unexplained: [] };
        const max = PHONE_NOTES.batchArrivalsMax;
        const both = cur ? [...mine.unexplained, ...cur.unexplained] : [];
        st.pending = cur ? { bundles: new Set([...mine.bundles, ...cur.bundles].slice(0, max)), firstAt: Math.min(mine.firstAt, cur.firstAt), unexplained: both.slice(0, max), unknown: mine.unknown || cur.unknown || both.length > max, recheck: mine.recheck, interrupts: mine.interrupts } : mine;
      }
      const steps = PHONE_NOTES.readRetryMs;
      const backoff = recheck ? PHONE_NOTES.emptyRecheckMs : st.readFailures ? steps[Math.min(st.readFailures, steps.length) - 1]! : PHONE_NOTES.retryMs;
      if (st.again || st.pending) this.schedule(st, retry ? backoff : PHONE_NOTES.debounceMs);
    }
  }

  /** 确认划掉的（连同上次没落盘的）：从计数与待划掉里扣掉并落盘（读被弹窗打断、通知不收时用）。写盘失败 ⇒ 退回，留到下一次读先扣。 */
  private applyCleared(st: RoomState, cleared: Record<string, number>): void {
    const store = this.load(st);
    const committed = JSON.stringify(store);
    const taken = addCounts(st.unsavedCleared, cleared);
    for (const [k, n] of Object.entries(taken)) {
      const left = (store.baseline[k] ?? 0) - n;
      if (left > 0) store.baseline[k] = left;
      else delete store.baseline[k];
      const e = store.clear?.[k];
      if (e) {
        e.n -= n;
        if (e.n <= 0) delete store.clear![k];
      }
    }
    try {
      this.save(st, store);
      st.unsavedCleared = {};
    } catch (err) {
      const back = JSON.parse(committed) as Store;
      back.clear = clearOf(back.clear);
      st.store = back;
      st.unsavedCleared = taken;
      log.warn("iphone notifications: could not save the clears of an interrupted read", { room: st.room, err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 待划掉的 ⇒ 作业文件 `clear.txt` 的内容（`键:份数,…`）；没有 ⇒ ""。 */
  private clearArg(store: Store): string {
    return Object.entries(store.clear ?? {})
      .slice(0, PHONE_NOTES.clearKeysMax)
      .map(([k, e]) => `${k}:${e.n}`)
      .join(",");
  }

  /** `attempted` = 这次读带了待划掉的（`--clear-file`）。`after` = 这次读给 iphone.py 的 `--after`（它报的 `seenArrivals` 都比它大）。
   *  `clearsApplied` = 这次读确认划掉的已经由 `applyCleared` 扣过。 */
  private ingest(st: RoomState, read: ReadResult, batch: Batch | null, jobId: string, attempted: boolean, after: number, clearsApplied = false): void {
    const { cells, complete } = read;
    const store = this.load(st);
    // 这次读对状态的改动先全做在内存里，写盘失败整份退回（记录、计数、clear、序号），重读时照常记下、起 hook
    const committed = JSON.stringify(store);
    if (!st.pending) store.pendingAt = null; // 这次读把欠的都读进来了
    // 划掉的那几份不在了：先从计数里减掉，同样内容的下一份才算新的（连同上次读失败、写盘失败时没落进计数的；打断时已扣过的不再扣）
    const taken = addCounts(st.unsavedCleared, clearsApplied ? {} : read.cleared);
    for (const [k, n] of Object.entries(taken)) {
      const left = (store.baseline[k] ?? 0) - n;
      if (left > 0) store.baseline[k] = left;
      else delete store.baseline[k];
    }
    const counts: Record<string, number> = {};
    const fresh: typeof cells = [];
    for (const c of cells) {
      const k = keyOf(c);
      counts[k] = (counts[k] ?? 0) + 1;
      if (counts[k]! > (store.baseline[k] ?? 0)) fresh.push(c);
    }
    // 读全了（列表到底）⇒ 计数就是此刻的；没读全（预算 / 条数 / 滚动次数用完）⇒ 没看到的保留原计数，不当成被清掉（否则下次看到又当新的记）
    store.baseline = complete ? counts : { ...store.baseline, ...Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, Math.max(n, store.baseline[k] ?? 0)])) };
    const at = this.now();
    let added = 0;
    const recorded: PhoneNote[] = [];
    const seeding = !store.seeded;
    const queue = store.clear ?? {};
    let cleared = 0;
    let gaveUp = 0;
    let unsure = 0;
    for (const n of Object.values(read.cleared)) cleared += n;
    for (const [k, n] of Object.entries(taken)) {
      const e = queue[k];
      if (!e) continue;
      e.n -= n;
      if (e.n <= 0) delete queue[k];
    }
    for (const [k, e] of Object.entries(queue)) {
      if (complete && !counts[k]) {
        delete queue[k]; // 不在通知中心里了（人划掉了、App 撤回、打开 App 看过）
        continue;
      }
      // 带着 --clear 读了、却没划掉（划失败、在屏幕外够不着、没读全没看到）⇒ 记一次
      if (read.missed[k] || (attempted && !read.cleared[k])) e.tries += 1;
      // 读全了才按看到的份数压（没读全时没看到的那几份还在）
      if (complete) e.n = Math.min(e.n, counts[k]!);
      if (e.tries >= PHONE_NOTES.clearTriesMax) {
        delete queue[k];
        gaveUp += 1;
      }
    }
    // 到达对账：这次读要对账的到达（这一批里没对过账的 + iphone.py 读第一页之前主机上已记下的更新的），要有同一个 App 的新通知对上。
    // 对不上 ⇒ 可能是一张被划走的卡片又来了一条一模一样的，屏幕上那张认不准是旧的还是新的：这个 App 待划掉的（App 不明的也算）不划，留在手机上
    const owed = new Map<string, number>();
    for (const a of [...(batch?.unexplained ?? []), ...read.seenArrivals.filter((x) => x.n > after)]) owed.set(a.bundle, (owed.get(a.bundle) ?? 0) + 1);
    if (batch?.unknown && !seeding) {
      for (const k of Object.keys(queue)) {
        delete queue[k];
        unsure += 1;
      }
    } else if (owed.size && !seeding) {
      const bundles = [...new Set([...(batch?.bundles ?? []), ...owed.keys()])];
      const apps = new Set(fresh.map((c) => c.app));
      const learned = (app: string): string | null => store.apps[app.slice(0, 80)] ?? (bundles.length === 1 && apps.size === 1 ? bundles[0]! : null);
      const freshOf = new Map<string, number>();
      for (const c of fresh) {
        const b = learned(c.app);
        if (b) freshOf.set(b, (freshOf.get(b) ?? 0) + 1);
      }
      const short = new Set([...owed].filter(([b, n]) => (freshOf.get(b) ?? 0) < n).map(([b]) => b));
      if (short.size) {
        for (const [k, e] of Object.entries(queue)) {
          if (e.bundle === null || short.has(e.bundle)) {
            delete queue[k];
            unsure += 1;
          }
        }
      }
    }
    if (seeding) {
      store.seeded = true;
    } else if (fresh.length) {
      // 与对账同一组 bundle：这一批的，加 iphone.py 报的更新的到达
      const bundles = [...new Set([...(batch?.bundles ?? []), ...read.seenArrivals.filter((x) => x.n > after).map((x) => x.bundle)])].filter(Boolean);
      const apps = new Set(fresh.map((c) => c.app));
      if (bundles.length === 1 && apps.size === 1) {
        const app = [...apps][0]!.slice(0, 80);
        delete store.apps[app];
        store.apps[app] = bundles[0]!;
        const names = Object.keys(store.apps);
        for (const old of names.slice(0, Math.max(0, names.length - PHONE_NOTES.appsMax))) delete store.apps[old];
      }
      // 通知中心新的在上：倒过来，先到的序号小
      for (const c of fresh.reverse()) {
        store.seq += 1;
        const note: PhoneNote = { seq: store.seq, at, arrivedAt: batch?.firstAt ?? null, app: c.app, bundle: store.apps[c.app] ?? (bundles.length === 1 && apps.size === 1 ? bundles[0]! : null), title: c.title, body: c.body, when: c.when };
        const k = keyOf(c);
        const e = (queue[k] ??= { n: 0, tries: 0, bundle: note.bundle });
        e.n += 1;
        if (e.bundle !== note.bundle) e.bundle = null; // 同样内容、不同 App：认不出是哪个 App 的
        store.notes.push(note);
        recorded.push(note);
        added += 1;
      }
      this.prune(store);
    }
    const keys = Object.keys(queue);
    for (const old of keys.slice(0, Math.max(0, keys.length - PHONE_NOTES.clearKeysMax))) delete queue[old];
    store.clear = queue;
    // 记下的与划掉的同一次落盘：先记下、再划掉。写盘失败 ⇒ 整份退回（没落盘的记录不划，重读时再记、再起 hook）
    try {
      this.save(st, store);
      st.unsavedCleared = {};
    } catch (err) {
      const back = JSON.parse(committed) as Store;
      back.clear = clearOf(back.clear);
      st.store = back;
      st.unsavedCleared = taken; // 手机上已经划掉了：重读时先扣
      throw err;
    }
    // 新记下的 ⇒ 至少再等 clearDelayMs；带 --clear 划过还剩 ⇒ clearRetryMs 后再试；别的读不动它
    if (Object.keys(queue).length && (added || attempted)) st.clearAt = this.now() + (added ? PHONE_NOTES.clearDelayMs : PHONE_NOTES.clearRetryMs);
    log.info("iphone notifications read", { room: st.room, jobId, cells: cells.length, added, seeding, complete, ms: st.lastReadMs, arrivals: batch ? batch.bundles.size : 0, cleared, clearMissed: Object.keys(read.missed).length, toClear: Object.keys(queue).length, gaveUp, unsure });
    if (gaveUp) log.warn("iphone notifications: could not clear some recorded notifications; left them on the phone", { room: st.room, jobId, count: gaveUp });
    if (unsure) log.info("iphone notifications: an arrival matched no new notification; its app's recorded notifications stay on the phone", { room: st.room, jobId, count: unsure });
    if (added) {
      this.wake(st);
      try {
        this.deps.onRecorded?.(st.room, recorded.map((n) => ({ ...n })));
      } catch (err) {
        log.warn("iphone notifications: the hook callback threw", { room: st.room, err: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** 序号大于 `seq` 的记录（7 天内），旧的在前：推送 hook 拿它拼投递正文。 */
  recordsSince(room: string, seq: number): PhoneNote[] {
    const st = this.states.get(room);
    const store = st ? this.load(st) : this.storeOnDisk(room);
    const floor = this.now() - PHONE_NOTES.keepMs;
    return (store?.notes ?? []).filter((n) => n.seq > seq && n.at >= floor).map((n) => ({ ...n }));
  }

  /** 这间房记录的代号（还没有记录 ⇒ null）：推送 hook 发现它变了就把游标归零。 */
  generation(room: string): string | null {
    const st = this.states.get(room);
    const store = st ? this.load(st) : this.storeOnDisk(room);
    return store ? (store.gen ?? "legacy") : null;
  }

  /** 此刻最新的记录序号（新登记的 hook 从它之后算起）。 */
  latestSeq(room: string): number {
    const st = this.states.get(room);
    return (st ? this.load(st) : this.storeOnDisk(room))?.seq ?? 0;
  }

  view(room: string): PhoneNotesView {
    const st = this.states.get(room);
    return {
      watch: st?.watchState ?? "off",
      retryAt: st?.watchState === "retrying" ? st.retryAt : null,
      error: st?.error ?? null,
      lastArrivalAt: st?.lastArrivalAt ?? null,
      lastReadAt: st?.lastReadAt ?? null,
      lastReadMs: st?.lastReadMs ?? null,
      lastReadError: st?.lastReadError ?? null,
      pending: !!st && (!!st.pending || st.capturing || !!st.timer),
      seeded: st ? this.load(st).seeded : this.storeOnDisk(room)?.seeded === true,
    };
  }

  private storeOnDisk(room: string): Store | null {
    try {
      const j = JSON.parse(readFileSync(this.fileOf(room), "utf8")) as Store;
      return j && j.v === 1 && Array.isArray(j.notes) ? j : null;
    } catch {
      return null;
    }
  }

  /**
   * 席位读记录：`since` = 上次读到的最大 `seq`（不给 ⇒ 最近 `limit` 条）；`app` 按 App 名或 bundle id 过滤（不分大小写）。
   * 给了 `since` 又没有更新的 ⇒ 至多等 `waitMs`（≤ `pollMaxMs`）。`refresh` ⇒ 先排一次读（每间房每 `refreshGapMs` 至多一次）。
   * `next` = 下次的 `since`。
   */
  async notesOf(room: string, opts: { since?: number | null; app?: string | null; limit?: number; waitMs?: number; refresh?: boolean } = {}): Promise<{ notes: PhoneNote[]; next: number; view: PhoneNotesView; refreshed: boolean }> {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 20)));
    const app = (opts.app ?? "").trim().toLowerCase();
    const match = (n: PhoneNote): boolean => !app || n.app.toLowerCase() === app || (n.bundle ?? "").toLowerCase() === app;
    let refreshed = false;
    const st = this.states.get(room) ?? null;
    if (opts.refresh && st && this.now() - st.lastRefreshAt >= PHONE_NOTES.refreshGapMs) {
      st.lastRefreshAt = this.now();
      this.schedule(st, 0);
      refreshed = true;
    }
    const deadline = this.now() + Math.max(0, Math.min(opts.waitMs ?? 0, PHONE_NOTES.pollMaxMs));
    for (;;) {
      const store = st ? this.load(st) : this.storeOnDisk(room);
      const floor = this.now() - PHONE_NOTES.keepMs;
      const all = (store?.notes ?? []).filter((n) => n.at >= floor);
      const top = store?.seq ?? 0;
      const since = opts.since ?? null;
      const picked = (since === null ? all.filter(match).slice(-limit) : all.filter((n) => n.seq > since && match(n)).slice(0, limit));
      const left = deadline - this.now();
      if (picked.length || since === null || left <= 0 || this.closed || !st) {
        const next = picked.length && since !== null ? picked[picked.length - 1]!.seq : Math.max(top, since ?? 0);
        return { notes: picked, next, view: this.view(room), refreshed };
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(t);
          st.waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, Math.min(left, 5_000));
        st.waiters.add(done);
      });
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const st of this.states.values()) {
      if (st.timer) clearTimeout(st.timer);
      if (st.pollJob) {
        try {
          this.deps.stopJob(st.room, st.pollJob);
        } catch {
          /* 已经结束 */
        }
      }
      this.wake(st);
    }
  }
}
