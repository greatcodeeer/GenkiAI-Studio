/**
 * 自定义 Library 条目的来历台账 + 启动盘点。
 *
 * 背景：自定义 MCP 带任意 command / args / env，会在**全 Space 每个项目的席位**里被拉起；自定义 skill 的正文则注入每个席位的
 * 提示。新建入口（`POST /api/library/<kind>/custom`）从前只要求已登录 —— 任何成员都能往别人的项目里塞一条命令。闸现在收到
 * owner / Admin 团队（http.ts），但**存量**条目没有任何创建者记录：是主人自己建的还是别的成员建的，盘上分不出来。
 *
 * 这里做三件事：
 *   - `recordCustomCreator`：经 HTTP 闸建出来的条目记下创建者（一个全局 kv 键，不是项目域键）；
 *   - `recordCustomChange`：经 HTTP 闸改 / 删之后记一行（带操作者）；删除同时清掉该键的台账，日后同名重建按新条目算；
 *   - `auditCustomEntries`：启动（公共面扫完之后）对一遍 —— 没有台账记录、或创建者如今已不是 owner / Admin 的条目记一行 WARN，
 *     并给主人推一条通知。**不自动删除、不自动关闭**：去留由主人在 Library 面板里定。同一批条目只推一次（已推过的键落台账），
 *     重启不重推；之后又冒出新的来历不明条目（例如母舰上席位直接写盘）才会再推。WARN 同理：WARN 过的那一批（signature）也落台账，
 *     重启后同一批只记一行 debug（T309），集合变了才再 WARN。
 *
 * 只看**公共根**的条目：W7 的私有根（`units/<单元>`）只对装它的那个单元生效，不在这道闸的范围里。
 */
import { createLogger } from "../log.js";
import type { LibraryKind } from "./policy.js";

const log = createLogger("library");

export const LIBRARY_CUSTOM_LEDGER_KV_KEY = "library-custom-ledger";

interface CreatorRecord {
  userId: string;
  name: string | null;
  at: number;
}

interface Ledger {
  /** `<kind>:<slug>` → 创建者。 */
  creators: Record<string, CreatorRecord>;
  /** 已经就「来历不明」推过主人的 `<kind>:<slug>`，排序后存。 */
  notified: string[];
  /** 已经 WARN 过的那一批来历不明条目（排序后 `|` 连起来的 signature）；空串 = 没有。 */
  warned: string;
}

type Kv = { kvGet(key: string): string | null; kvSet(key: string, value: string): void };

/** 本进程已经记过一行的 signature：盘点在工作机每次重连后都会再跑（tenantRootsReady），一个进程里同一批只记一行。 */
let loggedSignature = "";

const keyOf = (kind: LibraryKind, slug: string): string => `${kind}:${slug}`;

function readLedger(kv: Kv): Ledger {
  try {
    const raw = kv.kvGet(LIBRARY_CUSTOM_LEDGER_KV_KEY);
    const doc = raw ? (JSON.parse(raw) as Partial<Ledger>) : null;
    const notified = Array.isArray(doc?.notified) ? doc.notified.filter((k): k is string => typeof k === "string") : [];
    return {
      creators: doc?.creators && typeof doc.creators === "object" ? doc.creators : {},
      notified,
      // 没有 `warned` 字段的旧台账：推过的条目都 WARN 过（推送就在 WARN 之后），拿 `notified` 当初值 ——
      // 否则升级后的第一次开机会把早就推过的同一批再 WARN 一次
      warned: typeof doc?.warned === "string" ? doc.warned : [...notified].sort((a, b) => a.localeCompare(b)).join("|"),
    };
  } catch {
    // 台账读坏了就当没有：后果只是把现存条目再提示主人一次，不影响任何条目本身
    return { creators: {}, notified: [], warned: "" };
  }
}

/** 经 HTTP 闸建成之后调用：记下是谁建的。`facts`（T288）进日志行：这次创建花了多久（请求起算）、落了多少文件 / 字节、是不是 URL 导入。 */
export function recordCustomCreator(
  kv: Kv,
  kind: LibraryKind,
  slug: string,
  user: { id: string; name?: string | null },
  facts?: { ms: number; files: number; bytes: number; via?: "url" },
): void {
  const ledger = readLedger(kv);
  ledger.creators[keyOf(kind, slug)] = { userId: user.id, name: user.name ?? null, at: Date.now() };
  kv.kvSet(LIBRARY_CUSTOM_LEDGER_KV_KEY, JSON.stringify(ledger));
  log.info("custom library entry created", { kind, slug, by: user.id, ...(facts ?? {}) });
}

