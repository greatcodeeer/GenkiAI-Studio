/**
 * `unit-helper.mjs` 作为模块时的类型（接入端 src/fs.ts 在隔离关着时进程内调这些 op。Studio units/fs.ts 也调 `searchInWorker`，但**运行时按路径载入、不经这份类型** —— 发布产物里接入端不带 .d.mts）。
 * 实现只有 .mjs 那一份；这里只描述形状。
 */

/** watch 通知：进程形态写成一行 stdout，进程内形态交给 `emit`。 */
export type UnitHelperEvent =
  | { event: "watch"; watch: number; type: string; filename: string | null }
  | { event: "watch-error"; watch: number; code: string; message: string };

export interface UnitOps {
  /** realpath 过的根。 */
  readonly rootReal: string;
  /** 这个实例持有的 watch 数（进程形态据此判空闲）。 */
  readonly watchCount: number;
  /** 一个 op（`req.op` + 参数，与助手协议逐字相同）：成功回结果对象，失败抛带 errno `code` 的 Error。 */
  handle(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 收掉全部 watch。 */
  closeAll(): void;
}

export interface OpenUnitOpsOptions {
  /** 根的最后一段是符号链接 ⇒ ELOOP（根名 id 拼出来的目录项不许是链接）。 */
  refuseSymlink?: boolean;
}

export declare const MAX_CHUNK: number;
export declare const READDIR_STAT_MAX: number;
export declare const FRAME_MAX_BYTES: number;
export declare function createUnitOps(rootReal: string, emit: (msg: UnitHelperEvent) => void): UnitOps;
export declare function openUnitOps(root: string, emit: (msg: UnitHelperEvent) => void, opts?: OpenUnitOpsOptions): Promise<UnitOps>;
/** 在 `dir`（`rootReal` 之下，都已 realpath）里按行搜：worker 线程跑、到点 terminate；`path` 相对 `rootReal`。失败 ⇒ 抛带 errno `code` 的 Error。 */
export declare function searchInWorker(
  rootReal: string,
  dir: string,
  req: Record<string, unknown>,
): Promise<{ matches: Array<{ path: string; line: number; text: string }>; filesScanned: number; filesSkipped: number; truncated: "matches" | "time" | null }>;
