/**
 * T235 · Node 运行时的已知崩溃区间（AUDIT 7428b93f）。
 *
 * nodejs/node#63642（v24.19.0 起）给 `node::ObjectWrap` 加了 env 清理钩子；NAN 式 ObjectWrap 插件（better-sqlite3）
 * 的对象在无 context 的 GC 终结里被回收时，`RemoveEnvironmentCleanupHook` 的 `CHECK_NOT_NULL(env)` 直接 abort
 * 整进程（SIGABRT）—— pioneer Space 2026-09-06 一天 7 次，在飞的引擎轮被启动清扫硬杀，用户看到「上一轮的命令被中断了」。
 * 租户机供机钉 24.18.1（relay/src/tenant-host-userdata.ts TENANT_NODE_VERSION）；这里是运行时侧的哨兵：启动时处在区间就 WARN，
 * 让任何一台漂回受影响版本的主机在日志里立刻露头（rubric R2「不漂回」的观测口）。
 *
 * 纯函数、零 I/O；上游修好后把 NODE_RUNTIME_HAZARD_FIXED 填上即可收窄区间。
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export const NODE_RUNTIME_HAZARD_SINCE = "24.19.0";
/** 上游修复版本（含）；未知时为 null ⇒ 自 SINCE 起的一切版本（含更高 major）都视为区间内。 */
export const NODE_RUNTIME_HAZARD_FIXED: string | null = null;
export const NODE_RUNTIME_HAZARD_REF = "nodejs/node#63642 × better-sqlite3 Statement::~Statement ⇒ Assertion failed: (env) != nullptr ⇒ SIGABRT";

/**
 * T235 review#1 · **插件层**哨兵。`node::ObjectWrap` 是头文件类：24.19+ 头文件里的 `~ObjectWrap()` 会调
 * `RemoveEnvironmentCleanupHook(v8::Isolate*, …)`，编译时被**内联进 .node**。于是只换 node 二进制不重建插件照崩
 * （pioneer 11:24Z / 11:33Z 两次在 24.18.1 上实测）—— 判据必须看插件文件本身：它的动态导入表里出现这条
 * Isolate* 签名的 Remove 符号，就是「用 24.19+ 头文件编的」。better-sqlite3 自己只登记（Add）、从不摘（Remove），
 * 所以干净的插件里这条符号一定不存在（pioneer/olaf369 重建后 nm -D 实测：Add=1、Remove=0）。
 */
export const HAZARD_ADDON_SYMBOL = "_ZN4node28RemoveEnvironmentCleanupHookEPN2v87IsolateEPFvPvES3_";

function parse(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function cmp(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

export interface NodeRuntimeHazard {
  version: string;
  since: string;
  fixed: string | null;
  ref: string;
}

/** 处在区间 ⇒ 返回事实对象（给 WARN 用）；不在 ⇒ null。解析不了的版本串按不在区间处理（不误报）。 */
export function nodeRuntimeHazard(version: string = process.versions.node): NodeRuntimeHazard | null {
  const v = parse(version);
  const since = parse(NODE_RUNTIME_HAZARD_SINCE);
  if (!v || !since) return null;
  if (cmp(v, since) < 0) return null;
  const fixed = NODE_RUNTIME_HAZARD_FIXED ? parse(NODE_RUNTIME_HAZARD_FIXED) : null;
  if (fixed && cmp(v, fixed) >= 0) return null;
  return { version: version.replace(/^v/, ""), since: NODE_RUNTIME_HAZARD_SINCE, fixed: NODE_RUNTIME_HAZARD_FIXED, ref: NODE_RUNTIME_HAZARD_REF };
}

/** .node 文件字节里有没有那条 Isolate* 签名的 Remove 符号（纯函数，冒烟用合成字节串直验）。 */
export function addonBuiltWithHazardHeaders(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(HAZARD_ADDON_SYMBOL);
}

export interface AddonHazard {
  addon: string;
  symbol: string;
  ref: string;
}

/**
 * 解析当前进程会加载的 better-sqlite3 .node 并检查。找不到文件 / 读失败 ⇒ null（不误报；哨兵不许把启动搞挂）。
 * `resolveAddonPath` 可注入（冒烟指向临时文件）。
 */
export function betterSqliteAddonHazard(resolveAddonPath: () => string | null = defaultAddonPath): AddonHazard | null {
  try {
    const addon = resolveAddonPath();
    if (!addon) return null;
    const bytes = readFileSync(addon);
    return addonBuiltWithHazardHeaders(bytes) ? { addon, symbol: HAZARD_ADDON_SYMBOL, ref: NODE_RUNTIME_HAZARD_REF } : null;
  } catch {
    return null;
  }
}

function defaultAddonPath(): string | null {
  try {
    const req = createRequire(import.meta.url);
    const pkgJson = req.resolve("better-sqlite3/package.json");
    return join(dirname(pkgJson), "build", "Release", "better_sqlite3.node");
  } catch {
    return null;
  }
}