/** 经 HTTP 闸改 / 删之后调用。删除 ⇒ 清掉创建者与「已推过」两处记录：同 slug 日后若由席位直接写回盘上，盘点要把它当新条目再提示一次。 */
export function recordCustomChange(kv: Kv, kind: LibraryKind, slug: string, action: "updated" | "deleted", user: { id: string }): void {
  if (action === "deleted") {
    const ledger = readLedger(kv);
    const key = keyOf(kind, slug);
    if (ledger.creators[key] || ledger.notified.includes(key)) {
      delete ledger.creators[key];
      ledger.notified = ledger.notified.filter((k) => k !== key);
      kv.kvSet(LIBRARY_CUSTOM_LEDGER_KV_KEY, JSON.stringify(ledger));
    }
  }
  log.info(`custom library entry ${action}`, { kind, slug, by: user.id });
}

export interface CustomAuditResult {
  /** 这次盘到的来历不明条目（`<kind>:<slug>`，排序）。 */
  flagged: string[];
  /** 其中这次才第一次推给主人的。 */
  newlyNotified: string[];
}

/**
 * 启动盘点。`present` = 公共根里现存的自定义条目；`isManager` = 该用户**现在**是不是 owner / Admin 团队。
 * `notify` 返回 false（没解析出主人）⇒ 不落「已推过」，下次启动再试。
 */
export function auditCustomEntries(deps: {
  kv: Kv;
  present: ReadonlyArray<{ kind: LibraryKind; slug: string }>;
  isManager: (userId: string) => boolean;
  notify: (body: string) => boolean;
}): CustomAuditResult {
  const ledger = readLedger(deps.kv);
  const flagged: Array<{ key: string; kind: LibraryKind; slug: string; creator: CreatorRecord | null }> = [];
  for (const e of deps.present) {
    const key = keyOf(e.kind, e.slug);
    const creator = ledger.creators[key] ?? null;
    if (creator && deps.isManager(creator.userId)) continue;
    flagged.push({ key, kind: e.kind, slug: e.slug, creator });
  }
  flagged.sort((a, b) => a.key.localeCompare(b.key));
  if (flagged.length === 0) {
    loggedSignature = "";
    if (ledger.warned) {
      ledger.warned = "";
      deps.kv.kvSet(LIBRARY_CUSTOM_LEDGER_KV_KEY, JSON.stringify(ledger));
    }
    return { flagged: [], newlyNotified: [] };
  }

  // T286 · 同一批条目只 WARN 一次，**跨重启**：从前 signature 只在进程内存，Studio 每重启一次 err.log 就原样再多一行 WARN，
  // 而推送早已按 `notified` 去重。WARN 过的 signature 落台账 ⇒ 重启后同一批记一行 debug（T309：仍在、仍待主人定，但逐字同一行每次重启重复，
  // 那一行 WARN 与推送早就说过了），集合变了才再 WARN。
  const signature = flagged.map((f) => f.key).join("|");
  if (signature !== loggedSignature) {
    loggedSignature = signature;
    const fields = { entries: flagged.map((f) => ({ kind: f.kind, slug: f.slug, creator: f.creator ? f.creator.userId : "unrecorded" })) };
    const msg = "custom library entries without an owner/Admin creator on record — kept as they are, owner to review";
    if (signature === ledger.warned) log.debug(msg, { ...fields, alreadyWarned: true });
    else {
      log.warn(msg, fields);
      ledger.warned = signature;
      deps.kv.kvSet(LIBRARY_CUSTOM_LEDGER_KV_KEY, JSON.stringify(ledger));
    }
  }

  const already = new Set(ledger.notified);
  const fresh = flagged.filter((f) => !already.has(f.key));
  if (fresh.length === 0) return { flagged: flagged.map((f) => f.key), newlyNotified: [] };

  const names = (kind: LibraryKind): string => fresh.filter((f) => f.kind === kind).map((f) => f.slug).join(", ");
  const parts = [names("skill") && `skills: ${names("skill")}`, names("mcp") && `MCP: ${names("mcp")}`].filter(Boolean).join("; ");
  const body =
    `Library: ${fresh.length} custom ${fresh.length === 1 ? "entry was" : "entries were"} added before custom entries required the owner or Admin team (${parts}). ` +
    "Nothing was removed. Open Library and untick or delete any you do not recognise.";
  if (!deps.notify(body)) return { flagged: flagged.map((f) => f.key), newlyNotified: [] };

  ledger.notified = [...new Set([...ledger.notified, ...fresh.map((f) => f.key)])].sort();
  deps.kv.kvSet(LIBRARY_CUSTOM_LEDGER_KV_KEY, JSON.stringify(ledger));
  return { flagged: flagged.map((f) => f.key), newlyNotified: fresh.map((f) => f.key) };
}
