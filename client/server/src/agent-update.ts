/**
 * 4-4 · 控制面这一侧的接入端包更新（E15 / D21 的第三步「推接入端包到工作机」，威胁模型 S13）。
 *
 * - **版本协商**：每条链路 hello 时把接入端报的打包戳（`agent.sha` / `dirty`）与这份发布里的接入端包（`<repoRoot>/client/agent/dist/version.json`）
 *   对拍 —— 判据只有 `agentUpdateDecision` 一处：同一份 ⇒ `current`；不同且接入端声明了 `agent.update` ⇒ 推；没声明 / 没报戳（4-4 之前的接入端）⇒
 *   `stale`：席位照常在旧接入端上跑（协议按能力位协商，PROTOCOL §7），Status 页与一条 owner 通知说清「要人重装」—— 工作机停在旧版本时仍能工作，
 *   或给出明确提示（4-4 验收 / E6），绝不静默。
 * - **推**：4-2 的 package-tar.ts 打的 tar（发布树不变 ⇒ 进程内一次）、这个槽位的钥匙（agent-signing.ts）签它的 sha256 →
 *   `agent.update.offer`（接入端先验签）→ `agent.update.chunk`（按 PROC_OUT_FRAME_MAX_BYTES 切块，与 proc.out 同一个数）→ `agent.update.commit`
 *   （接入端核摘要、装、回执之后换本体）。回执之后等**同一台机器**的下一个 hello：报的 sha = 发布的 ⇒ `updated`；还是旧的 / 等不到 ⇒ `failed`（说为什么）。
 * - 只在拆分形态推（`enabled` = `workMachineRemote()`）：同机形态的本机接入端随 Studio 走（Restart services 一起换），从不推。
 * - **账按（机器，目标 sha）记，不按链路**（`attempts`）：推失败之后对同一台机器、同一个目标冷却 `PUSH_RETRY_COOLDOWN_MS` 再试 —— 接入端每次重连都
 *   推一遍几 MiB 的 tar 没有意义（失败的原因不会在一次重连里自己变好）；owner 通知按（机器，目标，失败码）一次，同一个原因不反复吵。一次只推一台：
 *   推着的时候来的链路排队（`queued`，按机器留最新的一条），推完再看 —— 不记账、不丢；被自己的重连顶掉的那次推送（新链路已排队）不算失败，
 *   新链路的 hello 才是事实。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AGENT_PACKAGE_LAYOUT, agentUpdateCommitOf, isReleaseVersion, PROC_OUT_FRAME_MAX_BYTES } from "@genkiai-studio/shared/agent-protocol";
import { LinkError } from "@genkiai-studio/shared/agent-link";
import type { AgentUpdateView } from "@genkiai-studio/shared/types";
import type { AgentLinkHost } from "./agent-client/link-host.js";
import { agentPackageTarFor, type AgentPackageTar } from "./agent-client/package-tar.js";
import { agentSignerFor, type AgentSigner } from "./agent-signing.js";
import { createLogger } from "./log.js";

const log = createLogger("agent-update");

/** offer 的回执（验签是本地一次 crypto）与 commit 的回执（解 tar、逐文件算 sha256、切链接：几秒；慢盘留余量）。 */
const OFFER_TIMEOUT_MS = 30_000;
const COMMIT_TIMEOUT_MS = 5 * 60_000;
/** commit 回执之后等接入端换本体、以新戳 hello 的上限：同一个进程里 import 一个文件、重拨一次，几秒的事。 */
export const SWAP_WAIT_MS = 60_000;
/** 推失败之后对同一台机器、同一个目标再试的冷却（文件头）。 */
export const PUSH_RETRY_COOLDOWN_MS = 10 * 60_000;

export interface LocalAgentBuild {
  sha: string;
  dirty: boolean;
}

/** 这份发布里接入端本体的打包戳（`client/agent/dist/version.json`）；没有 / 坏了 ⇒ null（发布树没带接入端包）。 */
export function localAgentBuild(repoRoot: string): LocalAgentBuild | null {
  try {
    const v = JSON.parse(readFileSync(resolve(repoRoot, "client/agent", AGENT_PACKAGE_LAYOUT.version), "utf8")) as { sha?: unknown; dirty?: unknown };
    return typeof v.sha === "string" ? { sha: v.sha, dirty: v.dirty === true } : null;
  } catch {
    return null;
  }
}

