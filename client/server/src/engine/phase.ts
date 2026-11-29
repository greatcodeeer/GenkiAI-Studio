/**
 * PhaseManager — 项目阶段状态机（服务端硬门禁）。
 *
 * 设计原则：状态放 harness，prompt 只描述当前阶段该做的事。
 *  - 唯一事实源：kv `phase:{projectId}`；STATUS.md 的 Phase/Checkpoint 行由服务端镜像写入，
 *    模型可读不可批（它写了也会在下次镜像时被纠正）。
 *  - 前进只有一条路：模型经 phase_gate 工具请求 → 人在 UI 上 Approve → 这里记录并切换。
 *  - 回拨（regress）由人经 stepper 触发，模型无权。
 *  - 队列语义（2026-07 起）：PLAN.md 是执行的唯一账本（AI 按序推进、勾 Acceptance，
 *    Steps 面板实时渲染）；队列只承接计划外增量（bug / 后续调整 / 协作确认项），
 *    由 Auto-Run 消化。Gate C 不向队列灌任务——单一账本，无对账问题。
 */
import { join } from "node:path";
import type { GateId, PhaseState, ProjectPhase } from "@genkiai-studio/shared/types";
import { PHASE_ORDER } from "@genkiai-studio/shared/types";
import type { StudioDb } from "../db.js";
import type { ProjectRecord } from "../projects.js";
import { createLogger } from "../log.js";
import { isUnitFsAbsent, unitFsFor } from "../units/fs.js";

const log = createLogger("phase");
const LEGACY_STATUS_SEED_MIGRATION = "migration:phase-status-seed-reconcile-v1";

/** gate → 目标阶段（A/B/C 都是记录闸，不切阶段；进 DEVELOP 走独立的 develop 确认闸——
 *  C 批准后服务端把 PLAN.md 发进聊天，用户看过实际文件、批 develop 闸才真正开工。
 *  design 是回拨闸（2026-07-12）：批准 = 回到 DESIGN 且清 A/B/C，与步进器人肉回拨同语义。 */
const GATE_TRANSITIONS: Record<GateId, ProjectPhase | null> = {
  A: null,
  B: null,
  C: null,
  design: "design",
  develop: "develop",
  verify: "verify",
  deploy: "deploy",
  maintain: "maintain",
};

export const GATE_LABEL: Record<GateId, string> = {
  A: "Gate A · Requirement Truth",
  B: "Gate B · Architecture",
  C: "Gate C · Execution Plan",
  design: "Re-enter DESIGN",
  develop: "Enter DEVELOP",
  verify: "Enter VERIFY",
  deploy: "Enter DEPLOY",
  maintain: "Enter MAINTAIN",
};

export interface PhaseDeps {
  db: StudioDb;
}

/** 2026-09-24 uid 隔离：STATUS.md 在项目单元 0700 的树里，读写一律经 `unitFsFor(record.path)`（关着 = 平台直连）。
 *  决议 33：`present=false` 只对应 ENOENT / ENOTDIR；在但没合法声明 ⇒ `phase: null`；其它读错误（EACCES / 助手不通 …）
 *  **抛**——播种 / 对账不能把故障当"没有 STATUS.md"持久化成错的阶段。 */
