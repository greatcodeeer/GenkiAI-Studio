/**
 * Composer 提交闸门 —— web / iOS 共用的纯谓词，保证两端"能不能发"完全同一口径。
 *
 * 拆成两个谓词是有意的，别合并：
 * - `composerHasDraft`：用户手里有没有待发内容。它决定**按钮形态**（例如 mobile 在
 *   AI 回合中无草稿时把发送位换成「停止」）。
 * - `composerCanSend`：此刻能不能真的提交。它在 hasDraft 基础上再扣掉"附件正在上传"。
 *
 * 若把 uploading 折进 hasDraft，AI 回合中一边上传就会把「发送」换成「停止」，
 * 误触直接打断回合——这是拆分的正当理由（T8）。
 */

import type { ProjectInfo, Team, TeamMemberLite } from "./types.js";

export interface ComposerDraft {
  /** 输入框原文（内部自行 trim，调用方不必先处理） */
  text: string;
  /** 已经拿到 ref、可随消息一起发出的附件数量 */
  attachmentCount: number;
  /** 是否有附件正在上传（尚未拿到 ref） */
  uploading: boolean;
}

/**
 * 开会键（以及声纹录音）此刻要不要禁用（T37，用户 2026-07-30 拍板"两种都算"：AI 在跑 或 会议流水线在处理）。
 *
 * **两端必须同源**：各端各写一份 `busy || meetingBusy` 就是下一个"改一处漏两处"——T36 的分割线刚踩过一次。
 *
 * 口径刻意钉在 `turn.activity !== "idle"`（= 发送键变成「停止」的那个状态，也是问用户时
 * 摆在选项里的那个定义），**不用** `engineBusyOrQueued`：后者把"已接单在等锁"也算忙。
 * 要改口径就改这里一处，并同步改问过用户的那句话。附件键不读这里，见 {@link composerAttachLocked}。
 */
export function composerInputsLocked(s: { turnActivity: string; meetingStage: string }): boolean {
  return s.turnActivity !== "idle" || s.meetingStage !== "idle";
}

/**
 * 附件键（以及它背后的全部上传入口）此刻要不要禁用 —— T337（Ethan 2026-10-31「在 chat busy 状态下是可以发送消息的，
 * 也就是进入队列或『调整』……让附件也被支持」）。**只看会议流水线，不看回合忙**：回合在跑时发出的话会排队或并入当前轮，
 * 服务端两条路都把 `meta.attachments` 带给 AI（持有的消息原样物化；并入走 `formatChatTranscriptLine`），所以附件跟文字一样能发。
 * 会议流水线在处理时仍锁（T37 那一半，本项不动）。联网三柱态 / 没选项目 / 上传未完成锁发送，各端照旧另算。
 */
export function composerAttachLocked(s: { meetingStage: string }): boolean {
  return s.meetingStage !== "idle";
}

/** 有没有待发内容（文本或已传好的附件）。不考虑上传状态。 */
export function composerHasDraft(d: Pick<ComposerDraft, "text" | "attachmentCount">): boolean {
  return d.text.trim().length > 0 || d.attachmentCount > 0;
}

/**
 * 此刻能否提交。上传中一律 false —— 附件 ref 还没拿到就发出去，这条消息会漏掉
 * 正在传的附件，用户却以为发成功了。
 */
export function composerCanSend(d: ComposerDraft): boolean {
  return composerHasDraft(d) && !d.uploading;
}

