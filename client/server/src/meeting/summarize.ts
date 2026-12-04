/**
 * 会议对话 → 调整方案（两轮，都跑 **dev 模型**：`StudioConfig.model` / `effort`）。
 *
 *  轮 1（抽取）：把会议对话读成一份纪要，抽出**散点的**调整方案，逐条判 feature / bug。
 *  轮 2（归纳）：拿用户勾中的那些散点，**按功能合并**成可入队的条目（title + 细节）。
 *
 * 两轮都要求"只输出一个 JSON 对象"，且解析是**宽容**的（允许 ```json 围栏、允许前后废话）——
 * 一次性 CLI 调用拿不到 tool-use 约束，只能在解析侧兜住。解析不出 → 抛错，由流水线
 * 落成 failed 并在聊天里说明，绝不静默当成"没有调整方案"。
 *
 * 模型路由按活目录给的 provider（`oneShotRoute`）：Codex 模型走 `codex exec`（终稿用 `--output-last-message` 落文件，
 * 它的 stdout 混着会话预告，正则捞终稿必然脆），Claude / 自建端点走 `claude -p`（stdout 即终稿），
 * Gemini 模型改跑出厂缺省 Dev 模型（一次性调用只起 `claude -p` / `codex exec`，Gemini 只在席位里经 Antigravity CLI 跑）。传输（自建端点的 env、平台额度的网关 env / Codex 覆盖参数 / key）
 * 按真正跑的那个模型由 `oneShotTransport` 给，与异常分诊同一份。
 * 两种 argv 形状都在 2026-07-30 实测跑通过。
 */
import { killTenant, tenantSpawn, type TenantCtx } from "../engine/exec.js";
import { seatMachinePath } from "../engine/seat-files.js";
import { unitFsFor } from "../units/fs.js";
import type { QueueItemType, UserLang } from "@genkiai-studio/shared/types";
import { checkQueueDetails, checkQueueTitle } from "@genkiai-studio/shared/limits";
import { createLogger } from "../log.js";
import { languageName } from "../chat/lang.js";
import { guardChildStdin } from "../child-stdin.js";
import { apiErrorInOutput, withTransientRetry } from "./transient.js";
import { oneShotClaudeArgs, oneShotCodexEffortArgs, oneShotLastMessageFile, oneShotRoute, oneShotTransport } from "../anomaly-triage.js";

const log = createLogger("meeting-sum");

/** 一轮总结的超时。会议纪要可能上万字，xhigh 档的 opus 想久一点是正常的。 */
const ROUND_TIMEOUT_MS = 8 * 60 * 1000;
/** 进 prompt 的会议对话上限（字符）。90 分钟中文会议大致 3-4 万字，留足 + 尾部优先。 */
const DIALOGUE_CAP = 60_000;

export interface MeetingItem {
  type: QueueItemType;
  title: string;
  detail: string;
}

export interface MeetingSummary {
  /** 会议纪要散文（给人看，落进聊天） */
  minutes: string;
  items: MeetingItem[];
}

