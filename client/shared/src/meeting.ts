/**
 * 会议录音（Chat 输入框「开会」开关）的**纯逻辑事实源** —— 零 import，双端 + 服务端共用，
 * 也是 `pnpm smoke:meeting` 直接跑的那份代码（不在测试里重写一遍，那是同义反复）。
 *
 * 这里只放"算出来的东西"：常量、时钟格式化、动画映射、切片计划、说话人段合并、
 * 带序号答案的解析。录音设备、HTTP、CLI 都在各端自己那层。
 */

// ── 硬约束（全部是真打过发坐实的，不是从文档抄的）────────────────────────────

/**
 * OpenAI `gpt-4o-transcribe-diarize` 的**单发时长硬上限**：1400 秒（23 分 20 秒）。
 *
 * 这不是我们的策略值，是服务端拒收线 —— 2026-07-30 二分实测 24 / 25 / 30 / 60 / 95 分钟
 * 全部 400，错误信息原文：`audio duration N seconds is longer than 1400 seconds which is the
 * maximum for this model`。`gpt-4o-transcribe`（非 diarize）同限。
 *
 * **别把它当体积上限的近似**：95 分钟 / 730KB 的小文件同样被拒 —— 拆变量那一发证明
 * 拦的是时长，与 25MB 的 multipart 体积线是两件独立的事。
 */
export const DIARIZE_MAX_SEC = 1400;

/**
 * 我们的切片粒度：20 分钟 = 1200 秒，留 200 秒余量给「客户端报的时长」与
 * 「ffmpeg/服务端各自算出的时长」之间的漂移（容器时间基、末段 padding 都会差几秒）。
 * 贴着 1400 切等于把整条链押在两个时长口径完全一致上。
 */
export const MEETING_CHUNK_SEC = 1200;

/** 单场会议上限 90 分钟（用户 2026-07-30 拍板）。到点自动停录并提示。 */
export const MEETING_MAX_MS = 90 * 60 * 1000;

/**
 * **服务端**收音频时的硬拒线：90 分钟 + 60 秒宽限。
 *
 * 为什么服务端也要有一条（review #2 minor）：`MEETING_MAX_MS` 原本只活在两端录音器里，
 * 服务端对时长零校验 —— 旧版客户端、或直接发一帧 `meeting.submit`，都能塞进任意长的音频，
 * 服务端照样切片照样逐段转写（真金白银的 API 费用 + 一个跑很久的任务）。"90 分钟上限"
 * 那时只是个客户端约定，不是约束。
 *
 * 为什么带 60 秒宽限而不是卡死在 5400：录音器是靠 250ms 轮询发现到点的，加上编码器收尾，
 * 一场**合法的** 90 分钟录音落盘后完全可能是 5401 秒。卡死会让这种录音被整场拒收 ——
 * 那比放过一分钟糟得多。这条线的职责是挡住**无界**输入，不是跟四舍五入较劲。
 */
export const MEETING_HARD_MAX_SEC = MEETING_MAX_MS / 1000 + 60;

/**
 * 录音码率：24kbps 单声道。90 分钟 ≈ 16MB，稳在 multipart 25MB 线内；
 * 语音可懂度在 16kHz 采样下足够（转写模型自己也会降到 16k）。
 */
export const MEETING_BITRATE = 24_000;
export const MEETING_SAMPLE_RATE = 16_000;

// ── 声纹（说话人匹配）────────────────────────────────────────────────────────
/**
 * **一次探测请求最多能带几个候选声纹** —— 这是 OpenAI 的硬上限，不是我们定的
 * （`known_speaker_names[]` / `known_speaker_references[]`，文档原话 "Up to 4 speakers
 * are supported"）。
 *
 * **它只是分批大小，不是"库最多几个人"**（2026-07-31 解耦之后）：识别改成了后置匹配 ——
 * 转写拿到位置性标签之后，给每个标签拿库里的人**分批**（每批 ≤4）去问"这段是谁"。
 * 所以库有多少人都行，⌈N/4⌉ 轮探测而已。**没有"本场带谁"这一步，也没有勾选 UI。**
 */