/**
 * T145 · 发送按钮此刻的形态 —— **两端共用的唯一口径**，各端只负责渲染。
 *
 * 根因是一条朴素的缺口：发送按钮此前的可用性输入只有 `composerCanSend()`
 * （= 草稿 + 附件上传），**压根不含"项目数据在不在路上"**。于是右侧面板转菊花的那段时间里，
 * 按钮既不转、也照常可点。而"面板在等数据"早就有共享事实源（`projectDataPending`），
 * 两端四个面板都在读它 —— 缺的从来只是接线。
 *
 * `dataPending` 由调用方传入（就是 `useActiveProjectStore(projectDataPending)` 的值）：
 * 这里保持纯函数、不 import store，既避免环，也让它可被直接喂夹具驱动。
 *
 * 语义（Ethan 2026-08-21 拍板）：等数据时**转且禁用**。2026-09-08 起这朵菊花**高于停止键**：
 * 「回合中且无草稿」的停止键那一支吃的是本函数的 `loading` 输出（`composerShowsStop`），
 * 数据在路上时先画菊花、数据到了才轮到停止键（旧口径「停止键不走这里」已作废，见 composerShowsStop）。
 *
 * `connBusy`（2026-08-28 Meng：syncing/断线不再全屏盖）：连接层在忙（同步中 / 重连中，
 * 值来自 `useOverlayState().connBusy`，判据同源于遮罩）→ 发送键 disabled 且换**三柱同步
 * 动画**（`conn:true`，与 dataPending 的菊花是两种图形：一个说"连接在路上"，一个说
 * "数据在路上"）。连接位优先于 dataPending：连接没证实时快照必然也没到，先说根因。
 * 刻意**必填**不给缺省 —— 选填等于允许某个调用方悄悄拿不到这一格（T186 刚为同型付过账）。
 *
 * `memoryDegraded`（2026-09-08 Ethan：记忆不可达不要往 chat 里写字）：当前房是 Assistant 房且其
 * `runtime.memoryUnreachable` 为真 → `degraded:true`：发送位画**同一只菊花、换橙色**，作为「这一轮不读写
 * 长期记忆」的指示；**不禁用、不改 disabled**（有草稿照发，轮照常跑）。它只在既没有连接位也没有数据位
 * 时露出（conn / dataPending 优先说根因）；停止键那一支仍在此之前。同样必填，理由同上。
 */
export function composerSendState(d: ComposerDraft & { dataPending: boolean; connBusy: boolean; memoryDegraded: boolean }): { loading: boolean; disabled: boolean; conn: boolean; degraded: boolean } {
  if (d.connBusy) return { loading: false, disabled: true, conn: true, degraded: false };
  if (d.dataPending) return { loading: true, disabled: true, conn: false, degraded: false };
  return { loading: false, disabled: !composerCanSend(d), conn: false, degraded: d.memoryDegraded };
}

/**
 * 发送位此刻是不是整颗「停止键」—— 两端 SendButton 共用的唯一口径（七调 Meng）。
 *
 * 停止键优先于 `composerSendState` 的**禁用**（有草稿不可发之类），但让位给两样东西：
 * `connBusy` 与 `loading`（后者 2026-09-08 起，见下）。先说 `connBusy`：重连/同步窗口里
 * ① 停止指令走 WS 根本发不出去，按了也是假响应；② `turn.activity` 还是切出前的旧读数
 * （iOS 回前台 / web 久置重连时服务端快照未到），拿旧忙态画停止键是在撒谎。
 * 这窗口显示三柱（conn）先说根因"连接在路上"；快照到了 connBusy 落下，回合真在跑
 * 停止键自然回来。
 *
 * `loading`（2026-09-08 Ethan 报 bug：打开 / 切换项目时**加载态被 busy 盖掉**——面板还在等数据，
 * 发送位却已是停止键，人以为"网络正常只是 AI 在忙"，其实数据根本没到）：**加载态高于 busy**。
 * 这一格就是 `composerSendState(...).loading`（dataPending 的判定仍只在那一个函数里，这里不再碰
 * dataPending 本身——T145 R2「拿 dataPending 做决定的导出函数恰好一个」不破）：数据在路上时不显示
 * 停止键，让位给那朵菊花；快照到了 loading 落下，回合真在跑停止键自然回来。这推翻了 2026-08-21 那句
 * "加载态的禁用不许波及停止键"——当时护的是"面板转菊花那几百毫秒里跑飞的回合停不掉"，但那几百毫秒里
 * turn 读数本来就是切出前的旧值，停止指令打到的也未必是本页的轮；Ethan 拍板以"看得懂当前状态"优先。
 * 三者次序：conn > loading > 停止键。
 */
