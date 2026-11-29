/**
 * 单元文件缝的错误词汇（纯模块，不引任何东西）。
 *
 * 为什么单独一个文件：`units/fs.ts`（缝）要 import `agent-client/fs.ts` 的 AgentFs，AgentFs 又要抛 `UnitFsError`、用 `isUnitFsAbsent` ——
 * 两者放在缝里就成了运行时的循环 import（与 1-1 把 TENANT_IDENTITY_ENV 挪进纯模块 tenant-env.ts 同一个理由）。
 * 调用方照旧从 `units/fs.js` 拿（那边原样再导出）。
 */

export class UnitFsError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = "UnitFsError";
  }
}

/** 「不存在」的 errno 族（决议 33）：只有这两种算 `exists() === false` / "文件不在"；其它错误
 *  （EACCES / EIO / 接入端连不上 / 根外 EACCES / 超时 …）是**故障**，原样抛给调用方（原则 8：开着时不把故障当"没有"）。 */
export function isUnitFsAbsent(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