export const VOICEPRINT_PROBE_BATCH = 4;
/** 参考音频时长窗口，同样来自 API 文档（"between 2 and 10 seconds"）。 */
export const VOICEPRINT_MIN_MS = 2_000;
export const VOICEPRINT_MAX_MS = 10_000;
/** 录制建议时长：落在窗口正中，给编码收尾与轮询误差留足余量。 */
export const VOICEPRINT_TARGET_MS = 6_000;
/** 显示名长度上限 —— 服务端拿成员名建声纹行时按它截断。
 *  （曾经是"昵称"的上限；自由昵称随 T40 撤掉了，名字现在来自成员账号。） */
export const VOICEPRINT_NAME_MAX = 32;

// ── 时钟 ────────────────────────────────────────────────────────────────────

/** 录制计时显示：<1h → `M:SS`；≥1h → `H:MM:SS`。 */
export function formatMeetingClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

// ── 本周会议分钟（2026-09-17，Ethan 拍板）──────────────────────────────────────
//
// 额度**只闸开场**：本周分钟用完了就不开新场；开了场的会议**照常处理到底**，哪怕把本周额度
// 用成负数（剩 25 分钟开了 50 分钟的会 ⇒ 记完是 −25 分钟），只是下一场开不了、周一重置后再开。
// 判据单点在这里，两端录音器（开场闸）与 HUD（「本周还剩」小字）都只算不判。

/** 平台按周分钟快照里会议那两格（`VoiceWeekBudget` 的子集；本文件零 import，结构上兼容即可）。 */
export interface MeetingWeekAllowance {
  meetingSec: number;
  meetingLimitSec: number;
}

/** 最后 5 分钟把「本场还剩」染成提醒色（平时只是一行小字，不用倒计时催人）。 */
export const MEETING_CAP_WARN_MS = 5 * 60 * 1000;

/** 这周还开不开得了新场：没有额度（null = 这台 Studio 不设）⇒ 开；用到上限（软上限 `>=`）⇒ 不开。 */
export function canStartMeeting(budget: MeetingWeekAllowance | null | undefined): boolean {
  if (!budget) return true;
  return budget.meetingSec < budget.meetingLimitSec;
}

/**
 * 录制中「本周还剩」= 开场时的剩余 − 本场已录（毫秒）。**允许为负**（本场把本周额度用穿了），
 * 显示端按负数措辞「超出 N 分钟」。没有额度 ⇒ null（HUD 不显示这一格）。
 */
export function meetingWeekLeftMs(budget: MeetingWeekAllowance | null | undefined, elapsedMs: number): number | null {
  if (!budget) return null;
  const leftAtStart = (budget.meetingLimitSec - budget.meetingSec) * 1000;
  return leftAtStart - Math.max(0, elapsedMs);
}

/**
 * 分钟级的短跨度：`1h 05m` / `25m` / `0m`。按**绝对值向上取整到分钟**（还剩 24:30 显示 25m，
 * 不把最后半分钟提前抹成 0；超出 0:30 显示 1m）——正负由调用方措辞。
 */