export function composerShowsStop(d: { turnBusy: boolean; hasDraft: boolean; connBusy: boolean; loading: boolean }): boolean {
  return d.turnBusy && !d.hasDraft && !d.connBusy && !d.loading;
}

// ─── 「loading 窗口」的三条同源判据（2026-09-09，Ethan）──────────────────────────
//
// 「loading」= 发送位不是一颗可按的键，而在转（三柱联网 / 数据菊花）的那一段：
// `connBusy`（连接层在同步 / 重连）或 `dataPending`（项目快照在路上）。这一段里
// **`turn.activity` 是切出前的旧读数**（`composerShowsStop` 的注释里已经为此付过一次账），
// 所以任何拿"忙不忙"去否决用户操作的判断，在这一段里都不该算数。
// 三条判据写在同一处、共用同一个 `composerSyncing`，就是不让它们日后各漂各的。

/** 发送位此刻在转吗（联网中 / 数据在路上）。两端唯一口径。 */
export function composerSyncing(d: { connBusy: boolean; dataPending: boolean }): boolean {
  return d.connBusy || d.dataPending;
}

/** iOS「按住说话」有两个入口，同一个录音器（2026-10-20 Ethan「都要显示出来」+「也需要保留按住说话」）：
 *  ① 输入框卡第二行那颗可见的话筒键 —— 只看两件事：上一次口述还没收尾（transcribing）、麦克风被通话 / 会议录音占着（microphoneBusy）。
 *     有字（结果按追加）与键盘在不在都不是条件：那两条挡的是热区吞掉文本选择与「键盘一弹人已经选了打字」，键没有这两个问题。
 *  Local recording needs no server capabilities, connection, or project snapshot. */
export function composerHoldKey(d: { transcribing: boolean; microphoneBusy: boolean }): boolean {
  return !d.transcribing && !d.microphoneBusy;
}

/** ② 盖在**空**输入框上的长按热区（2026-09-09 起）—— 在 ① 的两条之上再加两条：有字不成立（文本选择要还给系统），
 *  键盘弹着不成立（2026-09-09 Ethan「在键盘弹出来的情况下就不要激活按住语音了」：那一下长按多半是想选词 / 挪光标）。
 *  Keep the keyboard's text-selection gesture and other microphone sessions intact. */
export function composerHoldToTalk(d: { hasText: boolean; transcribing: boolean; keyboardUp: boolean; microphoneBusy: boolean }): boolean {
  return !d.hasText && !d.keyboardUp && composerHoldKey(d);
}

/**
 * 这台主机此刻做不了口述时的那句话 —— **preflight 与失败兜底共用同一份措辞**。
 *
 * 为什么不写"这个 Space 还没更新"：2026-09-09 实测，Space 主机已经更新到带 `/voice/dictate` 的产物，
 * 挡住口述的是**它前面那台 relay**（白名单里有 `voice/secret|budget`、没有 `voice/transcribe`，
 * 主机的口述探针因此每分钟吃一条 404）。对用户而言这两种都只是"这个 Space 现在转不了写"，
 * 而把原因说成"没更新"在今天这一种里就是假话。
 */
export const DICTATION_UNAVAILABLE_TEXT = "Dictation isn't available on this Space yet.";

/**
 * 口述失败时给人看的那句话（2026-09-09，Ethan 在 Space 上实撞）。
 *
 * 起因：老一代 Space 主机上根本没有 `/voice/dictate`，这一发必 404，而**老主机项目/席位子路由的
 * 404 兜底措辞是 "Project does not exist"** —— 人在 Space 上按住说话，收到的是"项目不存在"，
 * 与真实原因（这台主机比你的 App 老）毫无关系，第一反应是去找项目哪儿丢了。
 *
 * 改口必须**两条同时成立**：① 这一发是 404；② 这台主机没有宣告 `capabilities.dictation`。
 * 只看 404 不够 —— 项目真的不存在（例如换 Space 后拿着上一台的项目 id）同样是 404，那时
 * 服务端那句才是对的，改口就成了另一种骗人。反过来，只看能力位也不够：能力位是**旧读数**
 * 时（冷启动还没连上）本来就允许照打，成功了就不该有任何提示。
 */
