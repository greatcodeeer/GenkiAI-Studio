/**
 * Auto-Run item 收尾后的自动推送（2026-09-06，Ethan 直改：「bug/feature 任务执行结束的时候也要推送」）。
 *
 * 一个 item（或合轮组）走到终态（done / failed）时，把项目仓库**已经提交**的本地领先 commit 推到当前分支
 * 的上游。只推、不拉、不 rebase、不 force：推不上去（上游有新提交 / 没凭据 / 断网）只记一条 note 与 WARN，
 * item 的终态与 run 的推进不受影响 —— 推送是账本同步，不是验收的一部分。
 *
 * 边界（policy 在 `autoPushPolicy` 里、纯函数）：
 * - 只推**主项目**（`record.isMain`）。租户 Space 上的用户项目不替人往他们的远端推 —— 那是用户自己的仓库；
 *   主项目在租户实例上对 API 面不存在，所以实际只在母舰生效。
 * - `STUDIO_AUTO_PUSH=0` 一刀关掉（运维逃生口）。
 * - 生产接线在 studio.ts，且**只给真引擎实例**（mock 实例 / 冒烟直构 deps 缺席这只手 ⇒ 什么也不发生）。
 * - 没有上游分支 / 游离 HEAD / 不领先 ⇒ skipped，不留 note、不发日志（正常态不制造噪音）。
 *
 * 推送写成显式 `git push <remote> HEAD:<merge-ref>`（remote / merge 取自 `branch.<name>.*`），不依赖 push.default。
 * 子进程经 `gitExec`（tenantExecFile 缝 + 超时归因）。
 */
import { GitCommandError, gitExec } from "../git-exec.js";
import type { TenantCtx } from "../engine/exec.js";

export type AutoPushSkipReason = "disabled" | "not-main" | "detached" | "no-upstream" | "nothing-ahead";

export type AutoPushResult =
  | { kind: "skipped"; reason: AutoPushSkipReason }
  | { kind: "pushed"; upstream: string; commits: number; head: string; ms: number }
  | { kind: "failed"; upstream: string; commits: number; head: string; error: string; ms: number };

/** 一次 push 的墙钟上限（网络 + 凭据助手；gitExec 缺省 15s 对冷 https 推送偏紧）。 */
export const AUTO_PUSH_TIMEOUT_MS = 120_000;

/** 要不要推：返回 null = 推；否则是跳过原因。纯函数，冒烟直验。 */
export function autoPushPolicy(record: { isMain: boolean }, env: NodeJS.ProcessEnv = process.env): AutoPushSkipReason | null {
  if ((env["STUDIO_AUTO_PUSH"] ?? "").trim() === "0") return "disabled";
  if (!record.isMain) return "not-main";
  return null;
}

/** 把本地领先 commit 推到当前分支上游。永不抛：任何失败都收敛成 `{kind:"failed"}`。 */
export async function autoPushProject(ctx: TenantCtx, cwd: string, opts?: { timeoutMs?: number }): Promise<AutoPushResult> {
  const git = (args: string[], timeoutMs?: number) => gitExec(ctx, cwd, args, timeoutMs ? { timeoutMs } : undefined);
  const branch = await git(["symbolic-ref", "--short", "-q", "HEAD"]).then((s) => s.trim()).catch(() => "");
  if (!branch) return { kind: "skipped", reason: "detached" };
  const remote = await git(["config", "--get", `branch.${branch}.remote`]).then((s) => s.trim()).catch(() => "");
  const merge = await git(["config", "--get", `branch.${branch}.merge`]).then((s) => s.trim()).catch(() => "");
  if (!remote || !merge) return { kind: "skipped", reason: "no-upstream" };
  // 纵深（第5轮）：remote 取自 repo 自己的 `branch.<name>.remote` config，这里只认**命名远端** ——
  // 不以 `-` 开头（别被 git push 当成选项）、不是 URL（别替人把 commit 推到 config 里埋的任意地址）。
  // 异常值按"没上游"跳过（no-op），不替它发明一次推送。
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(remote)) return { kind: "skipped", reason: "no-upstream" };
  const upstream = `${remote}/${merge.replace(/^refs\/heads\//, "")}`;
  const ahead = await git(["rev-list", "--count", "@{u}..HEAD"]).then((s) => Number(s.trim())).catch(() => 0);
  if (!Number.isFinite(ahead) || ahead <= 0) return { kind: "skipped", reason: "nothing-ahead" };
  const head = await git(["rev-parse", "--short=8", "HEAD"]).then((s) => s.trim()).catch(() => "?");
  const t0 = Date.now();
  try {
    await git(["push", remote, `HEAD:${merge}`], opts?.timeoutMs ?? AUTO_PUSH_TIMEOUT_MS);
    return { kind: "pushed", upstream, commits: ahead, head, ms: Date.now() - t0 };
  } catch (err) {
    return { kind: "failed", upstream, commits: ahead, head, error: describeGitFailure(err), ms: Date.now() - t0 };
  }
}

/** 失败原因一行：优先 git 的 stderr 尾句（"! [rejected] … (fetch first)" / "could not read Username"），其次 kind/exit。 */
export function describeGitFailure(err: unknown): string {
  if (err instanceof GitCommandError) {
    const lines = err.stderr.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !/^(To |Total |Enumerating|Counting|Compressing|Writing|Delta|remote:)/.test(l));
    const tail = lines.find((l) => /^!|^error:|^fatal:/.test(l)) ?? lines[lines.length - 1] ?? "";
    const base = err.kind === "timeout" ? `timeout after ${err.ms}ms` : `exit ${err.exitCode ?? "?"}`;
    return tail ? `${base}: ${tail.slice(0, 200)}` : base;
  }
  return err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
}

/** item runLog note / 聊天行的文案（skipped 不产文案，调用方不该来问）。 */
export function describeAutoPush(r: Exclude<AutoPushResult, { kind: "skipped" }>): string {
  const n = `${r.commits} commit${r.commits === 1 ? "" : "s"}`;
  return r.kind === "pushed"
    ? `Pushed ${n} (HEAD ${r.head}) to ${r.upstream} in ${r.ms}ms.`
    : `Push to ${r.upstream} failed (${n} ahead, HEAD ${r.head}): ${r.error} — commits stay local; push by hand.`;
}