export function formatMeetingMinutes(ms: number): string {
  const minutes = Math.ceil(Math.abs(ms) / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

/**
 * **开场授权**（2026-09-17 第三版；audit @ e55c402a F1 提出「开场那一刻要能证明」、audit @ bafd9cd1 F1' 把证明从「客户端交的数字快照」
 * 改成**平台签的不透明串**）：录音器起录那一刻从 `GET /api/me/meeting-budget` 拿到 `opening`（平台在本周还开得了时签的 HMAC 授权，
 * 绑人 + 本周 + 到期 + 单次消费），随 `meeting.submit` 交回服务端、随会话行落库、随待发票据持久化。Studio 转写前把它交平台验签 + 消费，
 * 通过才算「这场是有余额时开的」——同一个人两场会议在「开场 → 第一场记账」窗口里重叠时，第二场不再被按当前余额误 hold；
 * 客户端伪造不了（签发与验签都在平台，本机 key 直打那条路同样受它约束）。客户端**只搬运**：不解析、不改。
 * 没有额度 / 老服务端 / 没查到 / 用完了 ⇒ null（提交不带；服务端按当前余额兜底）。
 */
export interface MeetingOpening {
  /** 平台签的授权串（`mo1.<claims>.<sig>`），客户端不透明 */
  token: string;
  /** 开场时刻（epoch ms）——只进日志与排查 */
  at: number;
  /** 服务端验签通过后落进会话行的位（「重新处理」不再重验）；线上帧里客户端给的这一位会被 ws-hub 剥掉 */
  verified?: boolean;
}

/** token 长度上限（平台 `MEETING_OPENING_TOKEN_MAX` 同值）——超长当没带。 */
export const MEETING_OPENING_TOKEN_MAX = 512;

export function meetingOpening(token: string | null | undefined, at: number = Date.now()): MeetingOpening | null {
  if (typeof token !== "string" || !token || token.length > MEETING_OPENING_TOKEN_MAX) return null;
  return { token, at };
}

/** 线上帧 / 落库 JSON / 持久化票据里的开场授权形状校验：token 非空串（≤ 上限）+ at 有限数字，`verified` 可缺席或布尔；其余一律当没带。 */
export function isMeetingOpening(v: unknown): v is MeetingOpening {
  const o = v as { token?: unknown; at?: unknown; verified?: unknown } | null;
  return (
    !!o &&
    typeof o === "object" &&
    typeof o.token === "string" &&
    o.token.length > 0 &&
    o.token.length <= MEETING_OPENING_TOKEN_MAX &&
    typeof o.at === "number" &&
    Number.isFinite(o.at) &&
    (o.verified === undefined || typeof o.verified === "boolean")
  );
}

// ── 声音 → 动画 ─────────────────────────────────────────────────────────────

/**
 * 音量 → 脉冲环缩放。入参是归一化到 0..1 的瞬时电平，出参是 scale 倍率。
 *
 * 为什么要压缩再抬底：麦克风的线性 RMS 在人声常态区间（0.02～0.2）只占满量程的一小段，
 * 直接线性映射的观感是"几乎不动、偶尔猛跳"。开平方把低段拉开，再夹到 [0,1]，
 * 最后映射到 [MIN, MAX] —— 静音时也保持一个可见的呼吸底盘（scale=MIN 而不是 0），
 * 否则"没说话"看起来像"录音坏了"。
 */
export const MEETING_RING_MIN = 1;
export const MEETING_RING_MAX = 1.85;

export function meetingRingScale(level: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0));
  const eased = Math.sqrt(clamped);
  return MEETING_RING_MIN + (MEETING_RING_MAX - MEETING_RING_MIN) * eased;
}

/**
 * iOS 的 `expo-audio` 给的是 dBFS（约 -160…0），web 的 AnalyserNode 给的是线性 RMS。
 * 两端在各自 hook 里先归一化成 0..1 再进 `meetingRingScale`，这个函数是 dB 侧的归一化。
 * -50dB 以下当静音（真实房间底噪大致落在 -60…-45）。
 */
export function normalizeMeteringDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  const floor = -50;
  if (db <= floor) return 0;
  if (db >= 0) return 1;
  return (db - floor) / -floor;
}

// ── 切片计划 ────────────────────────────────────────────────────────────────

export interface MeetingChunkPlan {
  index: number;
  startSec: number;
  durationSec: number;
}

/**
 * 把总时长切成 ≤ MEETING_CHUNK_SEC 的连续段。
 *
 * **≤ 一段时返回单段且 startSec=0**：短会议因此走的是"整文件直接上传"这条路，
 * 与不做切片的实现完全等价 —— 切片能力只在超限时才真的动 ffmpeg。
 */
export function planMeetingChunks(totalSec: number, chunkSec: number = MEETING_CHUNK_SEC): MeetingChunkPlan[] {
  const total = Number.isFinite(totalSec) && totalSec > 0 ? totalSec : 0;
  if (total <= 0) return [];
  const size = Math.max(1, Math.floor(chunkSec));
  const out: MeetingChunkPlan[] = [];
  for (let start = 0, i = 0; start < total; start += size, i += 1) {
    out.push({ index: i, startSec: start, durationSec: Math.min(size, total - start) });
  }
  return out;
}

// ── 说话人段合并 ────────────────────────────────────────────────────────────

/** diarize 返回的原子段（一个短语一条，同一个人会连出好几条）。 */
export interface DiarizedSegment {
  text: string;
  speaker: string;
  start: number;
  end: number;
}

export interface DialogueTurn {
  speaker: string;
  text: string;
  startSec: number;
  /**
   * 这一轮来自第几段转写（0 起；不切片时恒 0）。
   *
   * **存在理由只有一个**：`speaker` 是**位置性字母且每段重来** —— 第 2 段的 "A" 与第 1 段的
   * "A" 毫无关系。后置匹配必须按 `(chunk, speaker)` 认领，只按字母认会把第 1 段认出来的人
   * **套到后面每一段的同名字母上**，那比不认更糟（张冠李戴）。渲染不看这一位。
   */
  chunk?: number;
}

