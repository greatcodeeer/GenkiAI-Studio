/**
 * 席位 root 通道 —— 纯判据与提示词（2026-09-10 起；2026-09-25 W2 决议 38 改为 **owner 卡片放行**）。
 *
 * 起因：olaf369「黄果精选」的 Codex 席要用 docker，弹卡说「需要有 root 权限的人执行一次 usermod 把 ubuntu 加进 docker 组」。
 * 那条路不能开：席位共用一个 uid（切换后每单元一个 uid，但本机 root 仍能 `su` 成任何 uid），给它 docker 组 / sudo =
 * 隔离整个白做。所以 root 不按**用户**放行、也不再按**轮的发起人角色**放行（2026-09-10 那版「owner 的轮直接放」在
 * uid 隔离下不够：被投毒的 postinstall 在 owner 的轮里就能 sudo —— onepass §2 B6），而是 **每一次都问 owner**：
 *   · 机器侧：sudoers 只给席位（ubuntu / %gk-seats）一条 —— 以 root 跑 `/usr/local/sbin/genkiai-seat-sudo`；席位 shell 里的
 *     `sudo` 经 `client/server/bin/sudo` 垫片走到它。助手沿 /proc 找到这一轮的席位 CLI 进程、读它 environ 里的
 *     GENKIAI_TURN_KEY（不信调用方的 env），经 Studio 内部 unix socket（SO_PEERCRED 对端必须是 genkiai-svc）问本服务，
 *     带完整 argv、cwd、目标用户，并**等**（≤ 85 s）owner 作答。
 *   · 服务侧（本文件 + `seat-root-gate.ts` + http.ts `/internal/seat/root`）：nonce 过 `admitSeatRoot` + 子树起点 ≥ 本轮起点
 *     （`subtreeVerdict`）之后，按决议 38 的顺序判：本项目有效时间窗 → 命中命令键的一次性放行 → 挂到同命令的已有卡 →
 *     弹新卡（adminOnly、不绑轮活性、推送给 owner）。**身份只由服务端解析**（`seatRootActorId`）用来写在卡上与审计里，
 *     不再是放行判据 —— owner 自己发起的轮同样弹卡（Ethan：谁发起的都弹卡给 owner）。
 *   · 母舰 / 开发态：助手不存在，垫片原样交给真 sudo，行为与从前逐字相同；提示词那一段也不注入（`seatUser()` 为空）。
 */
import { createHash } from "node:crypto";
import type { AskAttribution, AskOrigin } from "@genkiai-studio/shared/ask-origin";
import type { AskOption } from "@genkiai-studio/shared/types";
import { seatUser } from "./units/identity.js";

export interface SeatRootActor {
  id: string;
  name: string;
  role: string;
}

/** 放行档位（决议 38 ①）：`once` 绑命令键、30 分钟内用一次；`1h` / `1d` 是本项目的时间窗（批准时刻起算的绝对时间）。 */
export type SeatRootGrantKind = "once" | "1h" | "1d";

export const SEAT_ROOT_ONCE_TTL_MS = 30 * 60_000;
export const SEAT_ROOT_WINDOW_MS: Record<Exclude<SeatRootGrantKind, "once">, number> = { "1h": 60 * 60_000, "1d": 24 * 60 * 60_000 };
/** helper 最多等这么久（报告 §7.1：CLI 的 Bash 工具默认 2 分钟超时，不能一直阻塞到 owner 回复）。 */
export const SEAT_ROOT_WAIT_MAX_MS = 85_000;
/**
 * 2-2 · 放行之后交给接入端的一次性执行凭据（`root.grant` 的 nonce）活多久：helper 拿到 200 当场就去读那个文件，
 * 一分钟足够盖住慢盘 / 调度抖动；过了就作废（接入端删文件、helper 也按 expiresAt 拒）—— 它不是「放行」本身，放行在 db 里。
 */
export const SEAT_ROOT_GRANT_TTL_MS = 60_000;
/** 每项目同时挂着的 root 卡上限：失控循环的第 4 张起 429，不刷屏。 */
export const SEAT_ROOT_MAX_PENDING = 3;
/** 两张表的保留期（报告 §7.1 建议 180 天）。 */
export const SEAT_ROOT_RETENTION_MS = 180 * 24 * 60 * 60_000;

/** 卡上四个按钮的**整串**标签 —— 作答按标签整串匹配（大小写不敏感），自由文本一律当拒绝。 */
export const SEAT_ROOT_OPTION_LABELS = {
  once: "Allow once",
  "1h": "Allow this project for 1 hour",
  "1d": "Allow this project for 1 day",
  deny: "Deny",
} as const;