/** 一次性 CLI 调用：prompt 走 stdin，返回终稿全文。 */
async function runOneShot(ctx: TenantCtx, prompt: string, devModel: string, devEffort: string, cwd: string | null, portTag: number): Promise<string> {
  // CLI by the model's catalog provider; a Gemini Dev model runs on the release default Dev model (`oneShotRoute`).
  const { model, effort, cli } = oneShotRoute(devModel, devEffort);
  const isCodex = cli === "codex";
  const transport = oneShotTransport(model, cli);
  // 2026-09-24 uid 隔离（决议 31 ⑦）：codex 以负载单元身份写 last-message ⇒ 落该单元的 TMPDIR（关着 = 平台 tmpdir()），读 / 删经 unitFsFor
  const lastMessageFile = isCodex ? oneShotLastMessageFile(ctx, "meeting") : null;
  const bin = isCodex ? "codex" : "claude";
  const args = isCodex
    ? [
        "exec",
        "-m", model,
        ...oneShotCodexEffortArgs(effort),
        ...transport.codexArgs,
        "--skip-git-repo-check",
        // 不留会话文件 + 只读沙箱：这一轮纯文本归纳，不该有任何写盘/执行能力
        "--ephemeral",
        "-s", "read-only",
        // 5-2 · 路径实参交工作机上的机器路径（读 / 删仍按 Studio 视角的路径经 unitFsFor）
        "-o", seatMachinePath(ctx, lastMessageFile!),
        "-",
      ]
    // R8-T3-1 · 不吃席位写得到的 settings 源；无内置工具、不落会话文件，见 oneShotClaudeArgs
    : oneShotClaudeArgs(model, effort);
  // last-message 文件每条出口都删：成功 / 非零退出 / 超时 / error 走 promise 的 finally；超时后晚到的 close 再删一次（被杀前可能刚写下）。
  // 起不来（tenantSpawn 抛）时 codex 没跑过，没有文件。
  const removeLastMessage = async (): Promise<void> => {
    if (lastMessageFile) await unitFsFor(lastMessageFile).rm(lastMessageFile, { force: true }).catch(() => undefined);
  };

  // W2：走执行缝；W7：oneshot 同样带租户身份；1-1 起经接入端起（起不来在这里抛，与从前 error 支同一个结局）
  const child = await tenantSpawn(ctx, bin, args, {
    cwd: cwd ?? undefined,
    stdio: ["pipe", "pipe", "pipe"],
    // 自有进程组：超时可以整树收割，且绝不波及网关自身的进程组（本仓明令禁止组杀共享组）
    detached: true,
    env: { ...process.env, CLAUDECODE: undefined, DISABLE_AUTOUPDATER: "1", GENKIAI_STUDIO_PORT: String(portTag), ...transport.env }, // DISABLE_AUTOUPDATER：R8-SC-2，见 cli-session
  }, transport.seatSecrets);
  return new Promise<string>((resolvePromise, reject) => {
    // 超时路径会 SIGKILL 整个进程组，而 prompt（整场会议记录）那次写往往还在半路 ⇒ 异步
    // EPIPE。失败语义已由下面的 timer/close/error 覆盖，这里只挡住它外溢成进程级异常。
    guardChildStdin(child, { bin });
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // T191 · 杀手侧留痕（组信号，pids 带根 pid）；以谁的身份发由接入端定
      killTenant(child, "SIGKILL", { source: "meeting_summarize_timeout", reason: `${bin} summarizer timed out after ${Math.round(ROUND_TIMEOUT_MS / 1000)}s`, pgids: child.pid ? [child.pid] : [], projectId: ctx.projectId ?? null });
      reject(new Error(`the ${bin} summarizer timed out after ${Math.round(ROUND_TIMEOUT_MS / 1000)}s`));
    }, ROUND_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      if (err.length > 8_000) err = err.slice(-8_000); // 只留尾巴做诊断
    });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", async (code) => {
      if (settled) {
        await removeLastMessage();
        return;
      }
      settled = true;
      clearTimeout(timer);
      let text = out;
      if (lastMessageFile) text = await unitFsFor(lastMessageFile).readFile(lastMessageFile, "utf-8").catch(() => "");
      if (code !== 0 && !text.trim()) {
        reject(new Error(`${bin} exited with ${code}${err.trim() ? `: ${err.trim().slice(-400)}` : ""}`));
        return;
      }
      // **上游 API 错误不是"模型答案"**（2026-07-30 事故的根因①）：`claude`/`codex` 会把
      // `API Error: 529 Overloaded …` 打到 **stdout**，退出码也可能是 0。此前这段文本被原样
      // 当成终稿往下传，`extractJson` 找不到 JSON 便报「could not parse JSON out of the model
      // output」—— 一次上游过载被伪装成"模型输出格式不对"，把人引向完全错误的方向，
      // 而且因为不认得它是瞬时故障，外层也不会重试。
      const apiErr = apiErrorInOutput(text);
      if (apiErr) {
        reject(new Error(`the ${bin} CLI reported an upstream error: ${apiErr}`));
        return;
      }
      resolvePromise(text);
    });
    child.stdin.write(prompt);
    child.stdin.end();
  }).finally(removeLastMessage);
}

/**
 * 从模型输出里抠出那个 JSON 对象。
 * 宽容顺序：整体 parse → ```json 围栏 → 第一个 `{` 到最后一个 `}`。
 */