export type AgentUpdateDecision = { kind: "current" } | { kind: "push" } | { kind: "stale"; why: string };

/**
 * 版本协商的唯一判据：接入端此刻的戳 vs 这份发布的戳。`sha` 没报 = 构建机上没有 git 的包：只能由人重装（install-agent.sh），文案直接说。
 */
export function agentUpdateDecision(local: LocalAgentBuild, hello: { sha: string | null; dirty: boolean | null }): AgentUpdateDecision {
  if (!hello.sha) return { kind: "stale", why: "it did not report a build stamp (it predates push updates) — reinstall it with install-agent.sh" };
  if (hello.sha === local.sha && (hello.dirty ?? false) === local.dirty) return { kind: "current" };
  return { kind: "push" };
}

export interface SignedAgentPackage {
  version: string;
  /** 包里接入端本体的打包 sha。 */
  sha: string;
  tar: Buffer;
  sha256: string;
  sig: string;
}

export type PushOutcome = { ok: true; version: string } | { ok: false; code: string; message: string };

/** 推的那一侧只用到链路的这几样（冒烟可以换一条假链路）。 */
export type PushLink = Pick<AgentLinkHost, "request" | "notify" | "machineId" | "noteBadReply">;

/** offer → chunk… → commit（PROTOCOL §4.8）。接入端拒了 ⇒ 它的码与话原样带回；链路半路关了 ⇒ EUNREACHABLE。 */
export async function pushAgentPackage(link: PushLink, pkg: SignedAgentPackage): Promise<PushOutcome> {
  const fail = (err: unknown): PushOutcome => ({ ok: false, code: err instanceof LinkError ? err.code : "EIO", message: (err instanceof Error ? err.message : String(err)).slice(0, 600) });
  try {
    await link.request("agent.update.offer", { version: pkg.version, sha: pkg.sha, sha256: pkg.sha256, bytes: pkg.tar.length, sig: pkg.sig }, OFFER_TIMEOUT_MS);
  } catch (err) {
    return fail(err);
  }
  for (let off = 0; off < pkg.tar.length; off += PROC_OUT_FRAME_MAX_BYTES) {
    if (!link.notify("agent.update.chunk", { off, data: pkg.tar.subarray(off, off + PROC_OUT_FRAME_MAX_BYTES).toString("base64") })) {
      return { ok: false, code: "EUNREACHABLE", message: `link to ${link.machineId} closed while streaming the package` };
    }
  }
  let reply: Record<string, unknown>;
  try {
    reply = await link.request("agent.update.commit", {}, COMMIT_TIMEOUT_MS);
  } catch (err) {
    return fail(err);
  }
  const committed = agentUpdateCommitOf(reply);
  if (!committed) {
    link.noteBadReply("agent.update.commit", "version missing or malformed");
    return { ok: false, code: "EBADFRAME", message: "the agent acknowledged the package with a malformed reply" };
  }
  return { ok: true, version: committed.version };
}

export interface AgentUpdaterDeps {
  /** 这份发布的根（`client/agent/dist/…` 在它下面；package-tar.ts 也从它打包）。 */
  repoRoot: string;
  /** 这个槽位的数据目录（签名钥匙 `agent-signing.key` 在它下面）。 */
  dataDir: string;
  /** 拆分形态才推（`workMachineRemote()`）；同机形态 = `off`。 */
  enabled: boolean;
  /** owner 通知（推不上去 / 老接入端要人重装）：每台机器、每个目标 sha、每种失败码一次。不给 ⇒ 只记日志。 */
  notify?: (body: string) => void;
  /** 视图变了（4-6：studio.ts 据此当场给 relay 发一帧 status —— Push updates 的第三步进度不等下一次 45 s 心跳）。 */
  onChange?: () => void;
  /** 冒烟换掉：包 tar / 签名器 / 等换本体的上限 / 失败后的冷却。 */
  tar?: () => Promise<AgentPackageTar>;
  signer?: () => AgentSigner;
  swapWaitMs?: number;
  retryCooldownMs?: number;
}