/** 助手报上来的一条命令（决议 38 ②）：目标用户 + 完整 argv + cwd —— 三者一起构成命令键。 */
export interface SeatRootCommand {
  argv: string[];
  cwd: string | null;
  targetUser: string | null;
  /** 老 helper 只报字符串预览（没有 argv 数组 / cwd）：命令键退化为按预览算。 */
  legacyPreview?: string;
}

const MAX_ARGV_ITEMS = 256;
const MAX_ARGV_BYTES = 64 * 1024;
const MAX_PREVIEW = 300;

/**
 * 从 `/internal/seat/root` 的请求体里归一化命令：`argv` 是字符串数组（新 helper）或字符串（老 helper 的预览）。
 * 数组太长 / 太大 / 含非字符串 ⇒ null（调用方 400）。
 */
export function normalizeSeatRootCommand(body: Record<string, unknown> | null): SeatRootCommand | null {
  const raw = body?.["argv"];
  const cwdRaw = body?.["cwd"];
  const cwd = typeof cwdRaw === "string" && cwdRaw.trim() ? cwdRaw.slice(0, 4096) : null;
  const userRaw = body?.["targetUser"];
  const targetUser = typeof userRaw === "string" && userRaw.trim() ? userRaw.trim().slice(0, 64) : null;
  if (typeof raw === "string") return { argv: [], cwd, targetUser, legacyPreview: raw.slice(0, MAX_PREVIEW) };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ARGV_ITEMS) return null;
  let bytes = 0;
  for (const a of raw) {
    if (typeof a !== "string") return null;
    bytes += Buffer.byteLength(a);
    if (bytes > MAX_ARGV_BYTES) return null;
  }
  return { argv: raw as string[], cwd, targetUser };
}