function extractJson(raw: string): unknown {
  const text = raw.trim();
  if (!text) throw new Error("the model returned nothing");
  const attempts: string[] = [text];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text);
  if (fenced?.[1]) attempts.push(fenced[1]);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) attempts.push(text.slice(first, last + 1));
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  throw new Error(`could not parse JSON out of the model output: ${text.slice(0, 300)}`);
}

/** Exported so the existing meeting-flow smoke can exercise the exact model-output coercion boundary. */
export function coerceItems(value: unknown): MeetingItem[] {
  const raw = (value as { items?: unknown })?.items;
  if (!Array.isArray(raw)) return [];
  const items: MeetingItem[] = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== "object") continue;
    const o = entry as { type?: unknown; title?: unknown; detail?: unknown };
    // 标题**压成单行**（自查补的，与 review #1 major 同一族）：标题会成为 ask 选项的 label，
    // 而选中项是按**行首序号**解析的 —— 一个多行标题的第二行只要以数字开头，就会被当成
    // "又勾了一项"，凭空归档用户没选的条目。模型偶尔会在 title 里塞换行，这里就地掐掉。
    const title = checkQueueTitle(typeof o.title === "string" ? o.title : "");
    const detail = checkQueueDetails(typeof o.detail === "string" ? o.detail : "");
    if (!title.ok) throw new Error(`meeting item ${index + 1}: ${title.message}`);
    if (!detail.ok) throw new Error(`meeting item ${index + 1}: ${detail.message}`);
    if (!title.value) continue;
    items.push({
      type: o.type === "bug" ? "bug" : "feature",
      title: title.value,
      detail: detail.value,
    });
  }
  return items;
}

/** 超长对话保尾部：会议里"最后定下来的"通常比开场寒暄重要。 */
function capDialogue(dialogue: string): string {
  if (dialogue.length <= DIALOGUE_CAP) return dialogue;
  return `…（前段因长度截断）\n${dialogue.slice(-DIALOGUE_CAP)}`;
}

/**
 * 输出语言的**显式**指令（按提交者账号语言，与全站 `submitterDirective` 同一条口径）。
 *
 * 初版写的是「用会议本身的语言」—— 靠模型推断，**实测不稳**：同一套 prompt 喂一段纯英文
 * 会议对话，一次给英文条目、一次整份给成了日文（2026-07-30 实测）。这种东西一旦飘，
 * 英语团队会拿到一队看不懂的 Feature —— 而且没有任何报错。
 *
 * 改成钉死语言，理由也不只是"稳"：纪要与条目是**给提交者读、由他勾选确认**的，
 * 用他账号的语言正是全站既有约定（引擎/助手回复都按这条走）。
 * 标识符/路径/引号里的 UI 字串明确要求原样保留，避免把 `login page` 翻成别的再也搜不到。
 */
function langNote(lang: UserLang | undefined): string {
  const name = languageName(lang);
  return [
    `[Language directive] Write \`minutes\`, every \`title\` and every \`detail\` in ${name} — that is the reader's language.`,
    "Keep code identifiers, file paths, product names and quoted UI strings exactly as they appear in the transcript; do not translate those.",
  ].join(" ");
}