/**
 * 把连续同说话人的原子段并成一句发言。
 *
 * diarize 的粒度是短语级（实测 8.5 秒的两人对话被切成 4 段），原样印出来是
 * 「A: Okay,」「A: so the main thing…」这种碎片，人读不了、模型也更难抽取要点。
 */
export function mergeDiarizedSegments(segments: readonly DiarizedSegment[], offsetSec = 0): DialogueTurn[] {
  const turns: DialogueTurn[] = [];
  for (const seg of segments) {
    const text = (seg.text ?? "").trim();
    if (!text) continue;
    const speaker = (seg.speaker ?? "?").trim() || "?";
    const prev = turns[turns.length - 1];
    if (prev && prev.speaker === speaker) {
      prev.text = `${prev.text} ${text}`.trim();
    } else {
      turns.push({ speaker, text, startSec: (Number.isFinite(seg.start) ? seg.start : 0) + offsetSec });
    }
  }
  return turns;
}

/** 会议对话渲染：`[mm:ss] A: …` 一行一句发言。 */
export function renderDialogue(turns: readonly DialogueTurn[]): string {
  return turns.map((t) => `[${formatMeetingClock(t.startSec * 1000)}] ${t.speaker}: ${t.text}`).join("\n");
}

/** 段边界那一行 —— 转写拼接与「匹配后重渲染」**必须用同一份**，否则两次渲染会长得不一样。 */
export function meetingPartHeader(chunkIndex: number, chunkCount: number, chunkSec: number = MEETING_CHUNK_SEC): string {
  return `— part ${chunkIndex + 1}/${chunkCount} · from ${formatMeetingClock(chunkIndex * chunkSec * 1000)} (speaker letters restart here) —`;
}

/**
 * 按**段**分组渲染（多段会议）。
 *
 * 为什么必须有这个函数：说话人字母**每段重来**，段边界那一行是读的人（和抽要点的模型）
 * 唯一能看出"这里的 A 和上面的 A 不是一个人"的线索。后置匹配成功后要重渲染整份对话，
 * 若那时拍平成一条流水，**边界就没了** —— 未认领的字母会被误读成跨段同一人（review #5 major）。
 * 段起点由 `chunkIndex * chunkSec` 推出，与 `planMeetingChunks` 同一套算法。
 */
export function renderDialogueByParts(
  turns: readonly DialogueTurn[],
  chunkCount: number,
  /**
   * 某一段**没有 diarize 分段、只回了整段文本**时的回退内容（键 = 段号）。
   * 转写首渲染本来就保留这种段（`turns.length ? … : res.text`），重渲染若只按 turns 分组，
   * **那一段会整个消失** —— 匹配的职责只是换名字，不该让转写少一块（review #6 minor）。
   */
  fallbackByChunk: Readonly<Record<number, string>> = {},
  chunkSec: number = MEETING_CHUNK_SEC,
): string {
  if (chunkCount <= 1) return renderDialogue(turns);
  const groups = new Map<number, DialogueTurn[]>();
  for (const t of turns) {
    const k = t.chunk ?? 0;
    const list = groups.get(k);
    if (list) list.push(t);
    else groups.set(k, [t]);
  }
  const parts: string[] = [];
  // **按段号从头走一遍**（不是只遍历有 turns 的组）：这样"只有回退文本"的段也有位置
  for (let idx = 0; idx < chunkCount; idx++) {
    const list = groups.get(idx);
    const body = list && list.length > 0 ? renderDialogue(list) : (fallbackByChunk[idx] ?? "").trim();
    if (!body) continue; // 既没有 turns 也没有回退文本 = 那一段本来就是空的
    parts.push(`${meetingPartHeader(idx, chunkCount, chunkSec)}\n${body}`);
  }
  return parts.join("\n\n");
}

// ── 带序号的 ask 选项 / 答案解析 ─────────────────────────────────────────────

/**
 * ask 卡的答案是 `[...picked].join(", ")`（客户端实现），而需求标题里**本来就可能含
 * `, `** —— 纯按 label 全等匹配会在第一个带逗号的标题上切错、静默漏项。所以选项 label
 * 一律带 `N. ` 序号前缀，回来按序号认。
 */
export function indexedOptionLabel(index: number, title: string): string {
  return `${index + 1}. ${title}`;
}