function shellQuote(a: string): string {
  if (a === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a)) return a;
  return `'${a.replace(/'/g, `'\\''`)}'`;
}

/** 完整命令的 shell 形态（逐参数引号，多行参数原样保留 —— 卡片正文 `pre-wrap`）。 */
export function commandText(cmd: SeatRootCommand): string {
  if (cmd.legacyPreview !== undefined && cmd.argv.length === 0) return cmd.legacyPreview;
  const body = cmd.argv.map(shellQuote).join(" ");
  return cmd.targetUser ? `-u ${cmd.targetUser} ${body}` : body;
}

/** 审计 / 日志用的短预览（≤ 300 字符，截断加省略号）。 */
export function commandPreview(cmd: SeatRootCommand): string {
  const text = commandText(cmd).replace(/\s+/g, " ");
  return text.length > MAX_PREVIEW ? `${text.slice(0, MAX_PREVIEW - 1)}…` : text;
}

/** 命令键 = sha256(目标用户, argv, cwd)：argv / cwd / 目标用户任一不同就不命中一次性放行（决议 38 ②）。 */
export function commandKey(projectId: string, cmd: SeatRootCommand): string {
  const payload = cmd.legacyPreview !== undefined && cmd.argv.length === 0
    ? ["legacy", projectId, cmd.legacyPreview, cmd.cwd ?? ""]
    : ["v1", projectId, cmd.targetUser ?? "root", cmd.argv, cmd.cwd ?? ""];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export type SeatRootWrapper = { kind: "none" } | { kind: "shell" | "switch" | "passthrough"; via: string };

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const SWITCHERS = new Set(["su", "runuser", "sudo", "doas"]);
const PASSTHROUGH = new Set(["env", "nohup", "setsid", "timeout", "nice", "ionice", "stdbuf", "chroot", "unshare", "nsenter", "flock", "script"]);

/**
 * 包一层的命令要在卡上醒目标出（报告 §7.1 ②）：批准 `bash -c '…'` 批准的其实是里面整段脚本；`su` / `runuser`
 * 换了身份再跑；`env` / `nohup` / `timeout` 之类透传后面那条命令。只看 argv[0] 的 basename（含 `-s` shell 形态 helper
 * 已展开成 `/bin/bash -c …`）。
 */
export function wrapperOf(argv: string[]): SeatRootWrapper {
  const first = argv[0];
  if (!first) return { kind: "none" };
  const base = first.split("/").pop() ?? first;
  if (SHELLS.has(base)) return argv.slice(1).some((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) || argv.length === 1 ? { kind: "shell", via: base } : { kind: "passthrough", via: base };
  if (SWITCHERS.has(base)) return { kind: "switch", via: base };
  if (PASSTHROUGH.has(base)) return { kind: "passthrough", via: base };
  return { kind: "none" };
}

/**
 * 这一轮是**替谁**跑的（userId）；解析不出 = null（cron / gate 对账 / review 钮 / local / staff 都没有"人"）。
 * autorun 只在引擎席成立：对话席的 nonce 不可能挂着 autorun 归属，真挂了也不拿 run 的启动者去冒充。
 * 2026-09-25 起这个人不是放行判据（卡才是），只写在卡上与审计里。
 */
export function seatRootActorId(input: { seat: "engine" | "chat"; attribution: AskAttribution; runStarterId: string | null }): string | null {
  const a = input.attribution;
  if (a.origin === "chat" || a.origin === "engine-chat") return (a.askerId ?? "").trim() || null;
  if (a.origin === "autorun" && input.seat === "engine") return (input.runStarterId ?? "").trim() || null;
  return null;
}

/** 卡上「Requested by」那一行：人名 + 角色，或 Auto-Run / 定时任务 / 引擎轮的说法。 */
export function describeSeatRootActor(actor: SeatRootActor | null, attribution: AskAttribution): string {
  const label = (attribution.label ?? "").trim();
  switch (attribution.origin) {
    case "chat":
    case "engine-chat":
      return actor ? `${actor.name} (${actor.role})` : label ? `${label} (unknown account)` : "an unidentified chat turn";
    case "autorun":
      return actor ? `Auto-Run, started by ${actor.name} (${actor.role})` : "Auto-Run (starter unknown)";
    case "cron":
      return label ? `Scheduled task "${label}" (nobody is watching)` : "a scheduled task (nobody is watching)";
    case "engine":
      return "an engine turn Studio started (phase reconcile / review button)";
    case "staff":
      return actor ? `the Assistant of ${actor.name}` : "an Assistant turn";
    case "local":
      return "Studio itself";
  }
}

export type SeatRootAnswer = { kind: SeatRootGrantKind } | { kind: "deny"; reason: string } | { kind: "withdrawn"; reason: string };

/** 作答解析：标签整串匹配（大小写不敏感、首尾空白）；`EXPIRED:` 开头 = 宿主撤卡；其它一律拒绝、原话入审计。 */
export function parseSeatRootAnswer(answer: string): SeatRootAnswer {
  const text = answer.trim();
  if (text.startsWith("EXPIRED:")) return { kind: "withdrawn", reason: text };
  const lower = text.toLowerCase();
  for (const kind of ["once", "1h", "1d"] as const) {
    if (lower === SEAT_ROOT_OPTION_LABELS[kind].toLowerCase()) return { kind };
  }
  return { kind: "deny", reason: text };
}

export interface SeatRootCardInput {
  projectName: string;
  requestedBy: string;
  origin: AskOrigin;
  /** 聊天里最近一句人话（这一轮在做什么）；没有就不写。 */
  latestHuman: string | null;
  cmd: SeatRootCommand;
}

/** 卡面（决议 38 ①）：项目、发起人、最近一句人话、完整命令、cwd、目标用户、包层警示、两档时间窗的含义。 */
export function buildSeatRootCard(input: SeatRootCardInput): { header: string; question: string; options: AskOption[] } {
  const wrap = wrapperOf(input.cmd.argv);
  const lines: string[] = [
    `A turn in "${input.projectName}" is asking to run a command as root on this Space's host.`,
    ``,
    `Requested by: ${input.requestedBy}`,
  ];
  if (input.latestHuman) lines.push(`Latest request in chat: ${input.latestHuman}`);
  lines.push(``, `Command (runs as ${input.cmd.targetUser ?? "root"}):`, `  ${commandText(input.cmd).split("\n").join("\n  ")}`);
  lines.push(`Working directory: ${input.cmd.cwd ?? "(not reported by an older helper)"}`);
  if (wrap.kind === "shell") lines.push(``, `⚠ WRAPPED COMMAND (${wrap.via} -c): approving runs the entire script inside it, not just the first word.`);
  else if (wrap.kind === "switch") lines.push(``, `⚠ WRAPPED COMMAND (${wrap.via}): it switches user and runs whatever follows.`);
  else if (wrap.kind === "passthrough") lines.push(``, `⚠ WRAPPED COMMAND (${wrap.via}): approving covers the command it launches.`);
  lines.push(
    ``,
    `"Allow once" covers exactly this command in this directory, valid for 30 minutes, single use.`,
    `The 1-hour / 1-day options let EVERY turn in this project — whoever starts it — use root without asking until they expire. You can revoke them on the Status page.`,
  );
  return {
    header: "Root request · sudo",
    question: lines.join("\n"),
    options: [
      { label: SEAT_ROOT_OPTION_LABELS.once, description: "This exact command in this directory only; 30 minutes, single use" },
      { label: SEAT_ROOT_OPTION_LABELS["1h"], description: "Any root command from any turn in this project for the next hour" },
      { label: SEAT_ROOT_OPTION_LABELS["1d"], description: "Any root command from any turn in this project for the next 24 hours" },
      { label: SEAT_ROOT_OPTION_LABELS.deny, description: "Refuse; the turn is told root was declined" },
    ],
  };
}