interface StatusPhaseProbe {
  present: boolean;
  phase: ProjectPhase | null;
}
async function readStatusPhase(record: ProjectRecord): Promise<StatusPhaseProbe> {
  const statusPath = join(record.path, "STATUS.md");
  let status: string;
  try {
    status = await unitFsFor(record.path).readFile(statusPath, "utf-8");
  } catch (err) {
    if (isUnitFsAbsent(err)) return { present: false, phase: null };
    throw err;
  }
  const declared = status.match(
    /^\s*(?:#{1,4}\s*)?(?:[-*]\s*)?(?:Current\s+)?Phase\s*[:：]\s*(design|develop|verify|deploy|maintain)(?=$|[^a-z])/im,
  )?.[1]?.toLowerCase() as ProjectPhase | undefined;
  return { present: true, phase: declared && PHASE_ORDER.includes(declared) ? declared : null };
}

/** 存量项目首次接入阶段状态机时，优先继承 STATUS.md 已声明的真实阶段。STATUS 只在
 * kv 缺失的这一刻参与初始化；一旦物化，运行期仍严格以 kv 为唯一事实源。 */
async function initialPhaseOf(record: ProjectRecord): Promise<ProjectPhase> {
  if (record.isMain) return "maintain";
  // 读故障（非"不在"）⇒ 抛 ⇒ `seed` 不持久化、给未物化缺省，下次 stateOf 再播
  const status = await readStatusPhase(record);
  return status.phase ?? (status.present ? "maintain" : "design");
}

/** kv 还没物化时 `stateOf` 同步给出的缺省：主项目 maintain、其它 design（新建项目没有 STATUS.md，design 本就是答案）。 */
function unmaterializedDefault(record: ProjectRecord): PhaseState {
  return { phase: record.isMain ? "maintain" : "design", gates: {}, updatedAt: 0 };
}

export class PhaseManager {
  constructor(private deps: PhaseDeps) {}

  /** 阶段迁移通知（main.ts 注入）：EngineChatRouter 据此对账队列旗标——
   *  切进 maintain 后 @ 归对话助手，引擎侧攒着的 pending 必须收回。approveGate
   *  与 regress 两个迁移写入点都会触发（直改 kv 的测试路径不在此列）。 */
  onTransition: ((record: ProjectRecord) => void) | null = null;

  /** 旧初始化器把所有带 STATUS.md 的项目一律种成 MAINTAIN，且没有镜像文档或 gate。
   *  一次性修复这种已物化的不一致；标记落下后，STATUS 永不再反向覆盖 kv。 */
  async reconcileLegacyStatusSeeds(records: ProjectRecord[]): Promise<string[]> {
    if (this.deps.db.kvGet(LEGACY_STATUS_SEED_MIGRATION)) return [];
    const migrated: string[] = [];
    const unreadable: string[] = [];
    for (const record of records) {
      if (record.isMain) continue;
      let declared: ProjectPhase | null;
      try {
        declared = (await readStatusPhase(record)).phase;
      } catch (err) {
        // 决议 33：读故障不是"没声明"——这条跳过，且**不落**一次性标记（下次启动再对账）
        unreadable.push(record.id);
        log.warn("legacy phase seed reconciliation: STATUS.md unreadable; marker deferred", { project: record.id, err: String(err) });
        continue;
      }
      if (!declared || declared === "maintain") continue;
      const raw = this.deps.db.kvGet(`phase:${record.id}`);
      if (!raw) continue; // 尚未物化的项目由 stateOf 正常继承 STATUS
      try {
        const current = JSON.parse(raw) as Partial<PhaseState>;
        if (current.phase !== "maintain" || Object.keys(current.gates ?? {}).length > 0) continue;
        this.persist(record.id, { phase: declared, gates: {}, updatedAt: Date.now() });
        migrated.push(record.id);
      } catch {
        // 损坏 kv 仍交给 stateOf 的既有恢复路径，迁移不越权猜测。
      }
    }
    if (unreadable.length === 0) this.deps.db.kvSet(LEGACY_STATUS_SEED_MIGRATION, String(Date.now()));
    if (migrated.length > 0) log.info("legacy phase seeds reconciled", { projects: migrated, ...(unreadable.length > 0 ? { deferred: unreadable } : {}) });
    return migrated;
  }

  /** kv 缺省推断：存量项目继承 STATUS.md 的显式阶段；无法识别时保守按 maintain，
   *  全新项目从 design 起步。
   *  2026-09-24 uid 隔离（决议 31 ⑤）：签名保持同步（hub 的帧处理与闸回答都是同步的），但 kv 缺失时不再同步读
   *  STATUS.md —— 返回未物化的缺省（主项目 maintain / 其它 design）并异步播种（`seed`：经 `unitFsFor` 读 STATUS.md 后
   *  persist）；启动时 `primeAll` 先把存量项目全部播种完再开 hub，所以运行期几乎只会命中 kv。 */
  stateOf(record: ProjectRecord): PhaseState {
    const hit = this.materialized(record.id);
    if (hit) return hit;
    if (record.isMain) {
      // 主项目不看 STATUS.md，同步物化与今天一致
      const initial: PhaseState = { phase: "maintain", gates: {}, updatedAt: Date.now() };
      this.persist(record.id, initial);
      return initial;
    }
    void this.seed(record);
    return unmaterializedDefault(record);
  }

  private materialized(projectId: string): PhaseState | null {
    const raw = this.deps.db.kvGet(`phase:${projectId}`);
    if (!raw) return null;
    try {
      const p = JSON.parse(raw) as Partial<PhaseState>;
      if (p.phase && PHASE_ORDER.includes(p.phase)) {
        return { phase: p.phase, gates: p.gates ?? {}, updatedAt: p.updatedAt ?? 0 };
      }
    } catch {
      /* 损坏 kv → 重新物化 */
    }
    return null;
  }

  /** 同一项目同时只挂一次播种；读完 STATUS.md 后**再查一次 kv**：期间若 approveGate / regress 已经物化，以它为准。 */
  private seeding = new Map<string, Promise<PhaseState>>();

  private seed(record: ProjectRecord): Promise<PhaseState> {
    const inflight = this.seeding.get(record.id);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const phase = await initialPhaseOf(record);
        const already = this.materialized(record.id);
        if (already) return already;
        const initial: PhaseState = { phase, gates: {}, updatedAt: Date.now() };
        this.persist(record.id, initial);
        return initial;
      } catch (err) {
        log.warn("phase seed failed; using unmaterialized default", { project: record.id, err: String(err) });
        return unmaterializedDefault(record);
      } finally {
        this.seeding.delete(record.id);
      }
    })();
    this.seeding.set(record.id, task);
    return task;
  }

  /** 启动预热：把所有还没物化的项目播种完（存量项目继承 STATUS.md 的阶段，与旧的首读物化等价）。 */
  async primeAll(records: ProjectRecord[]): Promise<void> {
    await Promise.all(records.filter((r) => !this.materialized(r.id)).map((r) => (r.isMain ? Promise.resolve(this.stateOf(r)) : this.seed(r))));
  }

  private persist(projectId: string, state: PhaseState): void {
    this.deps.db.kvSet(`phase:${projectId}`, JSON.stringify(state));
  }

  /** 该闸此刻批准是否构成回拨（目标阶段早于当前）。回拨改写项目生命周期——批准权限与
   *  步进器人肉回拨对齐（仅 owner），判方向不判闸名：design 回拨、verify→develop 回环、
   *  maintain→develop 迷你环再入全在内。 */
  isPullback(record: ProjectRecord, gate: GateId): boolean {
    const target = GATE_TRANSITIONS[gate];
    if (!target) return false;
    return PHASE_ORDER.indexOf(target) < PHASE_ORDER.indexOf(this.stateOf(record).phase);
  }

  /** gate 在当前阶段是否可请求（供 /internal/gate 入口校验 + **批准时重校验**——
   *  卡片挂起期间步进器回拨/其他闸卡可能已改写世界，创建时合法 ≠ 批准时还合法）。
   *  2026-07-12 拍板全放开：任何阶段可请求任何闸（前跳/回拨都行）——批准本身是唯一门禁，
   *  每一跳都有人过目。仅拒绝无意义的原地跳转；DESIGN 内保持 A→B→C→develop 链序。 */
  gateAllowed(record: ProjectRecord, gate: GateId): { ok: boolean; reason?: string } {
    const state = this.stateOf(record);
    const target = GATE_TRANSITIONS[gate];
    if (target && target === state.phase) {
      return { ok: false, reason: `Gate ${gate} is a no-op: the project is already in phase ${state.phase.toUpperCase()}.` };
    }
    if (state.phase === "design") {
      if (gate === "B" && !state.gates.A) return { ok: false, reason: "Gate B requires Gate A approved first." };
      if (gate === "C" && !state.gates.B) return { ok: false, reason: "Gate C requires Gate B approved first." };
      if (gate === "develop" && !state.gates.C) return { ok: false, reason: "Enter DEVELOP requires Gate C (execution plan) approved first." };
    }
    return { ok: true };
  }

  /** 人点了 Approve → 记录 + 切阶段。返回新状态、是否迁移、以及迁移方向（回拨 or 前进——
   *  审计消息按方向措辞，"advanced to DESIGN" 这种反义表述是误导）。 */
  /** T240 · `askFacts`（hub 从那张 gate 卡取）：`gate approved` 是一次门禁在默认通道唯一的一行，卡的 askId / 等待时长挂在这里（其 `ask answered` 降 debug）。 */
  approveGate(record: ProjectRecord, gate: GateId, byName: string, askFacts?: { askId: string; waitMs: number; byId?: string }): { state: PhaseState; transitioned: boolean; pulledBack: boolean } {
    const state = this.stateOf(record);
    const from = state.phase;
    const now = Date.now();
    if (gate === "A" || gate === "B" || gate === "C") {
      state.gates[gate] = { by: byName, at: now };
    }
    // 回拨闸：批准回到 DESIGN = 三闸清零重新确认（与步进器人肉回拨同语义）
    if (gate === "design") state.gates = {};
    const target = GATE_TRANSITIONS[gate];
    const transitioned = target !== null && target !== state.phase;
    const pulledBack = transitioned && target !== null && PHASE_ORDER.indexOf(target) < PHASE_ORDER.indexOf(from);
    if (target) state.phase = target;
    state.updatedAt = now;
    this.persist(record.id, state);
    void this.mirrorStatusMd(record, state);
    if (transitioned) this.onTransition?.(record);
    // T240 grade#2 · 一次门禁的终局行（一次性，恒 info —— 与 hub 的 `gate not approved` 同一角色，五种结局都不按 outcome 选级）：
    // 这张 gate 卡的 `ask answered` 在 internal-ask 里折掉，askId / 等待时长 / by 由这里的 askFacts 承载
    log.info("gate approved", { project: record.id, gate, by: byName, phase: state.phase, ...(askFacts ?? {}) });
    return { state, transitioned, pulledBack };
  }

  /** 人经 stepper 回拨到更早阶段（前进被 UI/服务端双重禁止）。
   *  回到 design = 全部重新确认（清三闸）；design 内重选 design = 重置已批的闸。 */
  regress(record: ProjectRecord, target: ProjectPhase): PhaseState | null {
    const state = this.stateOf(record);
    const designGateReset = target === "design" && state.phase === "design" && Object.keys(state.gates).length > 0;
    if (!designGateReset && PHASE_ORDER.indexOf(target) >= PHASE_ORDER.indexOf(state.phase)) return null;
    state.phase = target;
    if (target === "design") state.gates = {};
    state.updatedAt = Date.now();
    this.persist(record.id, state);
    void this.mirrorStatusMd(record, state);
    this.onTransition?.(record);
    log.info("phase regressed", { project: record.id, target });
    return state;
  }

  // ── STATUS.md 镜像（服务端拥有 Phase/Checkpoint 行的写权）─────────────────

  /** 每项目一条串行链：approveGate / regress 连发时镜像按迁移顺序落盘（各处 `void` 调用、不阻塞帧处理），
   *  最后写出的必是最后一次迁移的 state；写失败只 warn（链不断）。入参先快照，调用方随后再改 state 也不影响这次镜像。 */
  private mirrorChain = new Map<string, Promise<void>>();

  mirrorStatusMd(record: ProjectRecord, state: PhaseState): Promise<void> {
    const snap: PhaseState = { phase: state.phase, gates: { ...state.gates }, updatedAt: state.updatedAt };
    const prev = this.mirrorChain.get(record.id) ?? Promise.resolve();
    const next = prev.then(() => this.writeStatusMirror(record, snap));
    this.mirrorChain.set(record.id, next);
    void next.then(() => {
      if (this.mirrorChain.get(record.id) === next) this.mirrorChain.delete(record.id);
    });
    return next;
  }

  private async writeStatusMirror(record: ProjectRecord, state: PhaseState): Promise<void> {
    const path = join(record.path, "STATUS.md");
    const fs = unitFsFor(record.path);
    const gateLine = (g: "A" | "B" | "C") => {
      const rec = state.gates[g];
      return rec ? `approved (${rec.by}, ${new Date(rec.at).toISOString().slice(0, 16).replace("T", " ")} UTC)` : "pending";
    };
    const patch: Record<string, string> = {
      Phase: state.phase.toUpperCase(),
      "Checkpoint A": gateLine("A"),
      "Checkpoint B": gateLine("B"),
      "Checkpoint C": gateLine("C"),
    };
    try {
      let content: string;
      let existing: string | null;
      try {
        existing = await fs.readFile(path, "utf-8");
      } catch (err) {
        if (!isUnitFsAbsent(err)) throw err; // 决议 33：读故障 ⇒ 走下面的 warn，不拿模板盖掉读不到的文件
        existing = null;
      }
      if (existing !== null) {
        content = existing;
        for (const [field, value] of Object.entries(patch)) {
          const re = new RegExp(`^(#{1,4}\\s*${field}\\s*[:：]\\s*).*$`, "mi");
          if (re.test(content)) {
            content = content.replace(re, `$1${value}`);
          } else {
            // 缺行 → 插到 Phase 行后（Phase 行必在，否则插到文件头部标题后）
            const anchor = content.match(/^#{1,4}\s*Phase\s*[:：].*$/mi);
            const line = `## ${field}: ${value}`;
            content = anchor ? content.replace(anchor[0], `${anchor[0]}\n${line}`) : `${line}\n${content}`;
          }
        }
      } else {
        content = [
          "# STATUS.md",
          "",
          `## Phase: ${patch["Phase"]}`,
          `## Checkpoint A: ${patch["Checkpoint A"]}`,
          `## Checkpoint B: ${patch["Checkpoint B"]}`,
          `## Checkpoint C: ${patch["Checkpoint C"]}`,
          "## Last Action: Project created",
          "## Blocker: none",
          `## Updated: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
          "",
        ].join("\n");
      }
      await fs.writeFile(path, content);
    } catch (err) {
      log.warn("STATUS.md mirror failed", { project: record.id, err: String(err) });
    }
  }

  /** PLAN.md 任务块（### T1: …）计数 —— Gate C 批准时的账本存在性校验。
   *  只警告不阻断（与旧灌队列时代的 "no parsable tasks" 警告同强度）。 */
  async planTaskCount(record: ProjectRecord): Promise<number> {
    try {
      const p = join(record.path, "PLAN.md");
      return ((await unitFsFor(record.path).readFile(p, "utf-8")).match(/^###\s+T\d+\s*[:：]/gm) ?? []).length;
    } catch {
      return 0;
    }
  }
}
