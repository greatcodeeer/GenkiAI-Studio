/**
 * Teams 参会模式（T351 B 部分 · research/html-render-and-teams-join-plan-2026-11-16.md §B / §C4）的**纯逻辑事实源**。
 * 只引 `speech.ts` 的音色常量。服务端、web、冒烟共用。iOS 有一份同义的 Swift（`MeetBotRules.swift`），两边的判据要一起改。
 *
 * 一个项目同时只有一场。机器人在 host 的一只专用浏览器里以访客身份入会。它在会议里做什么由角色定（`MeetBotRole`）。
 */
import { SPEECH_VOICE } from "./speech.js";

/**
 * 一场参会的状态：
 *   starting  在开浏览器、打开会议链接、过入会前的页面
 *   lobby     在大厅等人放行
 *   joined    在会议里
 *   ended     结束了（操作者点了离开、被移出、会议里只剩机器人、会议结束）
 *   failed    没进去（链接打不开、大厅里等太久、浏览器起不来）
 */
export type MeetBotState = "starting" | "lobby" | "joined" | "ended" | "failed";

/**
 * 机器人在这一场里的角色。发起时选，一场之内不变：
 *   recorder   记录员：不开摄像头，不共享画面，不画面板。只记录。有人叫它的名字时才回话。
 *   presenter  演讲者：记录，共享一张实时的摘要画面，被叫到时回话。发起帧不带角色时按它处理。
 *   delegate   为我发声：以操作者的名字入会，主动参与讨论。它等会议安静下来才开口，不替操作者做承诺。不开摄像头，不共享画面。
 */
export type MeetBotRole = "recorder" | "presenter" | "delegate";
export const MEETBOT_ROLES: readonly MeetBotRole[] = ["recorder", "presenter", "delegate"];
export const MEETBOT_DEFAULT_ROLE: MeetBotRole = "presenter";

/** 发起帧里的角色。没给 ⇒ 演讲者（旧客户端）。给了但不认识 ⇒ null（调用方拒绝，不替人猜一个角色）。 */
export function meetBotRole(raw: unknown): MeetBotRole | null {
  if (raw === undefined || raw === null) return MEETBOT_DEFAULT_ROLE;
  return typeof raw === "string" && (MEETBOT_ROLES as readonly string[]).includes(raw) ? (raw as MeetBotRole) : null;
}

/** 这个角色共享画面吗（共享画面、HTML 面板、发言条是一起的）。 */
export function meetBotRoleShares(role: MeetBotRole): boolean {
  return role === "presenter";
}

export interface MeetBotVoice {
  /** 火山语音合成 2.0 的音色 id。 */
  id: string;
  /** 给人看的名字。 */
  name: string;
  gender: "female" | "male";
}

/**
 * 发起帧认的预置音色。机器人用提问人的语言回答，所以列表里的每一个都要中文、英语、日语三样都说得出：
 * 每个音色都在真的火山接口上各合成了三句，再用流式识别认回了原句（Linjia 2026-11-26，其余 2026-11-17）。只会说英语的音色（中文、日语没有声音）不在列表里。
 * 加一个音色之前先跑同样的往返，并补上它的试听样本（`web/public/meetbot-voices/<id>.mp3`）。
 * 2026-11-20 起两端的对话框只给两项：默认音色（`MEETBOT_DEFAULT_VOICE`）和「我的声音」（Ethan）。
 * 列表和试听样本留着：iOS 379、380 还画原来的 6 个（Linjia 之后的那 6 个），发起帧带哪一个服务端都认。
 */
export const MEETBOT_VOICES: readonly MeetBotVoice[] = [
  { id: "zh_female_linjianvhai_uranus_bigtts", name: "Linjia", gender: "female" },
  { id: "zh_female_vv_uranus_bigtts", name: "Vivi", gender: "female" },
  { id: "zh_female_xiaohe_uranus_bigtts", name: "Xiaohe", gender: "female" },
  { id: "zh_female_yingyujiaoxue_uranus_bigtts", name: "Tina", gender: "female" },
  { id: "zh_male_m191_uranus_bigtts", name: "Yunzhou", gender: "male" },
  { id: "zh_male_taocheng_uranus_bigtts", name: "Xiaotian", gender: "male" },
  { id: "zh_male_ruyayichen_uranus_bigtts", name: "Yichen", gender: "male" },
];
/** 默认音色 = 全平台唯一的合成音色（`SPEECH_VOICE`，朗读也用它）。要换音色改那一处。 */
export const MEETBOT_DEFAULT_VOICE = SPEECH_VOICE;

/** 发起帧里的音色。没给 ⇒ 默认的那一个。给了但不在列表里 ⇒ null（调用方拒绝）。 */
export function meetBotVoice(raw: unknown): string | null {
  if (raw === undefined || raw === null) return MEETBOT_DEFAULT_VOICE;
  return typeof raw === "string" && MEETBOT_VOICES.some((v) => v.id === raw) ? raw : null;
}