/**
 * **选中项的权威解析**：拿服务端自己发出去的 label 原文去精确匹配，而不是把答案切开
 * 反推序号（review #2 major）。
 *
 * 为什么必须放弃"切分隔符 + 认行首序号"：客户端把多选答案拼成 `label.join(", ")`，
 * 而标题里**本来就可能含 `, ` 紧跟数字** —— `1. Fix login, 2FA fallback` 会被切成
 * `1. Fix login` 和 ` 2FA fallback`，后者行首是 `2` ⇒ 用户只点了第 1 项，却把第 2 项
 * 也归档了。`2FA` / `, 3rd-party` 这类词在真实需求标题里太常见，这不是边角。
 *
 * **长的 label 先吃、命中即占位**：否则 `1. Fix login` 会在 `11. Fix login extra`
 * 里命中（前缀碰撞），或在"标题里恰好引用了另一条 label 全文"时误命中。
 * 占位用等长的 NUL 填充而不是删除 —— 保持其余下标不变，免得越吃越错位。
 * **源码里必须写转义 `\u0000` 而不是敲一个真 NUL 字节进去**（review #4）：真字节会让
 * `rg` 把这个 .ts 文件判成 binary、一行都不返回 —— 后续 review 与族扫会对着它静默失明。
 *
 * 匹配不到任何 label → 返回空数组，由 `resolveMeetingSelection` 决定是否回退。
 */
export function parseLabeledSelection(answer: string, labels: readonly string[]): number[] {
  if (!answer || labels.length === 0) return [];
  const order = labels
    .map((label, index) => ({ label, index }))
    .filter((e) => e.label.length > 0)
    .sort((a, b) => b.label.length - a.label.length);
  let rest = answer;
  const picked = new Set<number>();
  for (const { label, index } of order) {
    const at = rest.indexOf(label);
    if (at < 0) continue;
    picked.add(index);
    rest = rest.slice(0, at) + "\u0000".repeat(label.length) + rest.slice(at + label.length);
  }
  return [...picked].sort((a, b) => a - b);
}

/**
 * 会议两轮确认的选中项判据：**先按 label 精确匹配**（按钮路径的唯一正解），
 * 匹配不到再退回序号解析（人在自由输入框里手打 `1,3` 的路径）。
 *
 * 回退分支保留是因为 ask 卡确实允许手打作答；但它只在"一个 label 都没命中"时才跑，
 * 那时答案里没有标题正文，歧义面比原来窄得多。
 *
 * **没有采纳 reviewer 的首选修法（让客户端回传 index）**：那串答案同时是**落库与广播给人看**
 * 的应答文本，且引擎路径要的就是 label 原文 —— 为一个消费方改线上格式会把 ask 应答语义分叉。
 * 服务端本来就知道自己发出去的 label，精确匹配不需要动协议。
 */
export function resolveMeetingSelection(answer: string, labels: readonly string[]): number[] {
  const exact = parseLabeledSelection(answer, labels);
  return exact.length > 0 ? exact : parseIndexedSelection(answer, labels.length);
}

/**
 * 从 ask 答案里解析出被选中的 0-based 下标 —— **仅作 `resolveMeetingSelection` 的回退**
 * （人手打 `1,3` 那条路），不再单独做选中项的权威判据。
 *
 * 宽容三种形态：① 我们自己发的 `1. 标题, 3. 标题`；② 用户手打的 `1,3` / `1、3`；
 * ③ 混着中文顿号/空格。**越界与重复都剔掉**，返回升序去重结果。
 * 解析不出任何一项 → 返回空数组，调用方据此当"没选/放弃"处理，绝不当成"全选"。
 *
 * **只认每段的行首序号，绝不全局扫数字**：标题里本来就会有数字
 * （`3. 修复 iOS 18 的崩溃`），全局 `\d+` 会把那个 18 也当成"选了第 18 项"——
 * 静默多归档一条谁也不会发现。
 */
export function parseIndexedSelection(answer: string, count: number): number[] {
  if (!answer || count <= 0) return [];
  const picked = new Set<number>();
  for (const part of answer.split(/[,，、\n;；]/)) {
    const m = /^\s*(\d+)\s*[.。、)）:：]?\s*/.exec(part);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isInteger(n) || n < 1 || n > count) continue;
    picked.add(n - 1);
  }
  return [...picked].sort((a, b) => a - b);
}