export function dictationFailureText(d: { status?: number; message: string; dictationCapable: boolean }): string {
  if (d.status === 404 && !d.dictationCapable) return DICTATION_UNAVAILABLE_TEXT;
  return d.message;
}

/**
 * 这一次长按该不该真的起录（2026-09-09 Ethan：「在 space 中按住说话之后报错」）。
 *
 * 主机**明说**做不了口述（`capabilities.dictation === false`，它自己每分钟探一次）时，录十秒、
 * 上传、再回一句错误是纯粹的浪费 —— 当场说一句就够。三态里只有 `false` 拦：`undefined` 是
 * "还不知道"（老服务端 / 冷启动还没连上），那时照常允许，本地录音本来就不需要服务端点头。
 */
export function dictationPreflightBlocked(dictation: boolean | undefined): boolean {
  return dictation === false;
}

/**
 * loading 窗口里 ask 卡要不要整个藏起来（两端；Ethan 2026-09-09）。
 *
 * 理由是它会**骗人**：同步没走完时手上这张卡很可能是已经被回答过的旧卡（答案还在路上 / 快照还没到），
 * 而 iOS 上弹卡时输入区整个收掉（`asksVisible ⇒ st.fillGone`），发送位那朵菊花连露脸的机会都没有 ——
 * 人看到的是"一张点不动的卡 + 什么都没发生"，自然以为卡死了。同步结束卡自己会以正确的状态回来。
 */
export function askCardsHidden(d: { connBusy: boolean; dataPending: boolean }): boolean {
  return composerSyncing(d);
}

// ─── 项目成员（@ 候选的事实源）───────────────────────────────────────────────

/**
 * 项目可见的人类成员（去重、保序）——消息内 @ 提及高亮的名字来源。项目挂了 team 就取那些 team 的成员并集，否则回落当前 team，
 * **再并上 admin 组成员**。
 *
 * 为什么必须单独并 admin 组（review #1 major，初版漏了）：服务端的权威可见性是
 * `usersForProject` = **开放团队成员 ∪ admin 组成员**，而 admin 组**永远不会写进
 * `team_projects`**（建项目时只对非 admin 组 `addTeamProject`）——于是
 * `project.teamIds` 里永远没有它。只按 teamIds 取，owner/admin 就会从 @ 候选、
 * 头像叠堆和「这屋里有几个人」的计数里整个消失：一个单人开放团队 + owner 的项目
 * 会被算成 1 人而默认进机器人态，实际上房里是两个人。
 *
 * 能力边界（如实说明，不是遗漏）：普通成员（不在 admin 组）根本收不到 admin 组的
 * teams 帧（`assembleTeams`：owner 收全部组、其余人只收所属组），所以在他们的客户端
 * 上这里仍然并不进 admin 成员。要彻底对齐需要服务端按项目下发可见成员名单——那是
 * 协议面改动，另议。
 */
export function projectMembers(project: ProjectInfo | undefined, teams: readonly Team[], activeTeamId: string | null): TeamMemberLite[] {
  const activeTeam = teams.find((team) => team.id === activeTeamId);
  const scoped = project?.teamIds.length ? teams.filter((team) => project.teamIds.includes(team.id)) : activeTeam ? [activeTeam] : [];
  // 项目团队成员在前（更相关），admin 组补在后；按 team id 去重防 activeTeam 就是 admin 组时重复遍历
  const seenTeams = new Set<string>();
  const ordered: Team[] = [];
  for (const team of [...scoped, ...teams.filter((team) => team.isAdmin)]) {
    if (seenTeams.has(team.id)) continue;
    seenTeams.add(team.id);
    ordered.push(team);
  }
  const seen = new Set<string>();
  const out: TeamMemberLite[] = [];
  for (const team of ordered) {
    for (const m of team.members ?? []) {
      if (!m.name?.trim() || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m);
    }
  }
  return out;
}

export const AI_MENTION_NAME = "GenkiAI";

