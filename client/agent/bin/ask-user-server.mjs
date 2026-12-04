/**
 * Stdio MCP server：GenkiAI Studio 的 ask/gate 回路；主项目额外注册异常 Bug 归档工具。
 * 由 Claude CLI 依 --mcp-config 拉起；env 携带会话身份与网关回调地址。
 * 移植自 GenkiAI src/mcp-server/ask-user-server.ts；server/tool 命名保持不变，
 * skills/ 里引用的 `mcp__genkiai-ask-user__ask_user` 原样可用。
 *
 * 传输用 node:http 而非 fetch：undici 的 headersTimeout/bodyTimeout 会在 300s
 * 掐断长轮询（人可能几小时后才点按钮），必须全零超时等待。
 *
 * T218 · `queue_items` 的 list **不是整库回吐**：默认只回非 archived 项（status=pending；要历史传
 * status=archived|all），最多 limit 条（默认 50、上限 200，超过钳住），响应带 total/matched/truncated，
 * 用 offset / nextOffset 翻页可集齐全员 id（reorder 的 strict 校验要求含 archived 在内全员到场）；
 * 每条省略 runLog、给 runLogCount + lastRun{at,phase,summary≤200}，detail≤500，error 保留；
 * verbose:true 只在带单条 itemId 时放行完整 runLog/detail。形状的唯一实现在 server/src/queue-list.ts。
 *
 * T321 · 担保凭据（vouch）：注册了带担保工具的阵容（对话席 / cron 席的主阵容、genkiai-staff）在**接 stdio 之前**向 Studio 领一次
 * `/internal/vouch/claim`（这时还没有任何模型轮），秘密只放在本进程的模块级变量里 —— 不进 env、不落盘、不进工具输出、不上 stderr。
 * `queue_items` create / edit、`cron_items` add / update、`staff_add_cron` / `staff_update_cron` 的请求体带上它（`vouch`），
 * Studio 只在它对得上、且本轮发起人就是归属到的那位时记 `authoredBy`（到点开他的云浏览器）。同一把 key 第二次领 ⇒ 两边都作废
 *（fail closed）：席位里遗留的后台进程拿着同一枚 GENKIAI_TURN_KEY 也领不到、用不上。领不到 ⇒ stderr 一行，工具照常、请求体不带 vouch。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import http from "node:http";
import { internalRequestOptions, seatTokenHeaders } from "./internal-url.mjs";
import { parseScheduleWriting } from "./cron-schedule.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
// **模型侧的第一道闸，必须与服务端那道同源**（review #1(B5) minor）：
// 上一版这里是硬编码的 `.max(10)`，而我在 `limits.ts` 的注释里声称"这个数字有两处消费者、
// 必须同源" —— 那是假的，两处各写各的字面量，改一处另一处不会跟着动。
import { checkQueueDetails, checkQueueTitle, MAX_ASK_QUESTIONS, QUEUE_FIELD_MAX } from "@genkiai-studio/shared/limits";

const SESSION_KEY = process.env["GENKIAI_SESSION_KEY"];
const INTERNAL_ASK_URL = process.env["GENKIAI_INTERNAL_ASK_URL"];
const IS_MAIN_PROJECT = process.env["GENKIAI_PROJECT_IS_MAIN"] === "1";
const IS_CHAT_SEAT = process.env["GENKIAI_CHAT_SEAT"] === "1";
// Scheduled seats share GENKIAI_CHAT_SEAT for queue access, but do not have Chat's context reader.
const HAS_CHAT_CONTEXT = process.env["GENKIAI_CHAT_CONTEXT"] === "1";
const HAS_ENGINE_CONTEXT = process.env["GENKIAI_ENGINE_CONTEXT"] === "1" && !IS_CHAT_SEAT;

const queueTitleSchema = z.string().min(1).superRefine((value, ctx) => {
  const result = checkQueueTitle(value);
  if (!result.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message });
});
const queueDetailsSchema = z.string().superRefine((value, ctx) => {
  const result = checkQueueDetails(value);
  if (!result.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message });
});

if (!SESSION_KEY) {
  process.stderr.write("ask-user-server: GENKIAI_SESSION_KEY env var is required\n");
  process.exit(1);
}
if (!INTERNAL_ASK_URL) {
  process.stderr.write("ask-user-server: GENKIAI_INTERNAL_ASK_URL env var is required\n");
  process.exit(1);
}

const IS_STAFF_TOOLS = process.env["GENKIAI_STAFF_TOOLS"] === "1";
// T237 · Aide 席位的记忆工具席（mcp-config-aide.json 的 `genkiai-memory` 条目）：同脚本、env 切阵容。
const IS_MEMORY_TOOLS = process.env["GENKIAI_MEMORY_TOOLS"] === "1";
/** 旁席（genkiai-staff / genkiai-memory）：不注册 ask_user / phase_gate / file_bug / queue_items / cron_items —— 那些在并行的 genkiai-ask-user 席上照常可用。 */
const IS_SIDE_SEAT = IS_STAFF_TOOLS || IS_MEMORY_TOOLS;

// ─── T321 · 担保凭据 ─────────────────────────────────────────────────────────
// 谁领：**只有注册了带担保工具的阵容** —— 对话席 / cron 席的主阵容（queue_items、cron_items，与它们同一道闸）与 genkiai-staff
//（staff_add_cron / staff_update_cron）。引擎席（主阵容、没有 GENKIAI_CHAT_SEAT）与 genkiai-memory 不领。Assistant 席里 genkiai-ask-user 与
// genkiai-staff 两个进程继承同一枚 GENKIAI_TURN_KEY（= seatKey）：要是两个都领，后领的那次把这把 key 当场作废，staff 的定时任务永远记不上担保。
const CLAIMS_VOUCH = (IS_CHAT_SEAT && !IS_SIDE_SEAT) || IS_STAFF_TOOLS;
// inspector 闸：同用户的任何进程给本进程发一记 SIGUSR1，Node 就在 127.0.0.1:9229 开 inspector，连上去即可读出模块变量里的秘密。
// Studio 拉起这台 server 时带 `--disable-sigusr1`（mcp-config.ts `askUserEntry`，Codex 席照搬同一份 argv；经 NODE_OPTIONS 给也算）。
// 旧版 Studio 渲染的 config、手工起的进程可能不带 —— 不退出（工具照常、担保照领），只在领秘密的阵容上说一行，让「这个进程没有闸」在 stderr 里看得见。
const SIGUSR1_GUARDED =
  process.execArgv.includes("--disable-sigusr1") || (process.env["NODE_OPTIONS"] ?? "").split(/\s+/).includes("--disable-sigusr1");
if (CLAIMS_VOUCH && !SIGUSR1_GUARDED) {
  process.stderr.write(
    "ask-user-server: started without --disable-sigusr1 — this process holds the vouch secret without the inspector guard (a SIGUSR1 from any same-user process opens the Node inspector)\n",
  );
}
const VOUCH_CLAIM_TIMEOUT_MS = 10_000;
const VOUCH_RETRY_DELAY_MS = 2_000;
/** 接 stdio 之前最多等领取这么久：领取最坏要 10 s + 2 s + 10 s，而 Codex 的 MCP 启动时限缺省 10 s —— 超过它整台 server 算没起来。
 *  没等到就先接上，领取接着跑；担保写在 `vouchField()` 里等它落定。 */
const VOUCH_CONNECT_WAIT_MS = 5_000;
/** 领到的秘密：**只在这里**。null ⇒ 没领 / 领不到（请求体不带 vouch）。 */
let vouchSecret = null;
/** 领取落定（成功或失败都 resolve、从不 reject；本身不携带秘密）。 */
const vouchReady = CLAIMS_VOUCH ? claimVouch() : Promise.resolve();