/**
 * 2026-09-10 · **调用进程树必须是本轮自己起的**（AUDIT cfd65326 #1 的另一半）。nonce 与席位进程同生死、跨轮不换（对话席持久、
 * 引擎席同一条流也跨轮），于是员工轮里留下的后台进程可以一直等到主人开轮、顶着主人的归属来要 root。轮活性位堵不住这一条 ——
 * 那时轮确实活着。堵它的是**内核背书的时间**：助手沿 /proc 取「席位 CLI 直接子进程」（本次调用所在的工具子树的根）的
 * 起始时刻，Studio 与本轮起点比：子树比本轮早起 ⇒ 不是本轮起的 ⇒ 拒。容差 1.5s 吃时钟粒度（/proc/uptime 10ms 级）。
 */
export const SUBTREE_TOLERANCE_MS = 1500;

export type SubtreeVerdict = { ok: true } | { ok: false; code: "no_subtree_time" | "no_turn_time" | "stale_subtree"; message: string };

export function subtreeVerdict(subtreeStartedAt: unknown, turnBeganAt: number | null): SubtreeVerdict {
  if (typeof subtreeStartedAt !== "number" || !Number.isFinite(subtreeStartedAt)) {
    return { ok: false, code: "no_subtree_time", message: "the root helper did not report when the calling process tree started — refusing" };
  }
  if (!turnBeganAt) return { ok: false, code: "no_turn_time", message: "the current turn has no recorded start time — refusing" };
  if (subtreeStartedAt + SUBTREE_TOLERANCE_MS < turnBeganAt) {
    const ago = Math.max(1, Math.round((turnBeganAt - subtreeStartedAt) / 1000));
    return {
      ok: false,
      code: "stale_subtree",
      message: `this command comes from a process tree started ${ago}s before the current turn began; root is only available to processes the current turn itself started.`,
    };
  }
  return { ok: true };
}

/** 席位提示词里的那一段：只在租户席位形态（`STUDIO_EXEC_USER` 设了）注入；母舰 / 开发态没有这条通道，不留死指针。 */
export function buildSeatRootContext(): string {
  if (!seatUser()) return "";
  return `## Root on this Space (owner approval per request)

The seat user here has no general sudo, and that is deliberate: seats on this machine must not be able to reach root on their own. Instead, \`sudo <command>\` in your shell goes through a Studio-gated helper that shows the **Space owner** an approval card (project, who started this turn, the full command, its working directory) and waits up to about 85 seconds for their answer. The owner can allow just that command, allow root for this project for 1 hour or 1 day, or deny. Every request and decision is logged. This applies to every turn — the owner's own, a teammate's, Auto-Run and scheduled turns alike.

- If the helper prints "root pending" (exit code 75), the card was sent but not answered yet. Do NOT retry in a loop: say in your reply that root approval is pending, finish what you can without root, and run the **exact same command from the same directory** again once the owner has approved (an "Allow once" approval is bound to that command and directory, valid 30 minutes, single use). A different command or directory needs a new approval.
- If it prints "root refused", the owner declined: say so plainly and do not work around it. Never ask people to run commands by hand on the host.
- Use root for host-level work the owner asked for — docker, apt, systemd, files outside the project. Prefer a non-root way when one exists, keep host changes minimal and reversible, and say in your reply what you changed on the host. For host-level installs the owner explicitly asked for, this supersedes the "no installing packages" line of your write policy.
- NEVER propose or run adding the seat user to the docker group, to sudoers, or editing sudoers — that is exactly the hole the helper exists to avoid, and the next host migration would undo it anyway.
- Stateful services on the tenant data volume (a database, a queue, docker containers with bind mounts under it): the volume is a local disk mounted at the tenant root, and systemd unmounts it at shutdown after stopping every unit that depends on it. Give every such unit \`RequiresMountsFor=<tenant root>\` (for docker, a drop-in on docker.service) so it starts only after the volume is mounted and is stopped before the unmount under its own \`TimeoutStopSec\`; a unit that only says \`After=<the mount unit>\` starts in the right order but has no stop ordering, so a slow clean shutdown can be cut short. If a clean stop takes longer than 90 s, raise \`TimeoutStopSec\` on that unit rather than fighting the platform. Use \`Wants=\` rather than \`Requires=\` for anything optional so a missing dependency never blocks the boot.
- It works only from inside this turn's own process tree (not from detached/background processes).`;
}