/** hello 上的那几样（`AgentLinkHost.info` 的子集）；`isClosed` 只在排队的链路轮到时看一眼、`onClose` 让推包途中链路断掉时裁决当场落成 replaced（假链路都可以不给）。 */
export type UpdateLink = PushLink & { info: { sha: string | null; dirty: boolean | null }; isClosed?: boolean; onClose?: (cb: (reason: string) => void) => () => void };

/**
 * 一条链路在版本协商上的**裁决**（studio.ts 的开机 / 重连对账等它，等的期间引擎锁着）：
 *  - `stays`    接下来做生意的就是这条链路（接入端已是本版 / 太老推不上 / 推失败留在旧版 / 装上了但没换本体 / 同机形态不推）——
 *               会话对账、重放排队的 @ 都在它上面做；
 *  - `replaced` 这条链路会被（已被）换掉：包推上去接入端换本体重连，或推着的时候它自己断了 —— 别在它上面起任何东西，等新链路的 hello 再来一遍。
 * 没有第三种值：裁决没下之前 promise 不 resolve。2026-10-04 saturn：开机对账完成即重放排队的 @，而推包排在同一时刻 —— 那一瞬 spawn 的引擎
 * 死在 agent link lost、用户只看到 Turn failed。链路「连上」与「可以在它上面开工」从此是两件事。
 */
export type LinkVerdict = "stays" | "replaced";

interface PendingVerdict {
  link: UpdateLink;
  promise: Promise<LinkVerdict>;
  resolve: (v: LinkVerdict) => void;
  off: (() => void) | null;
}

/** 一台机器对一个目标 sha 的账（键 `<machineId>@<sha>`）：最近一次推失败的时刻（冷却从它算；0 = 还没失败过）+ 已通知过 owner 的失败码。 */
interface Attempt {
  failedAt: number;
  notified: Set<string>;
}