// ─── 等人的工具：调用方放弃了，卡照挂 ─────────────────────────────────────────
// 有的工具调用要等一个人点卡，可以等很久，而有的 CLI 给一次 MCP 工具调用定了时限（Antigravity CLI：3 分钟，到点发
// `notifications/cancelled`，模型看到的是一条超时错误）。这次调用被放弃时，背后那条 Studio 长轮询不动、卡照挂在屏上；
// 模型按提示用**同一个工具、同样的参数**再调一次，接到的是同一张卡，不开第二张。结果在没有调用挂着的空档里到了 ⇒ 留着，
// 交给下一次同参调用，恰一次（卡后面跟着的写 —— 归档 / 删除、发言、建项 —— 也因此只做一次）。
// - 哪些工具等人（本文件里凡是 Studio 那头会 `registerLocal` 一张卡再 await 的）：
//     ask_user、phase_gate（Studio 的 `isHumanWaitTool` 点名的头两个）；
//     queue_items 的 archive / delete（先过 `/internal/queue/confirm` 的确认卡；别的 action 不等人，不经这里）；
//     genkiai-staff 的 `STAFF_WAIT_TOOLS`：staff_create_project / staff_link_projects / staff_unlink_project（`isHumanWaitTool` 点名的
//     后三个）、staff_post_chat（房间里的人点卡才发）、staff_read_file（读敏感文件要主人的卡）。
//   别的工具当场回答，不包这一层。
// - 键 = 工具名 + 参数的规范 JSON（键排序）。一把键下可以有几张卡（见下一条）。
// - 只接**没有调用挂着**的那张（被放弃的）。还有调用挂着时又来一次同参调用 ⇒ 照旧另开一张卡：不放弃调用的 CLI（Claude / Codex）
//   走到的每一步都与没有这张表时相同。
// - 放弃怎么看见：MCP sdk 在收到那次请求的 `notifications/cancelled` 时让 handler 的 `extra.signal` abort。不发取消的调用方
//   在这里永远是「还挂着」，行为与从前相同。
// - 留哪些结果：人的决定都留，拒绝也是（「主人这次不同意」留给再调的那次，不再弹一张卡去问刚被拒的事）。不留的三种：Studio 撤回的卡
//   （文字以 `EXPIRED:` 开头：ask / gate 的 `answer`、staff 卡的 `message`；队列确认是 409 `confirmation_expired`）、网关错误、
//   传输错误 —— handler 用 `noAnswer()` 标出后两种与队列的撤回。有调用挂着 ⇒ 什么结果都原样交给它；没有 ⇒ 不留的就丢，再调开新卡。
//   ask_user / phase_gate 的错误结果从来不是人的回答（`errorIsAnswer` 缺省 false）。
// - 只在开它的那一轮里有效：本进程活过很多轮，上一轮留下的卡 / 结果不能被后面的轮接走（同样的问题隔一轮再问，问的是此刻的人）。
//   哪一轮由会话告诉：Gemini 席的会话每轮开头把 Studio 的轮号写进席位临时区的一份小文件（`GENKIAI_ASK_USER_TURN_FILE`，只在这台服务的
//   条目 env 里），轮里有等人的调用被放弃过 ⇒ 轮结束时清空它（server engine/gemini-session.ts）。每张卡记下开它那一刻的轮；每次等人的调用
//   进来、以及还有没人挂着的卡时每 2 秒，对一遍：轮变了 ⇒ 没人挂着的卡与留着的结果丢掉，还挂着的那条长轮询掐断（Studio 见连接断了就撤卡），
//   再调开新卡。没给这个变量（Claude / Codex 席：它们从不放弃调用，表里不会有没人挂着的卡）⇒ 轮恒为空串，这一条不起作用。
// - 有界：交出去就删；留着没人来取的结果最多 KEPT_ANSWERS_MAX 条，超了丢最早的。表只在本进程里（一只会话一只进程）。
// - 担保凭据不经这里：再调用的仍是本进程已经领到的那一枚。
const waitCards = new Map();
const keptAnswers = [];
/** handler 在哪张卡名下跑：`postAskNoTimeout` 凭它把在途请求记到卡上（轮变了要掐断的就是这些）。 */
const waitScope = new AsyncLocalStorage();
const TURN_FILE = process.env["GENKIAI_ASK_USER_TURN_FILE"] || null;
/** 这只席位此刻在跑的 Studio 轮（见上面「只在开它的那一轮里有效」）。没给文件 / 读不到 ⇒ ""。 */
function currentTurn() {
  if (!TURN_FILE) return "";
  try {
    return readFileSync(TURN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}
let staleSweep = null;
/** 丢掉不是 `turn` 这一轮开的、没人挂着的卡：留着的结果直接丢；还在等的掐断它的请求（handler 就停在那里，不再重试、不再往下做）。 */
function sweepStaleCards(turn) {
  for (const [key, cards] of [...waitCards]) {
    for (const card of cards) {
      if (card.attached > 0 || card.turn === turn) continue;
      card.dropped = true;
      for (const req of card.requests) req.destroy();
      dropWaitCard(key, card);
      process.stderr.write(`ask-user-server: dropped a ${card.settled ? "kept result" : "pending card"} of an earlier turn — a call in this turn opens a new card\n`);
    }
  }
}
/** 还有没人挂着的卡时每 2 秒对一遍轮（unref：不拖住进程）；没有了就停。 */
function armStaleSweep() {
  if (!TURN_FILE || staleSweep) return;
  staleSweep = setInterval(() => {
    sweepStaleCards(currentTurn());
    if (![...waitCards.values()].some((cards) => cards.some((c) => c.attached === 0))) {
      clearInterval(staleSweep);
      staleSweep = null;
    }
  }, 2000);
  staleSweep.unref();
}
const KEPT_ANSWERS_MAX = 16;
const ABANDONED = Symbol("abandoned");
const canonicalJson = (value) =>
  JSON.stringify(value, (_key, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
/** handler 标出「这不是人的决定」的结果（网关 / 传输错误、被撤回的确认）：同一个对象原样返回，回应的字节不变。 */
const notAnAnswer = new WeakSet();
const noAnswer = (result) => {
  notAnAnswer.add(result);
  return result;
};
const isHumanAnswer = (result, errorIsAnswer) =>
  !notAnAnswer.has(result) && (errorIsAnswer || result?.isError !== true) && !String(result?.content?.[0]?.text ?? "").startsWith("EXPIRED:");
function dropWaitCard(key, card) {
  const left = (waitCards.get(key) ?? []).filter((c) => c !== card);
  if (left.length) waitCards.set(key, left);
  else waitCards.delete(key);
  const at = keptAnswers.findIndex((k) => k.card === card);
  if (at >= 0) keptAnswers.splice(at, 1);
}
/**
 * `run(args, extra)` = 这个工具原来的 handler（发请求、等回答、拼结果，从不抛）。返回的 handler 见上面那段。
 * `errorIsAnswer`：`isError` 的结果也可能是人的决定（队列确认被全拒、主人拒了 staff 的卡）；`waits(args)`：这组参数会不会等人，
 * 不会 ⇒ 直接跑原 handler，不进表。
 */
function humanWait(tool, run, { errorIsAnswer = false, waits = null } = {}) {
  return async (args, extra) => {
    if (waits && !waits(args)) return run(args, extra);
    const key = `${tool}\n${canonicalJson(args ?? {})}`;
    const turn = currentTurn();
    sweepStaleCards(turn);
    let card = (waitCards.get(key) ?? []).find((c) => c.attached === 0);
    if (card?.settled) {
      dropWaitCard(key, card);
      return card.settled;
    }
    if (!card) {
      card = { attached: 0, settled: null, done: null, turn, requests: new Set(), dropped: false };
      const own = card;
      own.done = Promise.resolve(waitScope.run(own, () => run(args, extra))).then((result) => {
        if (own.dropped) return result;
        if (own.attached > 0 || !isHumanAnswer(result, errorIsAnswer)) dropWaitCard(key, own);
        else {
          own.settled = result;
          keptAnswers.push({ key, card: own });
          while (keptAnswers.length > KEPT_ANSWERS_MAX) dropWaitCard(keptAnswers[0].key, keptAnswers[0].card);
          armStaleSweep();
        }
        return result;
      });
      waitCards.set(key, [...(waitCards.get(key) ?? []), own]);
    }
    card.attached += 1;
    const signal = extra?.signal;
    if (!signal) return card.done;
    let onAbort = null;
    const abandoned = new Promise((resolve) => {
      onAbort = () => resolve(ABANDONED);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    const out = await Promise.race([card.done, abandoned]);
    signal.removeEventListener("abort", onAbort);
    if (out !== ABANDONED) return out;
    card.attached -= 1;
    armStaleSweep();
    process.stderr.write(`ask-user-server: the caller gave up on a ${tool} call — the card stays open; an identical call attaches to it\n`);
    return { isError: true, content: [{ type: "text", text: `${tool}: this call was cancelled by the caller; the card stays open` }] };
  };
}

const server = new McpServer({ name: IS_MEMORY_TOOLS ? "genkiai-memory" : IS_STAFF_TOOLS ? "genkiai-staff" : "genkiai-ask-user", version: "1.0.0" });
// 这只席位开哪几件工具由它的 CLI 管：Claude 用 `--disallowedTools`，Codex 用 `enabled_tools`。Antigravity CLI 没有这样的开关，Gemini 席的会话
// 把席位的工具名单写在这台服务的条目 env 里（`GENKIAI_ASK_USER_TOOLS`，逗号分隔）：名单之外的工具这里不注册，模型根本看不到。
// 没给这个变量（Claude / Codex 席）⇒ 照旧全部注册。
const ENABLED_TOOLS = (() => {
  const names = (process.env["GENKIAI_ASK_USER_TOOLS"] ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  return names.length ? new Set(names) : null;
})();
if (ENABLED_TOOLS) {
  const registerTool = server.registerTool.bind(server);
  server.registerTool = (name, ...rest) => (ENABLED_TOOLS.has(name) ? registerTool(name, ...rest) : undefined);
}

// T237 · recall / remember / forget（+ 2026-10-23 update_profile）—— 四件都经 Studio 的 `/internal/staff/memory`（seatKey 验身 → 席位令牌 →
// 平台记忆服务）。这里**没有**任何身份实参：命名空间由服务端从席位绑定，模型填了也不看。
if (IS_MEMORY_TOOLS) {
  const memoryCall = (tool) => async (args) => {
    const res = await postQueueWithRetry("/internal/staff/memory", {
      sessionKey: SESSION_KEY,
      seatKey: process.env["GENKIAI_STAFF_KEY"] ?? "",
      tool,
      args,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      /* keep raw */
    }
    const ok = res.status === 200 && parsed && parsed.ok === true;
    const text = parsed && typeof parsed.text === "string" ? parsed.text : parsed && typeof parsed.message === "string" ? parsed.message : res.text;
    return { isError: !ok, content: [{ type: "text", text: text || (ok ? "ok" : `memory gateway error ${res.status}`) }] };
  };
  server.registerTool(
    "recall",
    {
      title: "Recall this user's long-term memories",
      description:
        "Search your long-term memory of THIS user (facts they told you, past decisions, preferences, recent conversation lines). Use it whenever the user refers to something from before, asks 'do you remember', or when personal context would change your answer. Returns matching memories with ids; an empty result means nothing was stored, a tool error means the memory service is unreachable.",
      inputSchema: {
        query: z.string().min(1).max(2000).describe("What to look for — a natural-language query or an exact term (name, place, project)."),
        limit: z.number().int().min(1).max(20).optional().describe("Max memories to return (default 8)."),
      },
    },
    memoryCall("recall"),
  );
  server.registerTool(
    "remember",
    {
      title: "Store a durable fact about this user",
      description:
        "Write one durable, reusable fact into long-term memory (a preference, a name, a decision, a plan with an absolute date). Use it when the user tells you something they will expect you to know next time. Do not store trivia, greetings, or anything already stored. One fact per call.",
      inputSchema: {
        text: z.string().min(1).max(4000).describe("The fact, as one or two self-contained sentences with absolute dates (one line, at most 1000 characters; longer text is rejected — split it into separate facts)."),
      },
    },
    memoryCall("remember"),
  );
  server.registerTool(
    "forget",
    {
      title: "Delete memories about this user",
      description:
        "Delete stored memories by id (from a recall result) or by a substring query. Use it when the user asks you to forget something or corrects an outdated fact (forget the old one, then remember the new one).",
      inputSchema: {
        memoryId: z.string().min(1).max(64).optional().describe("Memory id from a recall result."),
        query: z.string().min(1).max(2000).optional().describe("Substring matched against stored facts; every match is deleted."),
      },
    },
    memoryCall("forget"),
  );
  // 2026-10-23 Ethan · Letta 式画像块：每轮消息前自动带的「长期记忆画像」由模型自己维护（append / replace / rewrite，乐观并发 baseVersion）
  server.registerTool(
    "update_profile",
    {
      title: "Edit the always-present profile of this user",
      description:
        "Edit the profile block that is injected at the start of every turn (the '长期记忆画像' section): one fact per line, '## ' group headings, each fact ending with its last-confirmed date (YYYY-MM-DD), 2000 characters max. Use it when the user tells you a durable fact about themselves (where they live, family, work, long-term preferences, important dates, how to address them) or corrects an existing line. op=append adds lines; op=replace swaps the exact current text `old` for `text`; op=rewrite replaces the whole block (only to condense). Returns the new block. If the result says the profile changed, re-read the next turn's profile section and retry.",
      inputSchema: {
        op: z.enum(["append", "replace", "rewrite"]).describe("append | replace | rewrite"),
        text: z.string().max(2000).optional().describe("Lines to add (append), the replacement text (replace; empty = delete that text), or the whole new block (rewrite)."),
        old: z.string().min(1).max(2000).optional().describe("replace only: the exact current text to replace (copy it from the profile section)."),
        baseVersion: z.number().int().min(0).optional().describe("Optional: the profile version you read this turn; the edit is refused if the profile changed since."),
      },
    },
    memoryCall("update_profile"),
  );
}

// T109 面A：staff 工具席（mcp-config 里的 `genkiai-staff` 条目，同脚本 env 切换）。
// 只注册 staff_* 四件 —— staff 的团队层写操作全部经 /internal/staff/tool 由服务端按
// staff 配置二次 ACL；这台席上不注册 ask_user/phase_gate/file_bug/queue_items/cron_items
//（ask_user 在并行的 genkiai-ask-user 席上照常可用）。
if (IS_STAFF_TOOLS) {
  // T321 · 这两件写定时任务：请求体带担保凭据（领到了才带），服务端凭它决定记不记 authoredBy
  const VOUCHED_STAFF_TOOLS = new Set(["staff_add_cron", "staff_update_cron"]);
  /** 会等人点卡的那几件（见文件上方「等人的工具」）：包 `humanWait`；其余当场回答，原样。 */
  const STAFF_WAIT_TOOLS = new Set(["staff_create_project", "staff_link_projects", "staff_unlink_project", "staff_post_chat", "staff_read_file"]);
  const staffCall = (tool) => (STAFF_WAIT_TOOLS.has(tool) ? humanWait(tool, staffRequest(tool), { errorIsAnswer: true }) : staffRequest(tool));
  const staffRequest = (tool) => async (args) => {
    const reqBody = {
      sessionKey: SESSION_KEY,
      seatKey: process.env["GENKIAI_STAFF_KEY"] ?? "",
      tool,
      args,
      ...(VOUCHED_STAFF_TOOLS.has(tool) ? await vouchField() : {}),
    };
    // staff_add_cron 与 cron_items add 同一条规矩：**只发一次**。Studio 已插入、回应丢在传输上时重发会再建一条启用中的任务
    //（hub.cronAdd 每次发新 id），所以传输错误原样告诉席位结果未知、先 staff_list_cron 找标题。其余工具幂等（队列项按标题查重、
    // update 重发同一份 patch、remove / archive 第二发顶多「没有这一项」），保留重试。
    let res;
    try {
      res = tool === "staff_add_cron" ? await postAskNoTimeout("/internal/staff/tool", JSON.stringify(reqBody)) : await postQueueWithRetry("/internal/staff/tool", reqBody);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (tool !== "staff_add_cron") return noAnswer({ isError: true, content: [{ type: "text", text: `${tool}: transport error (${why})` }] });
      const title = typeof args?.title === "string" ? args.title : "";
      return {
        isError: true,
        content: [{
          type: "text",
          text:
            `staff_add_cron: transport error (${why}). The outcome is unknown — Studio may have created the task before the connection dropped. ` +
            `Do not call staff_add_cron again yet: first call staff_list_cron and look for the title ${JSON.stringify(title)}; add it again only if it is not there.`,
        }],
      };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      /* keep raw */
    }
    const ok = res.status === 200 && parsed && parsed.ok === true;
    const message = parsed && typeof parsed.message === "string" ? parsed.message : res.text;
    const text = message || (ok ? "ok" : `gateway error ${res.status}`);
    // 两件定时任务写工具成功时在服务端消息之后补一句担保状态（`vouched` 缺省按 false 说）
    if (ok && VOUCHED_STAFF_TOOLS.has(tool)) return { isError: false, content: [{ type: "text", text: `${text}\n${staffVouchNote(tool, parsed.vouched === true)}` }] };
    // 200 之外是网关在说话，不是卡上的人（卡的结论 —— 同意、拒绝 —— 都是 200）
    return res.status === 200 ? { isError: !ok, content: [{ type: "text", text }] } : noAnswer({ isError: !ok, content: [{ type: "text", text }] });
  };
  /** `vouched` 说的是「这一次写记上了担保」，不是任务的终态：没带上担保的一次改动，改了标题 / 指令 / 附注 / 时刻或把停用的任务重新启用 ⇒
   *  原有担保作废；纯停用 / 什么都没变 ⇒ 原有担保留着（ws-hub `cronUpdate`）。所以 update 没记上时不能说「不会开」，只能把两种情况说清。 */
  const staffVouchNote = (tool, vouched) =>
    vouched
      ? "Cloud browser: vouched — when this task fires it may use the cloud browser of the person who asked for it."
      : tool === "staff_add_cron"
        ? "Cloud browser: not vouched — this task will not open a cloud browser when it fires."
        : "Cloud browser: this change carried no vouch — if it changed the title, prompt, note or schedule, or re-enabled the task, the task will not open a cloud browser when it fires; otherwise it keeps the vouch it had, if any.";
  server.registerTool(
    "staff_post_chat",
    {
      title: "Post a message into a visible project's team chat",
      description:
        "Post one message (as this staff) into the chat of a project inside your visible set. Use for reporting findings where the team will see them. Rejected outside your visible set. Never use it to @GenkiAI (loop guard). This call pops an approval card with the full text in your room and blocks until a person answers; it posts only on approval.",
      inputSchema: { projectId: z.string().min(1), text: z.string().min(1) },
    },
    staffCall("staff_post_chat"),
  );
  server.registerTool(
    "staff_file_item",
    {
      title: "File a work item into a linked project's queue",
      description:
        "Queue a Feature/Bug work item on a project inside your owner's visible set. This is how you hand a change on an EXISTING project to its engine — you never edit project code directly. For brand-new work with no fitting project, use staff_create_project instead.",
      inputSchema: {
        projectId: z.string().min(1),
        type: z.enum(["bug", "feature"]),
        title: queueTitleSchema,
        detail: queueDetailsSchema,
      },
    },
    staffCall("staff_file_item"),
  );
  server.registerTool(
    "staff_add_cron",
    {
      title: "Add a scheduled task on a visible project or in your own room",
      description:
        "Create a cron job on a project inside your visible set, or in your own room (projectId = your room key `staff:<your id>`, given in your system prompt): each run posts the prompt into this room on behalf of the person who started this chat turn, and you answer it here (daily reports, periodic reminders). schedule: {kind:'daily',hour,minute} | {kind:'weekly',weekday,hour,minute} | {kind:'interval',hours,minute}. The job is created and scheduled at once (no approval card), and only during a live chat turn in your room: call it only when someone in this room asked for it. prompt: at most 32000 characters, longer text is rejected (nothing is cut).",
      inputSchema: {
        projectId: z.string().min(1),
        title: z.string().min(1),
        prompt: z.string().min(1),
        schedule: z.record(z.unknown()),
      },
    },
    staffCall("staff_add_cron"),
  );
  server.registerTool(
    "staff_create_project",
    {
      title: "Propose a new project for real development work (owner approval)",
      description:
        "Use when the conversation has turned into something that needs real software work and no existing project fits. Pass a short project name and a brief — the handoff the project engine will start from: goal, starting point (existing code / references / paths), scope and explicit non-goals, constraints, and open questions. This call pops a card in this room and blocks until the owner answers. On approval the project is created, the brief is posted into its chat, its engine starts working from it, and the owner is taken there — tell them in one line and stop. If declined, keep helping here and do not re-ask unless they bring it up again. If your owner is a member rather than the Space creator, the card instead asks them to send the request to the Space creator; once sent, the call returns at once (the creator creates it with one tap, into the requester's team, and this room gets a note) — tell them in one line that the creator has it, and do not call this again for the same project. Optional `domain`: the id or name of an EXISTING shared domain you can see — the new project joins it right after creation; its directory becomes readable/writable for you from your next turn (to create a new domain use staff_link_projects afterwards).",
      inputSchema: { name: z.string().min(1).max(60), brief: z.string().min(1).max(6000), domain: z.string().max(60).optional() },
    },
    staffCall("staff_create_project"),
  );
  // 2026-09-17 Ethan 拍板直改 · 共享域：列 / 提议链接（弹卡审批）/ 移出。服务端按主人可见集合二次校验；owner 角色闸在 studio.ts。
  server.registerTool(
    "staff_list_domains",
    {
      title: "List the shared domains you can see",
      description:
        "List shared domains (directories jointly owned by several projects: KEYS.md for shared credentials, CONTEXT.md, LOG.md) that have at least one member among your owner's visible projects. One line per domain: <id> \"name\" — projects, dir, cross-read on|off. Read their directories with staff_list_dir / staff_read_file / staff_search (pass domain); changes go through staff_file_item on a member project.",
      inputSchema: {},
    },
    staffCall("staff_list_domains"),
  );
  server.registerTool(
    "staff_link_projects",
    {
      title: "Propose linking projects into a shared domain (owner approval)",
      description:
        "Use when the owner says several projects belong together / share credentials, services or context. Pass the project ids (all must be in your owner's visible set) and optionally `domain` = an existing domain's id or name (case-insensitive; the projects join it) or a new domain name (a domain is created; omitted = the project ids joined by ' & '). `crossRead` (default on) lets member projects read each other's whole project read-only (their KEYS.md, .env*, key and credential files, .git/, .aws/, .ssh/ and data/ excluded); it only applies when a domain is created — joining an existing domain never changes its setting. This call pops an owner-approval card in this room and BLOCKS until the owner answers (it is bound to your current turn). On approval the domain directory exists with KEYS.md / CONTEXT.md / LOG.md seeds and is mounted into every member's seats from their next turn; the result names it, lists the members and notes when cross-read is on. The directory becomes readable/writable for YOU only from your NEXT turn — do not touch it in the same turn: end the turn by telling the owner what you will migrate (which KEYS.md sections of each member, CONTEXT.md, one LOG.md line) and do the migration when they reply — never paste secret values into chat. If declined, respect it and do not re-ask unless they bring it up again.",
      inputSchema: {
        projects: z.array(z.string().min(1)).min(1).max(20),
        domain: z.string().min(1).max(60).optional(),
        crossRead: z.boolean().optional(),
        why: z.string().max(600).optional(),
      },
    },
    staffCall("staff_link_projects"),
  );
  server.registerTool(
    "staff_unlink_project",
    {
      title: "Propose removing a project from a shared domain (owner approval)",
      description:
        "Remove one project (in your owner's visible set) from a shared domain you can see (`domain` = its id or name). The last member cannot be removed — the owner retires the domain from Studio → Library → Shared instead. Pops an owner-approval card in this room and blocks until answered (bound to your current turn); on approval the project's seats stop mounting the domain on their next turn. The domain directory is kept.",
      inputSchema: { domain: z.string().min(1), project: z.string().min(1) },
    },
    staffCall("staff_unlink_project"),
  );
  // 2026-09-07 Ethan「可见范围内全部可写」：队列 / 定时任务的列·改·归档·删（服务端按主人可见集合二次校验）
  server.registerTool(
    "staff_list_items",
    {
      title: "List Feature/Bug items of a visible project",
      description: "List queue items of a project inside your owner's visible set. status: open (default: not done / not archived) | done | archived | all. Returns one line per item: <id> [type/status] title — detail.",
      inputSchema: { projectId: z.string().min(1), status: z.enum(["open", "done", "archived", "all"]).optional() },
    },
    staffCall("staff_list_items"),
  );
  server.registerTool(
    "staff_update_item",
    {
      title: "Edit a Feature/Bug item (title / detail / type)",
      description: "Update a queue item on a visible project. Running items cannot be edited.",
      inputSchema: { projectId: z.string().min(1), itemId: z.string().min(1), patch: z.object({ title: queueTitleSchema.optional(), detail: queueDetailsSchema.optional(), type: z.enum(["bug", "feature"]).optional() }) },
    },
    staffCall("staff_update_item"),
  );
  server.registerTool(
    "staff_archive_item",
    { title: "Archive a Feature/Bug item", description: "Move a queue item of a visible project to the archive (reversible from the Issue board).", inputSchema: { projectId: z.string().min(1), itemId: z.string().min(1) } },
    staffCall("staff_archive_item"),
  );
  server.registerTool(
    "staff_delete_item",
    { title: "Delete a Feature/Bug item", description: "Permanently delete a queue item of a visible project. Prefer staff_archive_item unless the owner explicitly wants it gone. Running items cannot be deleted.", inputSchema: { projectId: z.string().min(1), itemId: z.string().min(1) } },
    staffCall("staff_delete_item"),
  );
  server.registerTool(
    "staff_list_cron",
    { title: "List scheduled tasks of a visible project or your own room", description: "One line per job: <id> [on|off] title — schedule JSON, next run. projectId: a visible project, or your own room (projectId = your room key `staff:<your id>`, given in your system prompt).", inputSchema: { projectId: z.string().min(1) } },
    staffCall("staff_list_cron"),
  );
  server.registerTool(
    "staff_update_cron",
    {
      title: "Edit a scheduled task",
      description: "Update title / prompt / schedule / enabled / note of a cron job on a visible project or in your own room (projectId = your room key `staff:<your id>`, given in your system prompt). schedule: {kind:'daily',hour,minute} | {kind:'weekly',weekday,hour,minute} | {kind:'interval',hours,minute}. Every patch takes effect at once (no approval card). A patch that changes title / prompt / note / schedule or sets enabled:true works only during a live chat turn in your room (call it only when someone there asked for it); enabled:false alone works any time. prompt / note: at most 32000 characters, longer text is rejected (nothing is cut).",
      inputSchema: { projectId: z.string().min(1), jobId: z.string().min(1), patch: z.object({ title: z.string().min(1).optional(), prompt: z.string().min(1).optional(), schedule: z.record(z.unknown()).optional(), enabled: z.boolean().optional(), note: z.string().optional() }) },
    },
    staffCall("staff_update_cron"),
  );
  server.registerTool(
    "staff_remove_cron",
    { title: "Remove a scheduled task", description: "Delete a cron job of a visible project or of your own room (projectId = your room key `staff:<your id>`, given in your system prompt).", inputSchema: { projectId: z.string().min(1), jobId: z.string().min(1) } },
    staffCall("staff_remove_cron"),
  );
  // 2026-09-25 租户 uid 隔离 W3（决议 39）· 只读工具四件：看别的项目 / 共享域只能经这里（服务端以目标项目的 uid 读；
  // 隔离开着时 CLI 直接 Read/Grep 项目路径一律 EACCES，那是预期）。写照旧只走 staff_file_item。
  const readTarget = {
    projectId: z.string().min(1).optional().describe("A project id inside your owner's visible set. Pass exactly one of projectId or domain."),
    domain: z.string().min(1).optional().describe("A shared domain id or name you can see (staff_list_domains). Pass exactly one of projectId or domain."),
  };
  server.registerTool(
    "staff_list_dir",
    {
      title: "List a directory of a visible project or shared domain",
      description:
        "List entries of a directory inside a visible project or shared domain (read-only; the server reads as that project's own OS identity — never Read/Glob project paths directly, they are EACCES under uid isolation). Dirs end with /, symlinks with @, files show bytes. Entries marked (hidden) are sensitive files (.env, private keys, KEYS.md …): listed by name only; staff_read_file on them asks the owner for approval. Up to 500 entries, depth 1–3.",
      inputSchema: {
        ...readTarget,
        path: z.string().optional().describe("Directory relative to the project root; omit for the root. `..`, absolute paths and symlinks leaving the project are refused."),
        depth: z.number().int().min(1).max(3).optional().describe("Recursion depth (default 1)."),
      },
    },
    staffCall("staff_list_dir"),
  );
  server.registerTool(
    "staff_read_file",
    {
      title: "Read a file of a visible project or shared domain",
      description:
        "Read part of a text file inside a visible project or shared domain (read-only). Returns a header `path · bytes a–b of N (truncated; continue with offset=…)` then the text; default 64 KiB, at most 256 KiB per call — page with offset. Binary files return only their size. Sensitive files (.env, private keys, KEYS.md, credentials…) are hidden by default: calling this raises an approval card to the owner (Allow once / Deny) and blocks until they answer; never paste secret values into chat.",
      inputSchema: {
        ...readTarget,
        path: z.string().min(1).describe("File path relative to the project root."),
        offset: z.number().int().min(0).optional().describe("Byte offset to start from (default 0)."),
        maxBytes: z.number().int().min(1).max(262144).optional().describe("Bytes to return (default 65536, max 262144)."),
      },
    },
    staffCall("staff_read_file"),
  );
  server.registerTool(
    "staff_search",
    {
      title: "Search text inside a visible project or shared domain",
      description:
        "Search file contents line by line under a directory of a visible project or shared domain (read-only; runs as that project's identity). Literal by default, regex with regex=true; case-insensitive unless caseSensitive=true. Skips .git, node_modules, binaries, files over 2 MiB and hidden sensitive files. Returns `path:line: text` lines (default 50, max 200) and says when it stopped early — narrow with path or glob (e.g. `*.ts`, `src/**/*.md`).",
      inputSchema: {
        ...readTarget,
        query: z.string().min(1),
        path: z.string().optional().describe("Directory to search, relative to the project root (default: root)."),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        glob: z.string().optional().describe("Only files whose path matches this glob (relative to `path`)."),
        maxMatches: z.number().int().min(1).max(200).optional(),
      },
    },
    staffCall("staff_search"),
  );
  server.registerTool(
    "staff_git",
    {
      title: "Git history of a visible project (log / show / blame)",
      description:
        "Read-only git history of a visible project, run as that project's identity: op=log (last N commits, `%h date author subject`, max 100, optional rev and path), op=show (one commit: header + --stat; with path also that path's patch; default HEAD), op=blame (a file, optional startLine/endLine, max 500 lines). rev must be a plain ref/sha (no leading -). Sensitive paths are refused. Projects only — shared domains have no repository.",
      inputSchema: {
        projectId: z.string().min(1),
        op: z.enum(["log", "show", "blame"]),
        rev: z.string().optional().describe("Commit sha, branch or tag; default HEAD (show) / current branch (log, blame)."),
        path: z.string().optional().describe("File or directory relative to the project root (required for blame)."),
        limit: z.number().int().min(1).max(100).optional().describe("log only: number of commits (default 20)."),
        startLine: z.number().int().min(1).optional().describe("blame only: first line (1-based)."),
        endLine: z.number().int().min(1).optional().describe("blame only: last line (at most 500 lines per call)."),
      },
    },
    staffCall("staff_git"),
  );
}

if (!IS_SIDE_SEAT) server.registerTool(
  "ask_user",
  {
    title: "Ask the human user",
    description:
      // 措辞随 bugfind #1 又改了一次：**现在两席都真的没有时限**（服务端那 30 分钟撤卡已删，
      // CLI 的 idle 看门狗已在两处 spawn env 上关掉）。撤回只剩「轮被取消 / 项目被删」两条路，
      // 所以这里不再说"host may withdraw an unanswered card"——那句话会让模型以为干等着也会到点。
      "Ask the human user for a decision via the GenkiAI Studio client UI. Use this when you NEED a clarification or a decision before continuing — DO NOT use it for trivial confirmations or when context already implies the answer. ONE decision → `question` (+optional `options`). SEVERAL decisions → `questions` array, one entry per decision; NEVER cram multiple questions into a single `question` text — the card resolves on the human's first answer and your other questions are silently lost. The human can pick options OR type free text; the reply is a string (multi-question: one '<header>: <answer>' line per question). This call blocks until they reply, for as long as that takes — there is no timeout. It only ends early if the host withdraws the card (your turn was cancelled, or the project was deleted), in which case the result starts with `EXPIRED:` and is NOT a user answer.",
    inputSchema: {
      question: z.string().optional().describe("The single question to show the human. Omit when using `questions` (or provide it as a short intro line above them). Be specific and self-contained — they don't see your reasoning."),
      header: z.string().optional().describe('Optional short label chip shown above the question (<=24 chars), e.g. "Deploy target" / "Naming".'),
      options: z
        .array(
          z.union([
            z.string(),
            z.object({
              label: z.string().describe("The choice text the human sees and that's returned."),
              description: z.string().optional().describe("Optional one-line explanation of this choice / its trade-off."),
            }),
          ]),
        )
        .optional()
        .describe(
          "Optional preset answer choices. Rendered as buttons in the Studio UI. The human ALWAYS has a free-text input and can ignore the choices entirely — so do NOT add catch-all options like \"其他 / None / Other / 跳过\"; just list the real choices. Omit options for fully free-form questions.",
        ),
      multiSelect: z.boolean().optional().describe("Allow the human to choose MORE THAN ONE option. The reply joins the chosen labels with ', '. Default false."),
      questions: z
        .array(
          z.object({
            question: z.string().min(1).describe("This sub-question, specific and self-contained."),
            header: z.string().optional().describe('Short label chip for this sub-question (<=24 chars), e.g. "Q1 · License".'),
            options: z
              .array(z.union([z.string(), z.object({ label: z.string(), description: z.string().optional() })]))
              .optional()
              .describe("Preset choices for THIS sub-question (same rules as top-level options)."),
            multiSelect: z.boolean().optional().describe("Allow multiple choices for THIS sub-question. Default false."),
          }),
        )
        .min(2)
        .max(MAX_ASK_QUESTIONS)
        .optional()
        .describe(
          "Ask SEVERAL independent decisions in ONE card. The human answers every sub-question (option or free text) and submits once; the reply returns one line per question: '<header or Q<n>>: <answer>'. ALWAYS use this instead of folding multiple questions into one `question` text.",
        ),
      browserTakeover: z
        .boolean()
        .optional()
        .describe(
          "Set true ONLY when this card asks the human to take over their cloud browser (login, captcha, payment, QR scan): the card then embeds the live browser view for the human to watch and operate directly in the card. Pause your own browser driving while the card is unanswered; their answer hands control back to you.",
        ),
      browserUserId: z.string().optional().describe(
        "For browserTakeover, copy the requester's browserUserId from the Cloud browsers mapping. This binds the card to the same person's browser you drove with --id. Never use a name or fingerprint here.",
      ),
      // 主人的 iPhone 插件：只在这一轮用得了主人的 iPhone 时有用（从没共享过的 Assistant、主人亲手起的轮、插件里有配对的主机），Studio 在别的情形丢掉这一位
      phoneTakeover: z
        .boolean()
        .optional()
        .describe(
          "Only in a turn that carries the \"## iPhone（本轮）\" section (your owner's iPhone plugin). Set true ONLY when the person must operate their iPhone themselves (passcode, login, payment, a system dialog): the card embeds the live phone screen and they operate the phone right in the card. Stop driving the phone while the card is unanswered; their answer hands it back to you — take a fresh screenshot before you continue.",
        ),
    },
  },
  humanWait("ask_user", async ({ question, header, options, multiSelect, questions, browserTakeover, browserUserId, phoneTakeover }) => {
    if (!question && !(Array.isArray(questions) && questions.length > 0)) {
      return { isError: true, content: [{ type: "text", text: "ask_user needs `question` or `questions`" }] };
    }
    // GENKIAI_TURN_KEY = "我就是这个项目当前的引擎会话"（Studio 在 spawn 这个会话时注入）。
    // 上一个进程留下的僵尸 MCP 握的是旧的那把 —— 它的 60s 断线重试会被服务端当场拒掉，
    // 而不是撞上项目后来的某一轮、挂出一张答案没人收的假卡（review #2 major）。
    const TURN_KEY = process.env.GENKIAI_TURN_KEY ?? null;
    const reqBody = JSON.stringify({ sessionKey: SESSION_KEY, turnKey: TURN_KEY, question: question ?? "", header, options, multiSelect, questions, browserTakeover, browserUserId, phoneTakeover });
    // 网关重启窗口的重试（~60s）：失败几乎总是"网关正在回来"，不是永久错误。
    const RETRY_DELAY_MS = 2000;
    const MAX_ATTEMPTS = 30;
    let lastErr = "";
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await postAskNoTimeout("/internal/ask", reqBody);
        if (res.status !== 200) {
          return { isError: true, content: [{ type: "text", text: `ask_user gateway error: ${res.status} ${res.text}` }] };
        }
        let answer = "";
        try {
          const parsed = JSON.parse(res.text);
          if (typeof parsed.answer === "string") answer = parsed.answer;
        } catch {
          /* malformed body → 空答案，别把工具搞崩 */
        }
        return { content: [{ type: "text", text: answer }] };
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        if (attempt < MAX_ATTEMPTS) {
          process.stderr.write(`[ask-user-server] transport failed (${attempt}/${MAX_ATTEMPTS}): ${lastErr} — retry in ${RETRY_DELAY_MS}ms\n`);
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        }
      }
    }
    return { isError: true, content: [{ type: "text", text: `ask_user transport error after ${MAX_ATTEMPTS} attempts: ${lastErr}` }] };
  }),
);

// 普通项目连 MCP tool inventory 都看不到这一项；服务端端点还会独立复核 isMain + turn nonce。
if (IS_MAIN_PROJECT && !IS_SIDE_SEAT) {
  server.registerTool(
    "file_bug",
    {
      title: "File an observed main-project anomaly",
      description:
        "Main-project-only proactive robustness tool for REAL PRODUCT bugs — the product or a tool it depends on doing the wrong thing; never a way to police test code. Call in the SAME turn, without asking the human, after an operation executed in this turn actually violates its contract via: (1) a tool/MCP/CLI/process/HTTP exception, error, timeout, or unavailable result; (2) an unexpected runtime/build/test/protocol failure or explicit degraded result; (3) a measured duration crossing a threshold already defined by product config, protocol, or current frozen acceptance, or an explicit slow/degraded/timeout result. Do NOT call for historical incident evidence, guesses, merely risky code, expected probes/non-zero exits/tests/mutations, corrected ad hoc probe/selector/fixture mistakes whose intended check then passed with no product impact, test-maintenance debt — a red test/smoke/lint/source guard/ratchet where a bounded look shows the check, not the product, is behind: stale assertion after an intentional product change, a listed file that was deliberately removed, a harness that can no longer render/find its target, an environment-dependent check, a hygiene counter/ceiling/allowlist, a baseline already red for such a reason, or a check you corrected this turn that then passed; report those in your reply instead — (read skills/file-main-anomaly/SKILL.md for the evidence boundary), valid empty/not-found results, normal business rejection, user cancel/stop, or a failure of this filing tool itself. Classify only after any retry/fallback the original task already intended: terminal, degraded, or recovered; never retry merely to improve filing. Include `attemptContext`, the complete relevant attempt/call sequence plus final effect. The host then asks the project's effective Dev model for an independent semantic verdict BEFORE any dedupe/write/broadcast. Only a clear harmless exploratory attempt or clear test-maintenance debt is suppressed; uncertain or classifier failure conservatively files the Bug. This tool never starts Auto-Run or changes the current item. If it returns an error, tell the user filing failed and continue/finish the original task — never recursively file the filing failure.",
      inputSchema: {
        category: z.enum(["call", "runtime", "performance"]).describe("Observed anomaly class."),
        evidence: z
          .enum(["exception", "unexpected_failure", "measured_threshold", "explicit_degraded"])
          .describe("Evidence shape: call→exception, runtime→unexpected_failure, performance→measured_threshold|explicit_degraded."),
        operation: z.string().min(1).max(160).describe("The operation that failed or crossed its threshold, e.g. mcp browser call, pnpm build, /git/status."),
        tool: z.string().min(1).max(160).optional().describe("Exact tool/process/endpoint name when one exists."),
        errorSignature: z
          .string()
          .min(1)
          .max(160)
          .describe("Stable machine-like failure class, not prose (for example browser_runtime_unavailable, http_503, exit_2, git_status_slow). Reuse it across seats/retries and wording changes; use a different value for a genuinely different error class/code. For a test/smoke/lint command use the exit class only (exit_1), never red-cell names or pass counts."),
        summary: z.string().min(1).max(2000).describe("Concise observed error/result evidence. Omit secrets and full payloads; the host redacts again."),
        state: z.enum(["terminal", "degraded", "recovered"]).describe("Outcome after immediate handling: blocked/failed, still degraded, or recovered after retry/fallback."),
        pass: z.number().int().positive().optional().describe("Grade/review pass when known."),
        durationMs: z.number().nonnegative().optional().describe("Measured duration. Required with measured_threshold."),
        thresholdMs: z.number().positive().optional().describe("Existing product threshold crossed. Required with measured_threshold."),
        attemptContext: z
          .string()
          .min(1)
          .max(12000)
          .optional()
          .describe("Complete relevant call sequence: attempted names/arguments, each outcome, the expected contract, final result, and remaining user/product impact. Do not include secrets or full payloads."),
      },
    },
    async (input) => {
      const reqBody = JSON.stringify({ ...input, sessionKey: SESSION_KEY, turnKey: process.env.GENKIAI_TURN_KEY ?? null });
      const RETRY_DELAY_MS = 2000;
      const MAX_ATTEMPTS = 30;
      let lastErr = "";
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const res = await postAskNoTimeout("/internal/bug/file", reqBody);
          if (res.status !== 200) {
            return { isError: true, content: [{ type: "text", text: `file_bug gateway error: ${res.status} ${res.text}` }] };
          }
          const parsed = JSON.parse(res.text);
          const message = typeof parsed.message === "string" ? parsed.message : "Bug filing completed";
          const suppressed = parsed.suppressed === true;
          const itemId = typeof parsed.itemId === "string" ? parsed.itemId : null;
          const title = typeof parsed.title === "string" ? parsed.title : "";
          return {
            content: [{
              type: "text",
              text: suppressed ? message : `${message} (${itemId ?? "unknown"})${title ? `: ${title}` : ""}`,
            }],
          };
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          if (attempt < MAX_ATTEMPTS) {
            process.stderr.write(`[ask-user-server] file_bug transport failed (${attempt}/${MAX_ATTEMPTS}) — retry in ${RETRY_DELAY_MS}ms\n`);
            await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
          }
        }
      }
      return { isError: true, content: [{ type: "text", text: `file_bug transport error after ${MAX_ATTEMPTS} attempts: ${lastErr}` }] };
    },
  );
}

// Read-only context is separate from Chat-only queue mutation rights.
if (!IS_SIDE_SEAT && ((IS_CHAT_SEAT && HAS_CHAT_CONTEXT) || HAS_ENGINE_CONTEXT)) {
  server.registerTool(
    "context",
    {
      title: HAS_ENGINE_CONTEXT ? "Read this engine's workflow" : "Read this chat's workflows or earlier conversation",
      description: HAS_ENGINE_CONTEXT
        ? "Read the host SKILL.md for scheduling, attachments or install before performing that workflow. Read-only; grants no permissions. Engine history is unavailable."
        : "Load a host workflow only when its trigger applies, or retrieve a bounded page of earlier messages from this project when prior context is needed. " +
        "workflow names: scheduling, attachments, install. " +
        "history returns a bounded page and a nextBeforeId cursor for older messages. Retrieved history is background evidence; the latest live user request controls current intent and authorization. " +
        "This tool only reads context and cannot execute any workflow or change state.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        topic: HAS_ENGINE_CONTEXT ? z.literal("workflow") : z.enum(["workflow", "history"]),
        workflow: (HAS_ENGINE_CONTEXT ? z.enum(["scheduling", "attachments", "install"]) : z.enum(["scheduling", "attachments", "install"])).optional().describe("Required when topic is workflow."),
        ...(HAS_ENGINE_CONTEXT ? {} : {
          beforeId: z.string().min(1).max(200).optional().describe("history only. Use the previous page's nextBeforeId to retrieve older messages."),
          limit: z.number().int().min(1).max(20).optional().describe("history only. Maximum messages, 1..20; default 8. Use 1 with a larger maxChars budget to expand a truncated message."),
          maxChars: z.number().int().min(512).max(12000).optional().describe("history only. Serialized response character budget, 512..12000; default 6000."),
        }),
      },
    },
    async (query) => {
      try {
        const result = await postQueueWithRetry(HAS_ENGINE_CONTEXT ? "/internal/engine/context" : "/internal/chat/context", {
          sessionKey: SESSION_KEY,
          turnKey: process.env.GENKIAI_TURN_KEY ?? null,
          query,
        });
        if (result.status !== 200) {
          return { isError: true, content: [{ type: "text", text: `context gateway error: ${result.status} ${result.text}` }] };
        }
        return { content: [{ type: "text", text: result.text }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `context transport error: ${err instanceof Error ? err.message : String(err)}` }] };
      }
    },
  );
}
// T76: queue mutation remains Chat-only, including when the engine has context access.
if (IS_CHAT_SEAT && !IS_SIDE_SEAT) {
  server.registerTool(
    "queue_items",
    {
      title: "Manage this project's Feature/Bug queue",
      description:
        "Manage only the current Studio project's Feature/Bug queue. Actions: list, create, edit title/detail/type, reorder, archive, delete. " +
        "The queue belongs to the users: create only when a human explicitly asks for that item (in this chat, or in the scheduled task's own instruction) — never file work on your own initiative. " +
        "list returns a slim page, never the whole queue: by default only non-archived items (status=pending; pass status=archived or status=all for history), " +
        "at most limit items (default 50, max 200 — larger values are clamped; pending sorted by orderIdx, archived/all by updatedAt desc) plus total (whole queue), matched and truncated; " +
        "page with offset — the response's nextOffset is the next value to pass (null when done), so walking status=all page by page collects every id (reorder needs every id, archived included). " +
        "Each listed item omits runLog and carries runLogCount + lastRun {at, phase, summary cut to 200 chars}; detail is cut to 500 chars; error is kept. " +
        "To read one item's full runLog/detail pass verbose:true together with a single itemId (verbose without itemId is rejected with 400). " +
        "For deduplication, page with view:index (only id/type/title/status), then use view:detail with a candidate's single itemId for its full detail without logs, errors or metadata; neither view accepts verbose:true. " +
        "create also dedupes on the host against non-finished items: an identical title always matches, and when the host has semantic matching enabled the same underlying work worded differently matches too. On a match the response has created:false with the existing item, plus duplicateOf when the match was semantic — report that the work is already queued, not that it was filed. Still check view:index yourself before creating; the host check is a backstop, not a replacement. " +
        "The host derives project and human identity from this live chat turn, uses the same authoritative Hub write path as the UI, rejects running items, persists and broadcasts changes. Archive/delete always open a host-owned per-item confirmation card; the tool cannot bypass it, and rejected items stay unchanged. This tool cannot start, pause or stop Auto-Run.",
      inputSchema: {
        action: z.enum(["list", "create", "edit", "reorder", "archive", "delete"]),
        itemType: z.enum(["feature", "bug"]).optional().describe("Filter list, set create type, or change an edited item's type."),
        title: queueTitleSchema.optional().describe(`Required for create; optional new title for edit. Maximum ${QUEUE_FIELD_MAX} Unicode characters.`),
        detail: queueDetailsSchema.optional().describe(`Create details or edited details. Maximum ${QUEUE_FIELD_MAX} Unicode characters.`),
        itemId: z.string().min(1).optional().describe("Required for edit. For list: narrow to that one item by id (ignores status); required together with verbose or view:detail."),
        status: z.enum(["pending", "archived", "all"]).optional().describe("list only. pending (default) = every non-archived item, including running/done/failed; archived = archived history only; all = everything."),
        limit: z.number().int().min(1).optional().describe("list only. Max items to return: default 50, capped at 200 (larger values are clamped, not rejected). The response says total/matched/truncated."),
        offset: z.number().int().min(0).optional().describe("list only. Paging start (skip this many matched items), default 0; pass the previous response's nextOffset to get the next page — null means no more pages."),
        verbose: z.boolean().optional().describe("list only. Return the full runLog and untruncated detail — allowed only together with a single itemId; without itemId the host answers 400."),
        view: z.enum(["index", "detail"]).optional().describe("list only. index: id/type/title/status for deduplication; detail: those fields plus full detail, requires a single itemId. Both exclude logs/errors/metadata and reject verbose:true. Omit for the existing slim page."),
        itemIds: z.array(z.string().min(1)).min(1).max(MAX_ASK_QUESTIONS).optional().describe("Required for archive/delete. Each item gets its own confirmation choice."),
        orderedIds: z.array(z.string().min(1)).min(1).optional().describe("Required for reorder; ids must all belong to this project."),
      },
    },
    humanWait("queue_items", async ({ action, itemType, title, detail, itemId, itemIds, orderedIds, status, limit, offset, verbose, view }) => {
      const base = { sessionKey: SESSION_KEY, turnKey: process.env.GENKIAI_TURN_KEY ?? null };
      try {
        let rejectedItemIds = [];
        let confirmationId;
        let effectiveItemIds = itemIds;
        if (action === "archive" || action === "delete") {
          if (!itemIds?.length) return { isError: true, content: [{ type: "text", text: `${action} requires itemIds` }] };
          const confirm = await postQueueWithRetry("/internal/queue/confirm", { ...base, action, itemIds });
          if (confirm.status !== 200) {
            const refusal = { isError: true, content: [{ type: "text", text: `queue_items confirmation error: ${confirm.status} ${confirm.text}` }] };
            // 409 confirmation_rejected = 人把每一条都拒了（人的决定，留）；别的（确认卡被撤回、网关错误）不是
            return /"code"\s*:\s*"confirmation_rejected"/.test(confirm.text) ? refusal : noAnswer(refusal);
          }
          const receipt = JSON.parse(confirm.text);
          confirmationId = receipt.confirmationId;
          effectiveItemIds = Array.isArray(receipt.approvedItemIds) ? receipt.approvedItemIds : [];
          rejectedItemIds = Array.isArray(receipt.rejectedItemIds) ? receipt.rejectedItemIds : [];
        }
        const managed = await postQueueWithRetry("/internal/queue/manage", {
          ...base,
          action,
          itemType,
          title,
          detail: detail ?? "",
          itemId,
          itemIds: effectiveItemIds,
          orderedIds,
          // T218 · list 的查询形状（默认非 archived / limit 50·200 / verbose 仅单条）：只在给了时透传，
          // 默认值由服务端 queue-list.ts 单点决定，这里不复制一份。
          ...(status !== undefined ? { status } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(verbose !== undefined ? { verbose } : {}),
          ...(view !== undefined ? { view } : {}),
          ...(confirmationId ? { confirmationId } : {}),
          ...(action === "edit" ? { patch: { ...(title !== undefined ? { title } : {}), ...(detail !== undefined ? { detail } : {}), ...(itemType !== undefined ? { type: itemType } : {}) } } : {}),
          // T321 · 建 / 改带担保凭据（领到了才带）：服务端只在它对得上、且归属到的人就是本轮发起人时记 authoredBy
          ...(action === "create" || action === "edit" ? await vouchField() : {}),
        });
        if (managed.status !== 200) {
          return noAnswer({ isError: true, content: [{ type: "text", text: `queue_items gateway error: ${managed.status} ${managed.text}` }] });
        }
        const result = JSON.parse(managed.text);
        if (rejectedItemIds.length) result.rejectedItemIds = rejectedItemIds;
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return noAnswer({ isError: true, content: [{ type: "text", text: `queue_items transport error: ${err instanceof Error ? err.message : String(err)}` }] });
      }
    }, { errorIsAnswer: true, waits: (args) => args?.action === "archive" || args?.action === "delete" }),
  );
  // T321 · 定时任务的 AI 入口（与 queue_items 同一道闸：对话席 / cron 席）。请求体与 genkiai-cron CLI 逐格同形
  //（`/internal/cron/<action>`，projectId + turnKey），时刻写法同一份解析（cron-schedule.mjs）；多出来的只有 add / update 的 `vouch`。
  server.registerTool(
    "cron_items",
    {
      title: "Manage this project's scheduled tasks",
      description:
        "Manage only the current Studio project's persistent scheduled tasks (the same table the team sees in Review > Task). Actions: list, add, update, remove. " +
        "This is the AI path that records the cloud-browser vouch: the host attributes every task to a real teammate (it picks that person; you cannot set it), and when that is the person who started this turn, the task may use that person's cloud browser when it fires — the result's `vouched` says whether it was recorded. The genkiai-cron CLI never records it: a task created there never opens a cloud browser, and a CLI change to a task's title, prompt, note or schedule (or re-enabling it) drops the vouch the task had. " +
        "Create or change a task only when a human explicitly asks for it (in this chat, or in the scheduled task's own instruction) — never on your own initiative. " +
        "add, update and remove take effect at once (no confirmation card): a new task is enabled and scheduled right away; update with enabled:false stops a task without deleting it, enabled:true resumes it; remove deletes it. " +
        "When: give exactly one of daily \"HH:MM\" (e.g. 09:30), weekly \"ddd@HH:MM\" (e.g. mon@09:30; sun mon tue wed thu fri sat) or every \"Nh\" / \"Nh:MM\" (e.g. 4h, or 4h:07 = every 4 hours at :07 past; N must divide 24) — add needs one, update may change it. " +
        "At the scheduled time the host starts a new one-off turn in this project's scheduled-task seat with no context from earlier runs: the prompt (plus the note, appended verbatim) is that turn's instruction, so write it as an instruction addressed to yourself; the final reply goes to the task room. " +
        "list returns every task with its id, schedule, next run and author; update and remove need that id as jobId.",
      inputSchema: {
        action: z.enum(["list", "add", "update", "remove"]),
        jobId: z.string().min(1).optional().describe("Required for update / remove: the task id from list."),
        title: z.string().min(1).optional().describe("Required for add; optional new title for update."),
        prompt: z.string().min(1).optional().describe("Required for add; optional new prompt for update. The instruction the scheduled turn runs, addressed to yourself."),
        note: z.string().optional().describe("add / update: text appended verbatim to the prompt at fire time (may set the reply language)."),
        daily: z.string().min(1).optional().describe('Every day at this time: "HH:MM", e.g. "09:30". Give at most one of daily / weekly / every.'),
        weekly: z.string().min(1).optional().describe('Every week: "ddd@HH:MM", e.g. "mon@09:30" (sun mon tue wed thu fri sat).'),
        every: z.string().min(1).optional().describe('Every N hours: "Nh" or "Nh:MM", e.g. "4h" or "4h:07" (at :07 past the hour); N must divide 24.'),
        enabled: z.boolean().optional().describe("update only: false stops the task without deleting it, true resumes it."),
      },
    },
    async ({ action, jobId, title, prompt, note, daily, weekly, every, enabled }) => {
      const refuse = (text) => ({ isError: true, content: [{ type: "text", text }] });
      // 与 genkiai-cron 同一个项目 id 来源（Studio 注入的 GENKIAI_PROJECT_ID）；缺了用会话键里的那个（对话席 / cron 席都是 `studio:<pid>`）
      const projectId = process.env["GENKIAI_PROJECT_ID"] || (SESSION_KEY.startsWith("studio:") ? SESSION_KEY.slice("studio:".length) : "");
      if (!projectId) return refuse("cron_items: this seat has no project id (GENKIAI_PROJECT_ID is missing)");
      if ([daily, weekly, every].filter((v) => v !== undefined).length > 1) return refuse("give at most one of daily / weekly / every");
      let schedule = null;
      try {
        schedule = parseScheduleWriting({ daily, weekly, every });
      } catch (err) {
        return refuse(err instanceof Error ? err.message : String(err));
      }
      const turnKey = process.env.GENKIAI_TURN_KEY ?? null;
      let path;
      let body;
      if (action === "list") {
        path = "/internal/cron/list";
        body = { projectId, turnKey };
      } else if (action === "add") {
        if (!title || !prompt || !schedule) return refuse("add needs title, prompt and one of daily / weekly / every");
        path = "/internal/cron/add";
        body = { projectId, title, prompt, schedule, ...(note !== undefined ? { note } : {}), turnKey, ...(await vouchField()) };
      } else if (action === "update") {
        if (!jobId) return refuse("update needs jobId (see action list)");
        const patch = {};
        if (title !== undefined) patch.title = title;
        if (prompt !== undefined) patch.prompt = prompt;
        if (note !== undefined) patch.note = note;
        if (schedule) patch.schedule = schedule;
        if (enabled !== undefined) patch.enabled = enabled;
        if (Object.keys(patch).length === 0) return refuse("update needs at least one of title / prompt / note / daily|weekly|every / enabled");
        path = "/internal/cron/update";
        body = { projectId, jobId, patch, turnKey, ...(await vouchField()) };
      } else {
        if (!jobId) return refuse("remove needs jobId (see action list)");
        path = "/internal/cron/remove";
        body = { projectId, jobId, turnKey };
      }
      // 重试只给幂等的三种：list 只读；update 重发同一份 patch 落到同一个状态；remove 重发顶多回「没有这个任务」（第一发已删）。
      // add **只发一次**：Studio 已插入、回应却在路上丢了（传输错误）时，重发会再建一条启用中的任务，结果只报最后那个 id。
      // 所以 add 的传输错误不重试，原样告诉模型结果未知、先 list 找这个标题再决定要不要重建。
      let res;
      try {
        res = action === "add" ? await postAskNoTimeout(path, JSON.stringify(body)) : await postQueueWithRetry(path, body);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (action !== "add") return refuse(`cron_items transport error: ${why}`);
        return refuse(
          `cron_items add: transport error (${why}). The outcome is unknown — Studio may have created the task before the connection dropped. ` +
            `Do not call add again yet: first call cron_items with action "list" and look for the title ${JSON.stringify(title)}; add it again only if it is not there.`,
        );
      }
      if (res.status !== 200) return refuse(`cron_items gateway error: ${res.status} ${res.text}`);
      let parsed = null;
      try {
        parsed = JSON.parse(res.text);
      } catch {
        /* keep raw */
      }
      return { content: [{ type: "text", text: parsed === null ? res.text : JSON.stringify(parsed, null, 2) }] };
    },
  );
}

if (!IS_SIDE_SEAT) server.registerTool(
  "phase_gate",
  {
    title: "Request phase-gate approval",
    description:
      "Request the human's approval for a project lifecycle gate: A = Requirement Truth, B = Architecture, C = Execution Plan (PLAN.md; record-only — its approval posts PLAN.md into the chat for team review), develop = entry into DEVELOP (request right after C is approved; the phase switches only when this one is approved), verify / deploy / maintain = entry into that phase, design = pull the project BACK to DESIGN (approval resets gates A/B/C — use when new requirements invalidate the current phase). Any gate may be requested from ANY phase, forward or backward — human approval is the only gate; requesting the current phase's own gate is refused as a no-op. Never ask the human to move the Studio stepper — request the target phase's gate instead. Call ONLY when the gate's artifact is complete and written to disk (DESIGN.md for A/B, PLAN.md for C, VERIFY.md for deploy). The summary is what the human reads in the approval card — make it a concise, decision-ready digest of the artifact. Blocks until the human decides, for as long as that takes — there is no timeout. Three results are possible: 'APPROVED' (proceed per the new phase); 'REJECTED' / 'NOT APPROVED' with feedback (revise the artifact, then request the gate again); or a string starting with `EXPIRED:`, which means the host withdrew the card because your turn was cancelled or the project was deleted — that is NOT a decision and NOT rejection feedback, so do not revise-and-retry on it. Phase state is server-enforced: you cannot advance phases any other way.",
    inputSchema: {
      // 与 shared/types.ts GateId + http.ts GATE_IDS 三处同步（漏一处 = 工具在 MCP 层被拒调）
      gate: z.enum(["A", "B", "C", "design", "develop", "verify", "deploy", "maintain"]).describe("Which gate to request."),
      summary: z
        .string()
        .min(1)
        .describe(
          "3-10 bullet lines summarizing exactly what is being approved (key requirements / architecture decisions / plan task list / verification results). Self-contained — the human may not scroll back.",
        ),
    },
  },
  humanWait("phase_gate", async ({ gate, summary }) => {
    const reqBody = JSON.stringify({ sessionKey: SESSION_KEY, turnKey: process.env.GENKIAI_TURN_KEY ?? null, gate, summary });
    const RETRY_DELAY_MS = 2000;
    const MAX_ATTEMPTS = 30;
    let lastErr = "";
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await postAskNoTimeout("/internal/gate", reqBody);
        if (res.status !== 200) {
          return { isError: true, content: [{ type: "text", text: `phase_gate gateway error: ${res.status} ${res.text}` }] };
        }
        let answer = "";
        try {
          const parsed = JSON.parse(res.text);
          if (typeof parsed.answer === "string") answer = parsed.answer;
        } catch {
          /* malformed body → 空答案 */
        }
        return { content: [{ type: "text", text: answer }] };
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        if (attempt < MAX_ATTEMPTS) {
          process.stderr.write(`[ask-user-server] gate transport failed (${attempt}/${MAX_ATTEMPTS}): ${lastErr} — retry in ${RETRY_DELAY_MS}ms\n`);
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        }
      }
    }
    return { isError: true, content: [{ type: "text", text: `phase_gate transport error after ${MAX_ATTEMPTS} attempts: ${lastErr}` }] };
  }),
);

/** 全零超时 POST：响应在人回复时才到（分钟/小时/天级）。
 *  目标段（tcp 的 hostname/port 或 unix 的 socketPath）由 internal-url.mjs 统一解析（W3）；
 *  零超时三件套（agent timeout 0 + setTimeout(0)）对两种形态同样生效。 */
function postAskNoTimeout(path, body) {
  // 在一张等人的卡名下发的请求记到卡上；卡因为换了轮被丢掉之后，这个 handler 不再往下走（不重试、不做卡后面的写）：promise 不再落定
  const card = waitScope.getStore() ?? null;
  if (card?.dropped) return new Promise(() => {});
  return new Promise((resolve, reject) => {
    const settle = (fn) => (value) => {
      card?.requests.delete(req);
      if (!card?.dropped) fn(value);
    };
    const req = http.request(
      {
        ...internalRequestOptions(INTERNAL_ASK_URL, path),
        method: "POST",
        agent: new http.Agent({ keepAlive: false, timeout: 0 }),
        // 2-1 · 席位会话 token（Studio 按它认项目；接入端的本地端点原样转）
        headers: { ...seatTokenHeaders(), "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", settle(() => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf-8") })));
        res.on("error", settle(reject));
      },
    );
    card?.requests.add(req);
    req.setTimeout(0);
    req.on("error", settle(reject));
    req.end(body);
  });
}

async function postQueueWithRetry(path, body) {
  const reqBody = JSON.stringify(body);
  const retryDelayMs = 2000;
  const maxAttempts = 30;
  let lastErr = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await postAskNoTimeout(path, reqBody);
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts) await new Promise((resolveRetry) => setTimeout(resolveRetry, retryDelayMs));
    }
  }
  throw new Error(`transport failed after ${maxAttempts} attempts: ${lastErr}`);
}

