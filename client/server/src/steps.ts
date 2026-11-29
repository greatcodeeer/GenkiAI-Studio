/**
 * Steps 面板数据源 — 容错解析 STATUS.md / STEP.md / VERIFY.md，
 * fs.watch 文档变更实时推送（这就是"多个 step 清晰展示"的落地）。
 */
import { join } from "node:path";
import { FS_WATCH_OVERFLOW } from "@genkiai-studio/shared/agent-protocol";
import type { StepGroup, StepsDoc } from "@genkiai-studio/shared/types";
import { createLogger } from "./log.js";
import { unitFsFor, type UnitFs, type UnitWatcher } from "./units/fs.js";

const log = createLogger("steps");

const WATCHED_FILES = new Set(["STATUS.md", "PLAN.md", "STEP.md", "VERIFY.md", "DESIGN.md"]);

// 2026-09-24 uid 隔离（决议 31 ②）：项目文档在单元 0700 的树里，读 / watch 都经 unitFsFor（开关关着 = 平台直碰，同今天）
async function readIfExists(fs: UnitFs, path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * 从任意风格的行里抓字段：`## Phase: X` / `- Current Phase: X` / `## Phase` 换行后跟 `X`。
 *
 * 换行式（标题一行、值在下一行）是**主仓 STATUS.md 从 2026-05-31 起的真实写法**，
 * 而旧实现只认"冒号和值同一行" ⇒ 主项目的阶段行整条不渲染。文档是人手写的，
 * 解析器得认人写得出来的形状，不能反过来要求人去迁就正则。
 */
function grabField(content: string, names: string[]): string | undefined {
  for (const name of names) {
    const value = grabInline(content, name) ?? grabBlock(content, name);
    if (value) return value.length > 240 ? `${value.slice(0, 240)}…` : value;
  }
  return undefined;
}

function grabInline(content: string, name: string): string | undefined {
  const m = content.match(new RegExp(`^\\s*(?:#{1,4}\\s*)?(?:[-*]\\s*)?${name}\\s*[:：]\\s*(.+?)\\s*$`, "mi"));
  return m?.[1]?.trim() || undefined;
}

/** `## Phase`（标题独占一行、无冒号）→ 取其后第一条非空正文行；碰到下一个标题/清单就放弃。 */
function grabBlock(content: string, name: string): string | undefined {
  const lines = content.split("\n");
  const head = new RegExp(`^\\s*#{1,4}\\s*${name}\\s*[:：]?\\s*$`, "i");
  for (let i = 0; i < lines.length; i += 1) {
    if (!head.test(lines[i] ?? "")) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = (lines[j] ?? "").trim();
      if (!line) continue;
      // 下一个标题 / 清单项 / checkbox = 这个字段本来就是空的，别把邻居的内容认成它的值
      if (/^#{1,6}\s/.test(line) || /^[-*]\s/.test(line) || /^\d+[.)]\s/.test(line)) break;
      return line;
    }
  }
  return undefined;
}

/** 按 ## 分组抽 checkbox 清单；无标题的归入 fallbackTitle。 */
function parseCheckboxGroups(content: string, fallbackTitle: string): StepGroup[] {
  const groups: StepGroup[] = [];
  let current: StepGroup | null = null;
  for (const rawLine of content.split("\n")) {
    const heading = rawLine.match(/^#{2,4}\s+(.+?)\s*$/);
    if (heading?.[1]) {
      if (current && current.items.length > 0) groups.push(current);
      current = { title: cleanTitle(heading[1]), items: [] };
      continue;
    }
    const box = rawLine.match(/^\s*[-*]\s*\[([ xX])\]\s+(.+?)\s*$/);
    if (box?.[2]) {
      if (!current) current = { title: fallbackTitle, items: [] };
      current.items.push({ done: box[1] !== " ", text: box[2] });
    }
  }
  if (current && current.items.length > 0) groups.push(current);
  return groups;
}

function cleanTitle(t: string): string {
  return t.replace(/[（(].{0,80}[)）]\s*$/, "").trim() || t;
}

export async function parseProjectSteps(projectPath: string): Promise<StepsDoc> {
  const fs = unitFsFor(projectPath);
  const [status0, plan, legacyStep0, verify0] = await Promise.all([
    readIfExists(fs, join(projectPath, "STATUS.md")),
    // PLAN.md（Gate C 产物：任务块 + Acceptance checkbox）优先；旧项目回落 STEP.md
    readIfExists(fs, join(projectPath, "PLAN.md")),
    readIfExists(fs, join(projectPath, "STEP.md")),
    readIfExists(fs, join(projectPath, "VERIFY.md")),
  ]);
  const status = status0 ?? "";
  const legacyStep = legacyStep0 ?? "";
  const step = plan ?? legacyStep;
  const verify = verify0 ?? "";

  return {
    // **优先级是 STATUS > PLAN > STEP(legacy)，修的是「链」不是「序」**（review 有人读反过一次）：
    // 从前 PLAN.md 一在场就把 STEP.md 整个**踢出回落链**，而 PLAN.md 通常没有 Phase 字段
    // ⇒ phase=undefined ⇒ 阶段行整条不渲染（主项目正是这么丢的）。修法是把 STEP.md 接回链尾，
    // **不是**让 legacy STEP.md 反过来压过 PLAN.md —— PLAN.md 是当前纪元的文档，
    // STEP.md 按 `engine/prompts.ts` 的说法是"read-only history"，让它盖过 PLAN 才是错的。
    // 两种情形冒烟都钉了：PLAN 无 Phase → 回落到 STEP；PLAN 有 Phase → PLAN 赢。
    phase:
      grabField(status, ["Phase", "Current Phase"]) ??
      grabField(step, ["Current Phase", "Phase"]) ??
      grabField(legacyStep, ["Current Phase", "Phase"]),
    lastAction: grabField(status, ["Last Action"]),
    blocker: normalizeBlocker(grabField(status, ["Blocker"])),
    updated:
      grabField(status, ["Updated", "Last Updated"]) ??
      grabField(step, ["Last Updated"]) ??
      grabField(legacyStep, ["Last Updated"]),
    workstreams: parseCheckboxGroups(step, plan !== null ? "Tasks" : "Workstreams"),
    verify: parseCheckboxGroups(verify, "Verification"),
    hasPlan: plan !== null,
    parsedAt: Date.now(),
  };
}

function normalizeBlocker(b: string | undefined): string | undefined {
  if (!b) return undefined;
  return /^(none|n\/a|-)$/i.test(b.trim()) ? undefined : b;
}

/** 监听项目根的四份文档，变更 debounce 后回调新解析结果。 */
export class StepsWatcher {
  private watchers = new Map<string, UnitWatcher | "arming">();
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(private onChange: (projectId: string, steps: StepsDoc) => void) {}

  /** 起 watch 是异步的（单元树下要经助手）；同步返回，起失败只记日志 —— 与从前 fs.watch 抛错时同一语义。 */
  watchProject(projectId: string, projectPath: string): void {
    if (this.watchers.has(projectId)) return;
    this.watchers.set(projectId, "arming");
    void this.arm(projectId, projectPath);
  }

  private async arm(projectId: string, projectPath: string): Promise<void> {
    try {
      const w = await unitFsFor(projectPath).watch(
        projectPath,
        (event, filename) => {
          // 溢出标记（接入端整窗丢了 / watch 跨链路重建过，3-3）= 说不清哪个文件变了 ⇒ 当作文档可能变了，重解析一次
          if (event !== FS_WATCH_OVERFLOW && (!filename || !WATCHED_FILES.has(String(filename)))) return;
          const prev = this.timers.get(projectId);
          if (prev) clearTimeout(prev);
          this.timers.set(
            projectId,
            setTimeout(() => {
              this.timers.delete(projectId);
              parseProjectSteps(projectPath).then(
                (steps) => this.onChange(projectId, steps),
                (err) => log.warn("steps parse failed", { projectId, err: String(err) }),
              );
            }, 300),
          );
        },
        () => this.unwatchProject(projectId),
      );
      // arm 期间被 unwatch 了（项目刚被删）⇒ 立刻收掉
      if (this.watchers.get(projectId) !== "arming") {
        w.close();
        return;
      }
      this.watchers.set(projectId, w);
    } catch (err) {
      if (this.watchers.get(projectId) === "arming") this.watchers.delete(projectId);
      log.warn("fs.watch failed", { projectId, err: String(err) });
    }
  }

  unwatchProject(projectId: string): void {
    const w = this.watchers.get(projectId);
    if (w && w !== "arming") w.close();
    this.watchers.delete(projectId);
    const t = this.timers.get(projectId);
    if (t) clearTimeout(t);
    this.timers.delete(projectId);
  }

  close(): void {
    for (const id of [...this.watchers.keys()]) this.unwatchProject(id);
  }
}