/** 轮 1：会议对话 → 纪要 + 散点调整方案。 */
export async function extractMeetingItems(opts: {
  dialogue: string;
  /** W7 租户身份（oneshot 进租户容器用） */
  projectId: string;
  projectName: string;
  model: string;
  effort: string;
  cwd: string | null;
  portTag: number;
  /** 读者（提交者）的账号语言 —— 输出语言按它钉死，见 `langNote` */
  lang: UserLang | undefined;
  /** 本场带上的已知说话人名字（T39 声纹）。非空时说话人**不再全是位置性字母** ——
   *  prompt 必须跟着改口，否则模型会把真名字也当成"A/B 那类占位"去处理。 */
  knownSpeakerNames?: readonly string[];
  /** 瞬时故障退避时的进度回调（让用户看到"在等上游恢复"而不是以为卡死） */
  onRetry?: (attempt: number, waitMs: number, message: string) => void;
}): Promise<MeetingSummary> {
  const known = opts.knownSpeakerNames ?? [];
  const prompt = [
    "You are reading the transcript of a product meeting for the project below. The transcript came from",
    "automatic speech recognition with speaker diarization, and wording may be imperfect.",
    ...(known.length > 0
      ? [
          // 带了声纹：这几个名字是**真身份**且跨段稳定，其余仍是位置性字母
          `These speakers were matched by voice and are real, stable identities across the whole transcript: ${known.join(", ")}.`,
          "Use their names when attributing decisions or requests. Any OTHER speaker label (letters like A/B/…)",
          "is positional, not an identity, and restarts in each part — do not assume A in part 2 is A in part 1.",
        ]
      : [
          "Speaker letters (A/B/…) are positional, not identities. If the transcript is split into parts,",
          "speaker letters restart in each part — do not assume A in part 2 is A in part 1.",
        ]),
    "",
    `Project: ${opts.projectName}`,
    "",
    "Do two things:",
    "  1. Write concise meeting minutes (what was discussed, what was decided, what is still open).",
    "  2. Extract every concrete change the team wants made — one entry per change, as granular as the",
    "     meeting actually was. Do NOT merge related changes yet; that is a later step. Skip pure chatter,",
    "     skip things explicitly rejected, and skip anything that is only a question with no decision.",
    "     Classify each as `bug` (something broken today) or `feature` (something new or an improvement).",
    "",
    langNote(opts.lang),
    "",
    "Reply with ONE JSON object and nothing else:",
    '{"minutes":"…","items":[{"type":"feature"|"bug","title":"…","detail":"…"}]}',
    "",
    "--- TRANSCRIPT ---",
    capDialogue(opts.dialogue),
  ].join("\n");

  // 瞬时故障（529/429/超时）自动重试：这一步失败会连带作废整场会议，而转写的钱已经花了
  const raw = await withTransientRetry(() => runOneShot({ projectId: opts.projectId }, prompt, opts.model, opts.effort, opts.cwd, opts.portTag), {
    label: "extract",
    onRetry: opts.onRetry,
  });
  const parsed = extractJson(raw) as { minutes?: unknown };
  const items = coerceItems(parsed);
  log.info("round 1 done", { items: items.length });
  return {
    minutes: typeof parsed.minutes === "string" ? parsed.minutes.trim() : "",
    items,
  };
}

/** 轮 2：勾中的散点 → 按功能合并后的入队条目。 */
export async function consolidateMeetingItems(opts: {
  picked: readonly MeetingItem[];
  minutes: string;
  /** W7 租户身份（oneshot 进租户容器用） */
  projectId: string;
  projectName: string;
  model: string;
  effort: string;
  cwd: string | null;
  portTag: number;
  /** 同上：输出语言按提交者账号语言钉死 */
  lang: UserLang | undefined;
  onRetry?: (attempt: number, waitMs: number, message: string) => void;
}): Promise<MeetingItem[]> {
  const prompt = [
    "These are the changes a teammate selected from a product meeting. Consolidate them into work items",
    "that can go straight onto a Feature/Bug board.",
    "",
    `Project: ${opts.projectName}`,
    "",
    "Rules:",
    "  - Group scattered entries that belong to the same feature or the same underlying defect into ONE item.",
    "  - Keep unrelated entries separate. Never drop a selected entry: every one must be represented somewhere.",
    "  - `title` is one short imperative line. `detail` must carry the specifics from the meeting (which screen,",
    "    which behaviour, any numbers or constraints stated) so someone can implement it without the recording.",
    "  - An item is `bug` only if it is fixing broken behaviour; otherwise `feature`.",
    "",
    langNote(opts.lang),
    "",
    "Reply with ONE JSON object and nothing else:",
    '{"items":[{"type":"feature"|"bug","title":"…","detail":"…"}]}',
    "",
    opts.minutes ? `--- MEETING MINUTES (context) ---\n${opts.minutes.slice(0, 8_000)}\n` : "",
    "--- SELECTED CHANGES ---",
    ...opts.picked.map((it, i) => `${i + 1}. [${it.type}] ${it.title}${it.detail ? `\n   ${it.detail}` : ""}`),
  ]
    .filter(Boolean)
    .join("\n");

  const raw = await withTransientRetry(() => runOneShot({ projectId: opts.projectId }, prompt, opts.model, opts.effort, opts.cwd, opts.portTag), {
    label: "consolidate",
    onRetry: opts.onRetry,
  });
  const items = coerceItems(extractJson(raw));
  log.info("round 2 done", { picked: opts.picked.length, items: items.length });
  return items;
}