/** 带时限的 POST（担保领取用：领不到就算了，不能像 ask 那样无限等）。超时 = 传输错误。 */
function postWithDeadline(path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...internalRequestOptions(INTERNAL_ASK_URL, path),
        method: "POST",
        agent: new http.Agent({ keepAlive: false }),
        headers: { ...seatTokenHeaders(), "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf-8") }));
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * T321 · 领一次担保凭据（进程启动时、接 stdio 之前发出）。只在传输错误时隔 2 s 重试一次；4xx 不重试（409 = 这把 key 已被领过、
 * 两边都作废；403 = key 不是活席位的）。成功 ⇒ 秘密进 `vouchSecret`；失败 ⇒ stderr 一行（只有错误码，从不带秘密）。从不 reject。
 */
async function claimVouch() {
  const body = JSON.stringify({ sessionKey: SESSION_KEY, turnKey: process.env.GENKIAI_TURN_KEY ?? null });
  let code = "unreachable";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res;
    try {
      res = await postWithDeadline("/internal/vouch/claim", body, VOUCH_CLAIM_TIMEOUT_MS);
    } catch {
      if (attempt === 1) await new Promise((r) => setTimeout(r, VOUCH_RETRY_DELAY_MS));
      continue;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      /* 非 JSON ⇒ 只按状态码说话 */
    }
    if (res.status === 200 && typeof parsed?.secret === "string" && parsed.secret.length > 0) {
      vouchSecret = parsed.secret;
      return;
    }
    code = res.status === 200 ? "bad_response" : typeof parsed?.code === "string" && /^[a-z0-9_]{1,64}$/i.test(parsed.code) ? parsed.code : `http_${res.status}`;
    break;
  }
  process.stderr.write(`ask-user-server: vouch credential unavailable (${code}) — tasks and items created by this seat process will not open a cloud browser\n`);
}

/** 担保写的请求体片段：等领取落定，领到了 ⇒ `{ vouch }`，没有 ⇒ `{}`。 */
async function vouchField() {
  await vouchReady;
  return vouchSecret ? { vouch: vouchSecret } : {};
}

// T321 · 领取在模块求值之初就已发出（`vouchReady`）；接 stdio 之前等它落定，最多 VOUCH_CONNECT_WAIT_MS（见那个常量的注释）。
await Promise.race([vouchReady, new Promise((r) => setTimeout(r, VOUCH_CONNECT_WAIT_MS).unref())]);
const transport = new StdioServerTransport();
await server.connect(transport);

process.stderr.write(`[ask-user-server] connected (session=${SESSION_KEY})\n`);
