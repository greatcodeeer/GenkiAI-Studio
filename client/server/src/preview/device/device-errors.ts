/**
 * 设备预览错误 — typed code 供 HTTP 层映射状态码、客户端 i18n 映射文案。
 */
export type DeviceErrorCode =
  | "device_unsupported" // 非 macOS / 缺 Xcode 工具链 / 无可用 runtime
  | "device_boot_failed" // simctl 创建或启动失败（含 wedged boot 自愈后仍失败）
  | "device_helper_failed" // serve-sim 拉起/就绪失败（web 预览：dev server 起不来）
  | "deps_missing" // T295 · web 预览的 dev 命令自己找不到（退出码 127 / `command not found`）：依赖没装，重试没用
  | "device_limit" // 并发 booted 上限且无可驱逐会话
  | "device_not_running" // 操作了不存在的会话
  | "web_no_app" // 项目里没有可跑的 web 前端（非故障态——UI 给友好空态并自动重检）
  | "ios_no_app"; // 项目里没有 iOS 应用（非故障态——模拟器无 Preview 场景，不给 boot）

export class DeviceError extends Error {
  /** T103 · helper 失败的结构化归因（只喂失败 WARN；成功路径不携带）。
   *  exitCode：进程退出码，取不到（非进程失败/信号杀/spawn 错误）**显式 null**；
   *  stderr：原文不在此截断——截断只发生在日志字段（`stderrTail`），message 语义不变。 */
  readonly exitCode: number | null;
  readonly stderr: string | null;
  constructor(
    public readonly code: DeviceErrorCode,
    message: string,
    meta?: { exitCode?: number | null; stderr?: string | null },
  ) {
    super(message);
    this.name = "DeviceError";
    this.exitCode = meta?.exitCode ?? null;
    this.stderr = meta?.stderr ?? null;
  }
}

/** T103 · 失败 WARN 里 stderr 字段的截断上限。**取尾**：失败签名与收尾诊断都在末端
 *  （VERIFY_OUTPUT_TAIL_MAX=2000 同款理由——掐头比掐尾有用）；量级足以辨认
 *  ssh 不通 / serve-sim 报错 / 模拟器竞态，不足以刷屏。 */
export const HELPER_STDERR_TAIL_MAX = 2000;

/** 取尾截断（无 stderr 显式 null——「没有输出」与「有但没打」在日志里必须可分）。 */
export function stderrTail(stderr: string | null): string | null {
  if (!stderr) return null;
  return stderr.length <= HELPER_STDERR_TAIL_MAX ? stderr : stderr.slice(-HELPER_STDERR_TAIL_MAX);
}

export function toDeviceError(err: unknown, fallbackCode: DeviceErrorCode): DeviceError {
  if (err instanceof DeviceError) return err;
  // T103：exec 层的结构就在 err 上——execP（xcode-host）把 stdout/stderr Object.assign 上来，
  // execFile 的数字 code 即退出码（spawn 失败是 'ENOENT' 等字符串，不是退出码 ⇒ 显式 null）。
  // message **原样保留**（现有 err 字段与广播 error 的内容不得变瘦，rubric R2 红线 1）。
  const e = err as { code?: unknown; stderr?: unknown } | null;
  return new DeviceError(fallbackCode, err instanceof Error ? err.message : String(err), {
    exitCode: typeof e?.code === "number" ? e.code : null,
    stderr: typeof e?.stderr === "string" && e.stderr.trim().length > 0 ? e.stderr : null,
  });
}