/** 试听样本的路径（web 发布产物里的静态文件，不要登录）。客户端接在 Studio 的地址后面。 */
export function meetBotVoiceSamplePath(id: string): string {
  return `/meetbot-voices/${id}.mp3`;
}

// ── 我的声音（火山声音复刻）─────────────────────────────────────────────

/**
 * 发起帧和本机存的选择里，「用我自己的声音」的那个值。它不是火山的音色 id：服务端按发起人换成他的槽位代号。
 * 客户端永远不给槽位代号（给了也不认）：这样一个人用不了别人的声音。
 */
export const MEETBOT_MY_VOICE = "mine";

/** 录样本时朗读的语种。训练按这个语种做，样本里说的话要和它一致。 */
export type MeetBotVoiceLang = "zh" | "en" | "ja";
export const MEETBOT_VOICE_LANGS: readonly MeetBotVoiceLang[] = ["zh", "en", "ja"];

export function meetBotVoiceLang(raw: unknown): MeetBotVoiceLang | null {
  return typeof raw === "string" && (MEETBOT_VOICE_LANGS as readonly string[]).includes(raw) ? (raw as MeetBotVoiceLang) : null;
}

/** 界面语言对应的朗读语种：中文界面读中文，日语界面读日语，别的读英语。 */
export function meetBotVoiceLangFor(uiLang: string | null | undefined): MeetBotVoiceLang {
  const l = (uiLang ?? "").toLowerCase();
  return l.startsWith("zh") ? "zh" : l.startsWith("ja") ? "ja" : "en";
}

/**
 * 录样本时请人朗读的那一段。正常语速 15 到 20 秒，读得慢也要在 25 秒的上限之内读完：录音到 25 秒自动停，没读完的那一截会让核对过不了。
 * 服务端把同一段交给火山核对：读的和它差得多 ⇒ 训练失败（2026-11-19 在真的接口上试过：读别的内容回 45001109）。
 * 这也是「本人当场朗读」的一道检查：拿一段别人的现成录音来交，过不了核对。
 */
export const MEETBOT_VOICE_SCRIPTS: Readonly<Record<MeetBotVoiceLang, string>> = {
  zh: "大家好，我先简单说一下今天的安排。上午我们过一遍项目的进度，看看哪些地方还需要调整。下午我想和大家聊聊下个季度的计划。如果你有不同的想法，欢迎随时提出来。",
  en: "Hello everyone, let me start with a quick look at today's plan. This morning we will go through the progress of the project and see what still needs to change. In the afternoon I would like to talk about our plans for the next quarter.",
  ja: "みなさん、こんにちは。まず今日の予定を簡単に説明します。午前中はプロジェクトの進み具合を確認して、直すところを話し合います。午後は来期の計画について話したいと思います。ちがう意見があれば、いつでも言ってください。",
};

/** 样本的时长：短于下限不收。到上限自动停（火山只用前 25 秒）。 */
export const MEETBOT_VOICE_MIN_MS = 10_000;
export const MEETBOT_VOICE_MAX_MS = 25_000;
/** 样本的字节上限（火山的上传上限是 10 MB）。 */
export const MEETBOT_VOICE_CAP_BYTES = 10 * 1024 * 1024;

/** 一个人的「我的声音」。`none` = 还没录。`ready` = 录好了，可以在发起时选。 */
export interface MeetBotMyVoice {
  state: "none" | "ready";
  /** 训练时朗读的语种。 */
  lang?: MeetBotVoiceLang;
  trainedAt?: number;
  /** 还能重录几次（火山给的数）。0 ⇒ 不能再录。 */
  trainingsLeft?: number;
  /** 有没有试听（`MEETBOT_MY_VOICE_SAMPLE_PATH`）。训练成功但试听没取到时是 false。 */
  hasSample?: boolean;
}

/**
 * `GET /api/meetbot/voice` 的回应。`available: false` ⇒ 这台 Studio 不提供这一项（没有本机的火山 key，或者没有配音色槽位）。
 * 这个人不能用（`locked`）⇒ 状态、训练、试听都回 403 `meetbot_voice_owner_only`。删除不挡：只删自己的记录。
 */
export interface MeetBotMyVoiceView {
  available: boolean;
  voice: MeetBotMyVoice;
}

export const MEETBOT_MY_VOICE_PATH = "/api/meetbot/voice";
/** 用这个人的声音合成的一段试听（要登录，只给本人）。 */
export const MEETBOT_MY_VOICE_SAMPLE_PATH = "/api/meetbot/voice/sample";

/**
 * 这个人能不能用「我的声音」（项目列表的 `meetbotMyVoice`，服务端按登录的人算）：
 *   allowed  能录、能选。现在只有这台 Studio 的 owner（Ethan 2026-11-20）。
 *   locked   这台 Studio 提供这一项，但这个人不能用：两端画一项灰掉的「My voice」，下面写一句原因。
 * 项目列表里没有这一格 ⇒ 这台 Studio 不提供：两端不画音色那一格（只剩默认音色，没有可选的）。
 */
export type MeetBotMyVoiceAccess = "allowed" | "locked";