export class AgentUpdater {
  private state: AgentUpdateView | null = null;
  private readonly attempts = new Map<string, Attempt>();
  /** commit 回执之后等换本体的那台机器（新 hello 来了按它判 updated / failed）。 */
  private awaiting: { machine: string; sha: string; version: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private pushing: Promise<void> | null = null;
  /** 推着的时候来的链路（按机器，后来的顶掉先来的）：推完再看它们。 */
  private readonly queued = new Map<string, UpdateLink>();
  /** 裁决还没下的链路（按机器一条：推着包 / 等换本体 / 排在别的机器后面）。 */
  private readonly open = new Map<string, PendingVerdict>();

  constructor(private readonly deps: AgentUpdaterDeps) {}

  view(): AgentUpdateView | null {
    return this.state;
  }

  stop(): void {
    if (this.awaiting) clearTimeout(this.awaiting.timer);
    this.awaiting = null;
    this.queued.clear();
    for (const entry of [...this.open.values()]) this.settle(entry, "replaced");
  }

  /** 这台机器此刻有没有一条链路的裁决还开着（studio.ts 期间把引擎锁上）。 */
  settling(machineId: string): boolean {
    return this.open.has(machineId);
  }

  /**
   * 每条链路 hello 之后（`onWorkAgentUp`）：返回这条链路的裁决（`LinkVerdict`）。什么都不用推的当场 resolve；要推的等推完 / 等换本体的结果；
   * 推着的时候同一台机器又来一条 hello ⇒ 旧链路 `replaced`（新的接着按自己的 hello 判）。
   */
  onLinkUp(link: UpdateLink): Promise<LinkVerdict> {
    const prior = this.open.get(link.machineId);
    if (prior && prior.link !== link) this.settle(prior, "replaced");
    const now = this.evaluate(link);
    if (now) {
      this.settleLink(link, now); // 排过队的链路轮到时第二次进来：第一次留下的裁决在这里落
      return Promise.resolve(now);
    }
    const existing = this.open.get(link.machineId);
    if (existing && existing.link === link) return existing.promise;
    let resolve!: (v: LinkVerdict) => void;
    const promise = new Promise<LinkVerdict>((r) => (resolve = r));
    const entry: PendingVerdict = { link, promise, resolve, off: null };
    this.open.set(link.machineId, entry);
    entry.off = link.onClose?.(() => this.settle(entry, "replaced")) ?? null;
    if (link.isClosed) this.settle(entry, "replaced");
    return promise;
  }

  /** 同步能定的那部分：定得了 ⇒ 裁决；推起来了 / 排队了 ⇒ null（裁决随推送的结果落）。 */
  private evaluate(link: UpdateLink): LinkVerdict | null {
    if (!this.deps.enabled) {
      this.set("off", null, "same-machine form: the local agent is restarted with Studio, nothing to push");
      return "stays";
    }
    const local = localAgentBuild(this.deps.repoRoot);
    if (!local || !local.sha) {
      this.set("off", null, "this release carries no agent package build stamp (client/agent/dist/version.json) — nothing to push");
      return "stays";
    }
    const key = attemptKey(link, local);
    const waiting = this.awaiting;
    if (waiting && waiting.machine === link.machineId) {
      clearTimeout(waiting.timer);
      this.awaiting = null;
      if (link.info.sha === waiting.sha) {
        log.info("work machine agent updated", { machineId: link.machineId, version: waiting.version, sha: waiting.sha });
        this.attempts.delete(key);
        this.set("updated", local.sha, `agent package ${waiting.version} installed and running (build ${waiting.sha})`);
        return "stays";
      }
      this.fail(link, local, "swap", `package ${waiting.version} was installed but the agent still reports build ${link.info.sha ?? "unknown"} — the swap did not happen; see the work machine's agent log`);
      return "stays";
    }
    const decision = agentUpdateDecision(local, link.info);
    if (decision.kind === "current") {
      this.attempts.delete(key);
      this.set("current", local.sha, `agent runs this release's build ${local.sha}`);
      return "stays";
    }
    if (decision.kind === "stale") {
      const detail = `agent is behind this release (${local.sha}): ${decision.why}`;
      log.warn("work machine agent is stale and cannot be updated over the link", { machineId: link.machineId, agentSha: link.info.sha, release: local.sha });
      this.set("stale", local.sha, detail);
      this.note(key, "stale", `Work machine ${link.machineId}: ${detail}. Seats keep running on the old agent.`);
      return "stays";
    }
    if (this.pushing) {
      this.queued.set(link.machineId, link); // 一次只推一台：推完再看这条（不记账）
      return null;
    }
    const cooldown = this.deps.retryCooldownMs ?? PUSH_RETRY_COOLDOWN_MS;
    const sinceFailure = Date.now() - (this.attempts.get(key)?.failedAt ?? 0);
    if (sinceFailure < cooldown) {
      log.info("work machine agent is behind this release but the last push to it failed recently — not pushing again yet", { machineId: link.machineId, release: local.sha, retryInMs: cooldown - sinceFailure });
      return "stays";
    }
    this.pushing = this.push(link, local).finally(() => {
      this.pushing = null;
      for (const [machine, queued] of [...this.queued]) {
        this.queued.delete(machine);
        if (queued.isClosed) this.settleLink(queued, "replaced");
        else void this.onLinkUp(queued);
      }
    });
    return null;
  }

  private settle(entry: PendingVerdict, verdict: LinkVerdict): void {
    if (this.open.get(entry.link.machineId) === entry) this.open.delete(entry.link.machineId);
    entry.off?.();
    entry.off = null;
    entry.resolve(verdict);
  }

  private settleLink(link: UpdateLink, verdict: LinkVerdict): void {
    const entry = this.open.get(link.machineId);
    if (entry && entry.link === link) this.settle(entry, verdict);
  }

  private async push(link: UpdateLink, local: LocalAgentBuild): Promise<void> {
    log.info("work machine agent is behind this release — pushing the agent package", { machineId: link.machineId, agentSha: link.info.sha, release: local.sha });
    this.set("pushing", local.sha, `pushing this release's agent package (build ${local.sha}) to ${link.machineId}; the agent runs build ${link.info.sha ?? "unknown"}`);
    let pkg: SignedAgentPackage;
    try {
      const tar = await (this.deps.tar ?? (() => agentPackageTarFor(this.deps.repoRoot)))();
      const version = tar.version ?? `agent-${local.sha}`;
      if (!isReleaseVersion(version)) throw new Error(`release version ${JSON.stringify(version)} is not a safe release name`);
      const signer = (this.deps.signer ?? (() => agentSignerFor(this.deps.dataDir)))();
      pkg = { version, sha: local.sha, tar: tar.bytes, sha256: tar.sha256, sig: signer.sign(tar.sha256) };
    } catch (err) {
      return this.fail(link, local, "prepare", `cannot prepare the agent package: ${err instanceof Error ? err.message : String(err)}`);
    }
    const out = await pushAgentPackage(link, pkg);
    if (!out.ok) {
      // 这台机器在推送途中重连了（新链路已排队）⇒ 这次推送是被顶掉的，不是被拒的：不记账、不吵 owner，推完看新链路的 hello
      if (this.queued.has(link.machineId)) {
        log.info("agent package push interrupted by the machine reconnecting — re-evaluating on its new link", { machineId: link.machineId, release: local.sha, code: out.code });
        return void this.settleLink(link, "replaced");
      }
      return this.fail(link, local, out.code, `push refused (${out.code}): ${out.message}`);
    }
    // 装好了：接入端接着换本体、以新戳重新 hello —— 等那一次
    const timer = setTimeout(() => {
      if (this.awaiting?.timer !== timer) return;
      this.awaiting = null;
      this.fail(link, local, "timeout", `package ${out.version} was installed but the agent did not reconnect with build ${local.sha} within ${Math.round((this.deps.swapWaitMs ?? SWAP_WAIT_MS) / 1000)} s`);
    }, this.deps.swapWaitMs ?? SWAP_WAIT_MS);
    timer.unref();
    this.awaiting = { machine: link.machineId, sha: local.sha, version: out.version, timer };
    this.set("pushing", local.sha, `agent package ${out.version} installed on ${link.machineId}; waiting for the agent to switch to build ${local.sha}`);
  }

  /** 推送 / 换本体失败：视图 failed、账上记时刻（冷却从此算）、owner 按失败码通知一次。失败的每一种都是「没换本体、这条链路留着做生意」⇒ 裁决 stays。 */
  private fail(link: UpdateLink, local: LocalAgentBuild, code: string, detail: string): void {
    log.warn("work machine agent update failed", { machineId: link.machineId, agentSha: link.info.sha, release: local.sha, code, detail });
    this.set("failed", local.sha, detail);
    this.attempt(attemptKey(link, local)).failedAt = Date.now();
    this.note(attemptKey(link, local), code, `Work machine ${link.machineId}: agent update to build ${local.sha} failed — ${detail}. Seats keep running on the old agent (build ${link.info.sha ?? "unknown"}).`);
    this.settleLink(link, "stays");
  }

  private attempt(key: string): Attempt {
    let a = this.attempts.get(key);
    if (!a) this.attempts.set(key, (a = { failedAt: 0, notified: new Set() }));
    return a;
  }

  /** owner 通知：同一台机器、同一个目标、同一个码只一次。 */
  private note(key: string, code: string, body: string): void {
    const a = this.attempt(key);
    if (a.notified.has(code)) return;
    a.notified.add(code);
    this.deps.notify?.(body);
  }

  private set(state: AgentUpdateView["state"], release: string | null, detail: string | null): void {
    this.state = { state, release, detail, at: Date.now() };
    this.deps.onChange?.();
  }
}

const attemptKey = (link: Pick<UpdateLink, "machineId">, local: LocalAgentBuild): string => `${link.machineId}@${local.sha}`;

// ─── 进程级单例（status-agent.ts 读视图；studio.ts 起停）─────────────────────────

let current: AgentUpdater | null = null;

export function startAgentUpdater(deps: AgentUpdaterDeps): AgentUpdater {
  current?.stop();
  current = new AgentUpdater(deps);
  return current;
}

export function agentUpdateView(): AgentUpdateView | null {
  return current?.view() ?? null;
}