/**
 * mention 名字允许出现的字符类 —— 渲染侧判「名字后面还有没有粘着字符」用。
 * 2026-09-17 起输入侧不再有「@ 人物」（Composer 的 `@` 改成 Auto-Input 预设词语，见 `auto-input.ts`），
 * 从前与它共用字符类的 `MENTION_TOKEN` / `mentionCandidateNames` 随之退役；这里只剩渲染侧这一个用户。
 */
const MENTION_CHAR_CLASS = "[\\w一-龥·-]";
const MENTION_CHAR = new RegExp(MENTION_CHAR_CLASS);

/**
 * 渲染侧的 @ 名单：GenkiAI 恒在首位，其后是去重（不分大小写）的成员名。
 * 历史消息与服务端补 @ 产生的 `@GenkiAI` / 手工敲出的 `@Ethan Meng` 仍按这份名单高亮；
 * 输入框已不再帮忙补人名（2026-09-17，见 `auto-input.ts`）。
 */
export function uniqueMentionNames(names: readonly string[]): string[] {
  const seen = new Set([AI_MENTION_NAME.toLowerCase()]);
  const members = names
    .map((name) => name.trim())
    .filter((name) => {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return [AI_MENTION_NAME, ...members];
}

export interface MentionPart {
  text: string;
  /** 命中真实成员（或 GenkiAI）才为 true；渲染侧据此决定要不要加蓝。 */
  mention: boolean;
}

/**
 * 把一段文本切成「普通文本 / 真实 @提及」片段。
 *
 * 取代原先两端各自的 `text.split(/(@[\w一-龥·-]+)/g)` —— 那个正则谁都不认，**只要有个 `@`
 * 后面跟着字母就加蓝**，于是邮箱 `someone@gmail.com` 里的 `@gmail` 被当成提及（用户实测报的）。
 *
 * 两道判据缺一不可：
 *  1. **`@` 前必须是行首或空白** —— 邮箱的 `@` 前面是用户名字符，这一条就把它挡在门外
 *     （与输入侧 Auto-Input 的 `AUTO_INPUT_TOKEN` 同一条边界）；
 *  2. **名字必须命中 `names`** —— 真有这个人（或 GenkiAI）才算，纯正则匹配到的野 `@` 一律普通文本。
 *
 * 另外两个细节：
 *  · **长名优先**：`@Ethan` 不能抢在 `@Ethan Meng` 前面命中，否则后半截被留成普通文本；
 *  · **后置边界**：名字后面不能紧跟名字字符，否则 `@EthanX`（无此人）会被切成 `@Ethan` + `X`。
 *
 * 大小写不敏感（与候选去重、与旧的 `/^@genkiai(ai)?$/i` 判定一致），但**片段取原文**，
 * 用户打 `@genkiai` 就照原样显示。
 */
export function splitMentions(text: string, names: readonly string[]): MentionPart[] {
  if (!text) return [];
  const sorted = names.filter((n) => !!n?.trim()).sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return [{ text, mention: false }];
  const lower = text.toLowerCase();
  const out: MentionPart[] = [];
  let buf = "";
  let i = 0;
  while (i < text.length) {
    const prev = i > 0 ? text[i - 1] : undefined;
    if (text[i] === "@" && (prev === undefined || /\s/.test(prev))) {
      const hit = sorted.find((name) => {
        const end = i + 1 + name.length;
        if (lower.slice(i + 1, end) !== name.toLowerCase()) return false;
        const next = text[end];
        return next === undefined || !MENTION_CHAR.test(next);
      });
      if (hit) {
        if (buf) {
          out.push({ text: buf, mention: false });
          buf = "";
        }
        out.push({ text: text.slice(i, i + 1 + hit.length), mention: true });
        i += 1 + hit.length;
        continue;
      }
    }
    buf += text[i];
    i += 1;
  }
  if (buf) out.push({ text: buf, mention: false });
  return out;
}

/** 该片段指的是助手自己吗（渲染侧给 GenkiAI 用不同颜色）。 */
export function isAiMention(part: string): boolean {
  return part.replace(/^@/, "").toLowerCase() === AI_MENTION_NAME.toLowerCase();
}