export function meetBotMyVoiceAccess(raw: unknown): MeetBotMyVoiceAccess | null {
  return raw === "allowed" || raw === "locked" ? raw : null;
}

/**
 * 本机存的音色选择 ⇒ 对话框里的那一项：存的是「我的声音」并且这个人能用（`allowed`）⇒ `mine`。别的一律是默认音色
 * （存着的旧选择是 6 个预置音色之一时也换成默认的：对话框里只有这两项）。发起帧由服务端另认一遍（`meetBotVoice` 不收 `mine`）。
 */
export function meetBotVoiceChoice(raw: unknown, allowed: boolean): string {
  return raw === MEETBOT_MY_VOICE && allowed ? MEETBOT_MY_VOICE : MEETBOT_DEFAULT_VOICE;
}

/** 会前交代的上限（「为我发声」时操作者写给机器人的话：目标、立场、不能说的事）。 */
export const MEETBOT_BRIEF_MAX_CHARS = 2000;

/** 发起帧里的会前交代：去首尾空白，超出上限的截掉。不是字符串 ⇒ 空串。 */
export function meetBotBrief(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().slice(0, MEETBOT_BRIEF_MAX_CHARS) : "";
}

export interface MeetBotInfo {
  id: string;
  state: MeetBotState;
  /** 机器人此刻有没有在共享画面。 */
  sharing: boolean;
  startedAt: number;
  startedBy: { id: string; name: string };
  /** 机器人在会议里的显示名（`meetBotDisplayName`）。 */
  displayName: string;
  /** 这一场的角色。没有这一格 ⇒ 演讲者（服务端还不认角色）。 */
  role?: MeetBotRole;
  /** `ended` / `failed` 时给人看的一句原因；别的状态下是此刻的一句说明（例如识别在重连）。 */
  note?: string;
  endedAt?: number;
}

/** 状态卡在 `ended` / `failed` 之后还留多久（之后 host 把它清掉）。 */
export const MEETBOT_CARD_LINGER_MS = 10 * 60 * 1000;
/** 在大厅最多等多久。 */
export const MEETBOT_LOBBY_TIMEOUT_MS = 10 * 60 * 1000;
/** 会议里只剩机器人多久之后离会。 */
export const MEETBOT_ALONE_TIMEOUT_MS = 2 * 60 * 1000;
/** 共享画面的尺寸。 */
export const MEETBOT_CANVAS = { width: 1920, height: 1080 } as const;
/** 左下角的发言条：宽度是画面的 1/3，最多 6 行。 */
export const MEETBOT_CAPTION = { width: 640, height: 300, maxLines: 6 } as const;
export const MEETBOT_URL_MAX_CHARS = 2000;

export function meetBotLive(info: Pick<MeetBotInfo, "state"> | null | undefined): boolean {
  return !!info && (info.state === "starting" || info.state === "lobby" || info.state === "joined");
}

/** 机器人在会议里的显示名：操作者的昵称加 ` Asst`。「为我发声」用操作者的昵称本身。 */
export function meetBotDisplayName(operatorName: string, role: MeetBotRole = MEETBOT_DEFAULT_ROLE): string {
  const base = operatorName.replace(/\s+/g, " ").trim().slice(0, 48) || "GenkiAI";
  return role === "delegate" ? base : `${base} Asst`;
}

const TEAMS_HOSTS = ["teams.microsoft.com", "teams.live.com", "teams.cloud.microsoft", "teams.microsoft.us"];

/**
 * 认一条 Teams 会议链接。认得 ⇒ 规范化后的 https 地址；不认得 ⇒ null。
 * 只收 Teams 自己的主机名（含子域），必须是 https。这条地址会在 host 的浏览器里被打开，所以别的站点一律不收。
 * 粘贴进来的文字前后常带别的字（邀请邮件的一整段）：取其中第一条认得的地址。
 */
export function teamsMeetingUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > MEETBOT_URL_MAX_CHARS * 4) return null;
  // 地址到空白、引号、尖括号、右括号、中日文的标点与全角字符为止（「…链接。」里的句号不属于地址）
  for (const m of text.matchAll(/https:\/\/[^\s<>"')\u3000-\u303f\uff00-\uffef]+/gi)) {
    const candidate = m[0].replace(/[.,;:!?]+$/, "");
    if (candidate.length > MEETBOT_URL_MAX_CHARS) continue;
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) continue;
    const host = url.hostname.toLowerCase();
    if (!TEAMS_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) continue;
    // 会议链接的三种路径：`/l/meetup-join/…`、`/meet/<数字>`、`/v2/?meetingjoin=…`（及个人版的 `/meet/…`）
    const path = url.pathname.toLowerCase();
    if (!(path.startsWith("/l/meetup-join/") || path.startsWith("/meet/") || path.startsWith("/v2/") || path === "/dl/launcher/launcher.html")) continue;
    return url.toString(); // hash 原样留着：个人版的入会参数在 hash 里
  }
  return null;
}

/** 发言条的一条。`name` 读不到时是 null（只显示内容）。 */
export interface MeetBotCaption {
  name: string | null;
  text: string;
}
