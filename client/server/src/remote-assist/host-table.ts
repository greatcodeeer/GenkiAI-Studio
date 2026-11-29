/**
 * 远程协助 · 主机表（research/remote-assist-plan-2026-10-12.md §4.1）：租户自己的 Windows / Linux / macOS 机器 ↔ 主机 token、一次性配对码 ——
 * 控制面数据目录里的 `<dataDir>/remote-hosts.json`（0600）。写法逐字照 agent-client/machine-auth.ts：文件就是事实、每次操作现读现写、
 * 同目录临时文件 + rename、跨进程 `<表>.lock`（内容 = 持有者 pid；等锁至多 LOCK_WAIT_MS、比 LOCK_STALE_MS 老的锁先 rename 再删）。
 *
 * - 主机 token = `ra1.<hostId>.<secret>`：hostId 16 hex、secret 32 字节 base64url。表里只存 secret 的 sha256：数据目录备份 / 泄露不直接等于能冒充主机。
 * - 主人在面板点「Create」（Ethan 2026-10-12）⇒ `create`：当场登记一台**待接入**主机（`pending`，没有 token，占一个名额、带备注名与选的系统）
 *   并签一枚绑在它身上的配对码。配对码同形（32 字节 base64url）、一次性、缺省 1 小时；`reissue` 给待接入主机换一枚新码（旧码当场作废）。
 *   `enroll` 用绑定的码 ⇒ 就在那台待接入主机上铸 token（同一个 id，不再占新名额）、码作废；没绑主机的码（`issueCode`，升级前签的）⇒ 新登记一台
 *   （每项目至多 HOSTS_PER_PROJECT 台，待接入的也算；满了 ⇒ `host_limit`，配对码不花）。
 * - 删除（`revoke`）待接入的 ⇒ 连同绑在它身上的码一起删；已接入的 ⇒ token 作废。
 * - 备注名（`label`，Ethan 2026-10-12）：主人起的名字，项目里的人和席位 AI 都用它称呼这台机器 —— 同项目内不分大小写不重名；
 *   码上带的名字在 enroll 时落到主机上（这期间被别的主机占了 ⇒ 加「 2」「 3」…）。空 = 没起名，界面退回主机名。
 * - 主机 token 作废（`revoke`）⇒ `onTokenInvalidated` 回调：manager 据此关掉它的 WS 并把它在跑的任务记 `lost`。
 * - 判据只有这一处：`/remote-assist/*` 请求 / WS 升级的 Bearer → 主机身份（`hostOf`）。
 * - 重新接入批准（Ethan 2026-10-13，每次开机问一次）：新程序带一把持久的机器密钥（Ed25519，`machine {pub, fp}`）。enroll 记下它与那次开机
 *   （`approvedBoot`：Create + 配对之后的第一条连接不问）；之后每条 hello 按 `helloVerdict` 判 —— 永久拒绝过的指纹（`blocked`，按项目）⇒ 收回；
 *   同一把密钥且（信任过 `trusted` 或就是批过的那次开机）⇒ 接入；拒绝冷却（`deniedUntil`）中 ⇒ 拒；否则落一份 `request` 等项目里的人在卡上决定
 *   （`approve` / `deny` / `block`）。表仍是 `v:1`，这些都是可选键：老表照读，老代码读写会原样留着它们（回滚安全）。
 *   身份原语（指纹、hello 签名）在文件末尾，与 genkiai-assist 逐字节一致（测试向量见 smoke:remote-assist G1）。
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { REMOTE_HOST_LIMIT, REMOTE_LABEL_MAX } from "@genkiai-studio/shared/types";
import { VAULT_FILES } from "../vault.js";

/** 每个项目的主机上限（Ethan 2026-10-12：一共 6 台，Windows / Linux / macOS 合计；与两端面板同一个数）。 */
export const HOSTS_PER_PROJECT = REMOTE_HOST_LIMIT;
/** 备注名上限（字符）。 */
export const LABEL_MAX = REMOTE_LABEL_MAX;
/** 配对码期限。 */
export const PAIR_CODE_TTL_MS = 60 * 60_000;
/** `ra1.<hostId>.<secret>`。 */
export const HOST_TOKEN_RE = /^ra1\.([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 20;

export interface RemoteHostMeta {
  name: string;
  os: string;
  arch: string;
  user: string;
  version: string;
}
/** 机器密钥：Ed25519 公钥（base64url、不带填充的 32 字节原文）与它的指纹（`XXXX-XXXX-XXXX-XXXX`）。 */
export interface RemoteMachine {
  pub: string;
  fp: string;
}
/** 等项目批准的重新接入请求（`hold`）：哪次开机、哪把密钥、什么时候第一次来问；`meta` = 这条连接的自述（卡片正文用，批准之前不落到主机上）。 */
export interface RemoteReconnectRequest {
  at: number;
  boot: string;
  pub: string;
  fp: string;
  keyChanged: boolean;
  meta?: RemoteHostMeta;
}
/** 项目永久拒绝的机器（按指纹）：它的 hello 一律收回、拿新码配对 ⇒ 403 `machine_denied`。 */
export interface RemoteBlockedRow {
  projectId: string;
  fingerprint: string;
  title: string;
  os: string;
  at: number;
  by: string;
}
interface HostRow extends RemoteHostMeta {
  projectId: string;
  /** sha256(secret) hex；待接入的 = ""（还没有 token）。 */
  secret: string;
  /** 接入时刻；待接入的 = 创建时刻。 */
  enrolledAt: number;
  /** 在面板里创建的时刻（排序用；老表没有 ⇒ 用 enrolledAt）。 */
  createdAt?: number;
  /** 备注名；老表没有这一项 = 没起名。 */
  label?: string;
  /** 创建了、机器还没接入（os / arch 是创建时选的系统）。 */
  pending?: true;
  /** 批准过的机器密钥（enroll 时带来的，或在卡上 Allow / Trust 过的那把）；老程序配的没有。 */
  machine?: RemoteMachine;
  /** 批准过的那次开机（wire `boot`）：同一次开机里重连（断网、Studio 重启、手动再起）不再问。 */
  approvedBoot?: string;
  /** 「Trust this machine」：这把密钥以后开机也不问。 */
  trusted?: true;
  /** 挂着的重新接入请求（卡片在项目聊天里等人点）。 */
  request?: RemoteReconnectRequest;
  /** 连续拒绝几次（冷却翻倍用；批准时清零）。 */
  denyCount?: number;
  /** 拒绝冷却到期时刻：之前再来 ⇒ `bye denied`，不弹卡。 */
  deniedUntil?: number;
}
interface CodeRow {
  projectId: string;
  expiresAt: number;
  issuedBy: string;
  /** 创建时起的备注名，enroll 时落到主机上（只有没绑主机的码用它；绑了的用那台主机现在的备注名）。 */
  label?: string;
  /** 这枚码给哪台待接入主机（`create` / `reissue` 签的）。 */
  hostId?: string;
}
interface Table {
  v: 1;
  hosts: Record<string, HostRow>;
  /** 键 = sha256(配对码) hex。 */
  codes: Record<string, CodeRow>;
  /** 永久拒绝的机器，键 = `<projectId>:<指纹>`；老表没有。 */
  blocked?: Record<string, RemoteBlockedRow>;
}

export interface RemoteHostIdentity {
  id: string;
  projectId: string;
}
export type RemoteHostRecord = RemoteHostIdentity &
  RemoteHostMeta & {
    enrolledAt: number;
    label: string;
    pending: boolean;
    machine: RemoteMachine | null;
    approvedBoot: string;
    trusted: boolean;
    request: RemoteReconnectRequest | null;
    denyCount: number;
    deniedUntil: number;
  };
export type EnrollResult = { ok: true; id: string; projectId: string; token: string } | { ok: false; code: "bad_code" | "host_limit" | "machine_denied" };
/** 新程序 hello 的判决（`helloVerdict`）：`gone` = 这台已不在表里（hello 前一刻被删了）。 */
export type HelloVerdict =
  | { kind: "admit" }
  | { kind: "blocked" }
  | { kind: "denied"; retryAfterMs: number }
  /** `fresh` = 这把密钥此前没有挂着的请求（第一次来问，或换了一把密钥）：该通知人的那一次。 */
  | { kind: "hold"; request: RemoteReconnectRequest; fresh: boolean }
  | { kind: "gone" };
/** 拒绝冷却：10 min 起、每次翻倍、封顶 24 h（Ethan 2026-10-13）。 */
export const DENY_COOLDOWN_MS = 10 * 60_000;
export const DENY_COOLDOWN_MAX_MS = 24 * 60 * 60_000;
export type CreateResult = { ok: true; id: string; code: string; expiresAt: number; label: string } | { ok: false; code: "host_limit" | "label_taken" };

/**
 * 房间 id 在主机上的名字：与 genkiai-assist 的 `safeSegment` 同一条规则（按码点，[A-Za-z0-9._-] 以外一律换成 `_`）——
 * 它决定那台机器上的配对目录、systemd 单元与 LaunchAgent 标签。所以成员的 iPhone 插件房间 `iphone:<userId>` 与项目 `iphone_<userId>` 在同一个系统账户里会撞名：
 * 以 `iphone_` 起头（按这个名字、不分大小写）的项目 id 留给插件房间（projects.ts 建项拒），配对时另有双向的撞名检查（manager `assertNoNameClash`）。
 */
export function assistSegment(id: string): string {
  return [...id].map((c) => (/^[A-Za-z0-9._-]$/.test(c) ? c : "_")).join("") || "_";
}
/**
 * 退役的房间 id 名字空间 `staff:`：远程连接不挂在 Assistant 的房间上。表里还留着这种房间的行（开机迁移没清成）时，它们是死的：
 * manager 的每个主机侧入口都按「已收回」拒（`roomAlive`），列主机、重开批准卡也跳过。开机迁移按同一个判据删行（plugins.ts）。
 */
export function isRetiredRemoteRoom(projectId: string): boolean {
  return projectId.startsWith("staff:");
}
/** 插件房间落到主机上的名字前缀（`iphone:` 换成的那一段）。 */
export const RESERVED_SEGMENT_PREFIX = "iphone_";
/** 这个项目 id 落到主机上是不是插件房间的名字空间（`iphone_` 起头，不分大小写）。 */
export function isReservedProjectId(id: string): boolean {
  return assistSegment(id).toLowerCase().startsWith(RESERVED_SEGMENT_PREFIX);
}

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const secret = (): string => randomBytes(32).toString("base64url");
const clip = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** 备注名的规范形：去控制字符与双向控制符、空白并成一个、去首尾空白、至多 LABEL_MAX 个字符（按码点，不切坏 emoji 的代理对）。 */
export function normalizeLabel(v: unknown): string {
  if (typeof v !== "string") return "";
  const flat = v.normalize("NFC").replace(/[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();
  return [...flat].slice(0, LABEL_MAX).join("").trim();
}
const labelKey = (label: string): string => label.toLowerCase();
const recordOf = (id: string, r: HostRow): RemoteHostRecord => ({
  id,
  projectId: r.projectId,
  name: r.name,
  os: r.os,
  arch: r.arch,
  user: r.user,
  version: r.version,
  enrolledAt: r.enrolledAt,
  label: r.label ?? "",
  pending: !!r.pending,
  machine: r.machine ? { ...r.machine } : null,
  approvedBoot: r.approvedBoot ?? "",
  trusted: !!r.trusted,
  request: r.request ? { ...r.request, ...(r.request.meta ? { meta: { ...r.request.meta } } : {}) } : null,
  denyCount: r.denyCount ?? 0,
  deniedUntil: r.deniedUntil ?? 0,
});
const blockKey = (projectId: string, fp: string): string => `${projectId}:${fp}`;
const newHostId = (t: Table): string => {
  let id = randomBytes(8).toString("hex");
  while (t.hosts[id]) id = randomBytes(8).toString("hex");
  return id;
};
/** 删掉绑在一台主机上的码。 */
const dropCodesOf = (t: Table, hostId: string): void => {
  for (const [k, c] of Object.entries(t.codes)) if (c.hostId === hostId) delete t.codes[k];
};
/** 项目里别的主机（不算 `except`）有没有用这个备注名。 */
function labelUsed(t: Table, projectId: string, label: string, except?: string): boolean {
  const key = labelKey(label);
  return Object.entries(t.hosts).some(([id, r]) => id !== except && r.projectId === projectId && !!r.label && labelKey(r.label) === key);
}

export class RemoteHostTable {
  readonly file: string;
  private readonly invalidated = new Set<(hostId: string, why: string) => void>();

  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.file = join(dataDir, VAULT_FILES.remoteHosts);
  }

  onTokenInvalidated(cb: (hostId: string, why: string) => void): () => void {
    this.invalidated.add(cb);
    return () => this.invalidated.delete(cb);
  }

  /**
   * 面板的「Create」：登记一台待接入主机（占名额、备注名查重）+ 签一枚绑在它身上的配对码（原文只在返回值里，表里存 sha256）。
   * `os` / `arch` = 主人选的系统（机器接入后换成它自报的）。
   */
  create(projectId: string, issuedBy: string, opts: { label?: string; os?: string; arch?: string } = {}, ttlMs: number = PAIR_CODE_TTL_MS): CreateResult {
    if (!projectId) throw new Error("bad project id");
    const name = normalizeLabel(opts.label);
    let result: CreateResult = { ok: false, code: "host_limit" };
    this.update((t) => {
      if (Object.values(t.hosts).filter((h) => h.projectId === projectId).length >= HOSTS_PER_PROJECT) return false;
      if (name && labelUsed(t, projectId, name)) {
        result = { ok: false, code: "label_taken" };
        return false;
      }
      const id = newHostId(t);
      const now = this.now();
      t.hosts[id] = { projectId, secret: "", enrolledAt: now, createdAt: now, pending: true, ...normalizeMeta({ os: opts.os, arch: opts.arch }), ...(name ? { label: name } : {}) };
      const code = secret();
      t.codes[sha256(code)] = { projectId, expiresAt: now + ttlMs, issuedBy: issuedBy.slice(0, 120), hostId: id };
      result = { ok: true, id, code, expiresAt: now + ttlMs, label: name };
      return true;
    });
    return result;
  }

  /** 给一台待接入主机换一枚新配对码（它身上的旧码当场作废）。没有这台 ⇒ `no_host`；已接入 ⇒ `paired`。 */
  reissue(hostId: string, issuedBy: string, ttlMs: number = PAIR_CODE_TTL_MS): { code: string; expiresAt: number } | "no_host" | "paired" {
    let result: { code: string; expiresAt: number } | "no_host" | "paired" = "no_host";
    this.update((t) => {
      const row = t.hosts[hostId];
      if (!row) return false;
      if (!row.pending) {
        result = "paired";
        return false;
      }
      dropCodesOf(t, hostId);
      const code = secret();
      const expiresAt = this.now() + ttlMs;
      t.codes[sha256(code)] = { projectId: row.projectId, expiresAt, issuedBy: issuedBy.slice(0, 120), hostId };
      result = { code, expiresAt };
      return true;
    });
    return result;
  }

  /** 给项目铸一枚不绑主机的一次性配对码（冒烟与升级前签的码走这条）；`label` = 创建时起的备注名（已规范化）。 */
  issueCode(projectId: string, issuedBy: string, ttlMs: number = PAIR_CODE_TTL_MS, label = ""): { code: string; expiresAt: number } {
    if (!projectId) throw new Error("bad project id");
    const code = secret();
    const expiresAt = this.now() + ttlMs;
    const name = normalizeLabel(label);
    this.update((t) => {
      t.codes[sha256(code)] = { projectId, expiresAt, issuedBy: issuedBy.slice(0, 120), ...(name ? { label: name } : {}) };
    });
    return { code, expiresAt };
  }

  /** 一枚还没用掉、没过期的配对码属于哪个项目（配对页只看不花）。 */
  peekCode(code: string): { projectId: string; expiresAt: number; label: string } | null {
    if (!SECRET_RE.test(code)) return null;
    const want = Buffer.from(sha256(code), "hex");
    let found: { projectId: string; expiresAt: number; label: string } | null = null;
    const t = this.read();
    for (const [k, row] of Object.entries(t.codes)) {
      const have = Buffer.from(k, "hex");
      if (have.length === want.length && timingSafeEqual(have, want) && row.expiresAt > this.now() && found === null) {
        found = { projectId: row.projectId, expiresAt: row.expiresAt, label: (row.hostId ? t.hosts[row.hostId]?.label : row.label) ?? "" };
      }
    }
    return found;
  }

  /** 改备注名（空 = 清掉）。重名 ⇒ `taken`，不改。 */
  setLabel(hostId: string, label: string): "ok" | "no_host" | "taken" {
    const name = normalizeLabel(label);
    let result: "ok" | "no_host" | "taken" = "no_host";
    this.update((t) => {
      const row = t.hosts[hostId];
      if (!row) return false;
      if (name && labelUsed(t, row.projectId, name, hostId)) {
        result = "taken";
        return false;
      }
      result = "ok";
      if ((row.label ?? "") === name) return false;
      if (name) row.label = name;
      else delete row.label;
      return true;
    });
    return result;
  }

  /**
   * 配对码换主机身份：认得、没过期 ⇒ 码作废、铸 token。绑了待接入主机的码 ⇒ 就落在那台上（同一个 id、备注名照旧，它身上的别的码一起作废）；
   * 那台已被删 ⇒ `bad_code`。没绑的码 ⇒ 项目还有名额才新登记一台；满员 ⇒ `host_limit`（码不花）。
   * 新程序带机器密钥（`machine`，指纹已由调用方从公钥算好）：这把密钥被这个项目永久拒绝过 ⇒ `machine_denied`（码不花）；否则记在主机上，
   * 连同这次开机（`boot` ⇒ `approvedBoot`：Create + 配对就是批准，配完的第一条连接不再问）。
   */
  enroll(code: string, meta: Partial<RemoteHostMeta>, machine: (RemoteMachine & { boot: string }) | null = null): EnrollResult {
    if (!SECRET_RE.test(code)) return { ok: false, code: "bad_code" };
    let result: EnrollResult = { ok: false, code: "bad_code" };
    const identity = (): Partial<HostRow> => (machine ? { machine: { pub: machine.pub, fp: machine.fp }, ...(machine.boot ? { approvedBoot: machine.boot } : {}) } : {});
    this.update((t) => {
      const k = sha256(code);
      const row = t.codes[k];
      if (!row || row.expiresAt <= this.now()) return false;
      if (machine && t.blocked?.[blockKey(row.projectId, machine.fp)]) {
        result = { ok: false, code: "machine_denied" };
        return false;
      }
      if (row.hostId) {
        const host = t.hosts[row.hostId];
        if (!host || !host.pending || host.projectId !== row.projectId) {
          delete t.codes[k];
          return true;
        }
        dropCodesOf(t, row.hostId);
        const s = secret();
        Object.assign(host, normalizeMeta(meta, host), { secret: sha256(s), enrolledAt: this.now() }, identity());
        delete host.pending;
        result = { ok: true, id: row.hostId, projectId: row.projectId, token: `ra1.${row.hostId}.${s}` };
        return true;
      }
      const used = Object.values(t.hosts).filter((h) => h.projectId === row.projectId).length;
      if (used >= HOSTS_PER_PROJECT) {
        result = { ok: false, code: "host_limit" };
        return false;
      }
      delete t.codes[k];
      const id = newHostId(t);
      const s = secret();
      // 码上的备注名在签码之后可能被别的主机占了：加「 2」「 3」…，保住项目内不重名
      const want = normalizeLabel(row.label);
      let label = want;
      for (let n = 2; label && labelUsed(t, row.projectId, label); n++) label = `${[...want].slice(0, LABEL_MAX - String(n).length - 1).join("").trim()} ${n}`;
      t.hosts[id] = { projectId: row.projectId, secret: sha256(s), enrolledAt: this.now(), ...normalizeMeta(meta), ...(label ? { label } : {}), ...identity() };
      result = { ok: true, id, projectId: row.projectId, token: `ra1.${id}.${s}` };
      return true;
    });
    return result;
  }

  /** Bearer 里的 token → 主机身份；不认得 ⇒ null。定长比较。 */
  hostOf(token: string): RemoteHostIdentity | null {
    const m = HOST_TOKEN_RE.exec(token);
    if (!m) return null;
    const row = this.read().hosts[m[1]!];
    if (!row || row.pending) return null;
    const want = Buffer.from(sha256(m[2]!), "hex");
    const have = Buffer.from(row.secret, "hex");
    return have.length === want.length && timingSafeEqual(have, want) ? { id: m[1]!, projectId: row.projectId } : null;
  }

  /** hello 时刷新主机的自述（主机名 / 系统 / 用户 / 程序版本）。 */
  touch(hostId: string, meta: Partial<RemoteHostMeta>): void {
    this.update((t) => {
      const row = t.hosts[hostId];
      if (!row || row.pending) return false;
      const next = normalizeMeta(meta, row);
      if (next.name === row.name && next.os === row.os && next.arch === row.arch && next.user === row.user && next.version === row.version) return false;
      Object.assign(row, next);
      return true;
    });
  }

  /** 一个房间里还没用掉的配对码全部作废（绑了主机的、没绑的都算）。回删了几枚；没有就不写盘。 */
  dropCodesOfRoom(projectId: string): number {
    let n = 0;
    this.update((t) => {
      for (const [k, c] of Object.entries(t.codes)) {
        if (c.projectId !== projectId) continue;
        delete t.codes[k];
        n += 1;
      }
      return n > 0;
    });
    return n;
  }

  /** 删除一台主机：已接入的 ⇒ 它此刻的 WS 被关、下一次 401；待接入的 ⇒ 绑在它身上的码一起作废。返回原来有没有。 */
  revoke(hostId: string): boolean {
    let had = false;
    this.update((t) => {
      had = hostId in t.hosts;
      delete t.hosts[hostId];
      dropCodesOf(t, hostId);
      return had;
    });
    if (had) for (const cb of [...this.invalidated]) cb(hostId, "host token revoked");
    return had;
  }

  // ─── 重新接入批准（Ethan 2026-10-13） ─────────────────────────────────

  /**
   * 新程序的 hello（签名已由调用方验过、`fp` 是它出示的公钥的指纹）怎么处理 —— 一把锁里判完，要等批准的当场落 `request`：
   * 1. 这个项目永久拒绝过这把密钥 ⇒ `blocked`（调用方走收回）；
   * 2. 同一把密钥且（信任过，或就是批过的那次开机）⇒ `admit`；
   * 3. 拒绝冷却没过 ⇒ `denied`（不建请求、不弹卡）；
   * 4. 否则 ⇒ `hold`：落 / 更新 `request`（同一次开机再来 ⇒ 留着最早的 `at`）；`keyChanged` = 主机上记着一把别的密钥。
   *    老程序配的主机（没有 `machine`）第一次出示密钥也走这里，`keyChanged` 为 false。
   */
  helloVerdict(hostId: string, m: { boot: string; pub: string; fp: string; meta: Partial<RemoteHostMeta> }): HelloVerdict {
    let verdict: HelloVerdict = { kind: "gone" };
    this.update((t) => {
      const row = t.hosts[hostId];
      if (!row || row.pending) return false;
      if (t.blocked?.[blockKey(row.projectId, m.fp)]) {
        verdict = { kind: "blocked" };
        return false;
      }
      if (row.machine?.fp === m.fp && (row.trusted || (!!row.approvedBoot && row.approvedBoot === m.boot))) {
        verdict = { kind: "admit" };
        return false;
      }
      const now = this.now();
      if (row.deniedUntil && row.deniedUntil > now) {
        verdict = { kind: "denied", retryAfterMs: row.deniedUntil - now };
        return false;
      }
      const at = row.request && row.request.boot === m.boot ? row.request.at : now;
      const fresh = row.request?.fp !== m.fp;
      row.request = { at, boot: m.boot, pub: m.pub, fp: m.fp, keyChanged: !!row.machine && row.machine.fp !== m.fp, meta: normalizeMeta(m.meta) };
      verdict = { kind: "hold", request: { ...row.request }, fresh };
      return true;
    });
    return verdict;
  }

  /**
   * 点了 Allow（`trust` = Trust this machine）：请求里的密钥成为这台的机器密钥、那次开机记为批过，清掉请求与拒绝冷却。
   * 信任跟着密钥走：换了一把密钥又只点了 Allow ⇒ 原来的信任作废。没有挂着的请求 ⇒ null。
   * `only`（插件房间的作答带它）：挂着的请求得是作答的人看到的那一份，在同一把锁里核；不是 ⇒ null，什么都不改。
   */
  approve(hostId: string, trust: boolean, only?: (req: RemoteReconnectRequest) => boolean): RemoteReconnectRequest | null {
    let approved: RemoteReconnectRequest | null = null;
    this.update((t) => {
      const row = t.hosts[hostId];
      if (!row?.request || (only && !only(row.request))) return false;
      const req = row.request;
      const sameKey = row.machine?.fp === req.fp;
      row.machine = { pub: req.pub, fp: req.fp };
      row.approvedBoot = req.boot;
      if (trust) row.trusted = true;
      else if (!sameKey) delete row.trusted;
      delete row.request;
      delete row.denyCount;
      delete row.deniedUntil;
      approved = { ...req };
      return true;
    });
    return approved;
  }

  /** 点了 Deny：清掉请求、冷却 10 min × 2^(n−1)（封顶 24 h）。没有挂着的请求 ⇒ null。`only` 同 `approve`。 */
  deny(hostId: string, only?: (req: RemoteReconnectRequest) => boolean): { deniedUntil: number; retryAfterMs: number; denyCount: number } | null {
    let out: { deniedUntil: number; retryAfterMs: number; denyCount: number } | null = null;
    this.update((t) => {
      const row = t.hosts[hostId];
      if (!row?.request || (only && !only(row.request))) return false;
      const n = (row.denyCount ?? 0) + 1;
      const wait = Math.min(DENY_COOLDOWN_MS * 2 ** Math.min(n - 1, 16), DENY_COOLDOWN_MAX_MS);
      row.denyCount = n;
      row.deniedUntil = this.now() + wait;
      delete row.request;
      out = { deniedUntil: row.deniedUntil, retryAfterMs: wait, denyCount: n };
      return true;
    });
    return out;
  }

  /** 点了 Permanently deny：这把密钥进项目的拒绝表（主机本身由调用方收回）。 */
  block(entry: Omit<RemoteBlockedRow, "at">): void {
    this.update((t) => {
      t.blocked ??= {};
      t.blocked[blockKey(entry.projectId, entry.fingerprint)] = { ...entry, title: entry.title.slice(0, 120), os: entry.os.slice(0, 32), by: entry.by.slice(0, 120), at: this.now() };
    });
  }

  /** 项目的永久拒绝表，新的在前。 */
  blockedOf(projectId: string): RemoteBlockedRow[] {
    return Object.values(this.read().blocked ?? {})
      .filter((b) => b.projectId === projectId)
      .sort((a, b) => b.at - a.at)
      .map((b) => ({ ...b }));
  }

  /** 解封（主人）：原来在表里 ⇒ true。 */
  unblock(projectId: string, fp: string): boolean {
    let had = false;
    this.update((t) => {
      const k = blockKey(projectId, fp);
      had = !!t.blocked?.[k];
      if (had) delete t.blocked![k];
      return had;
    });
    return had;
  }

  /**
   * 收回「Trust this machine」（主人）：下次开机又要批准。`keepBoot` = 这台此刻已接入的那条连接的开机（它这次开机本来就批过，
   * 断网 / Studio 重启再连不该被问）；没在线 ⇒ 连 `approvedBoot` 一起清。没这台 / 待接入 ⇒ false。
   */
  untrust(hostId: string, keepBoot: string | null): boolean {
    let ok = false;
    this.update((t) => {
      const row = t.hosts[hostId];
      if (!row || row.pending) return false;
      ok = true;
      const before = `${row.trusted ?? ""}|${row.approvedBoot ?? ""}`;
      delete row.trusted;
      if (keepBoot) row.approvedBoot = keepBoot;
      else delete row.approvedBoot;
      return before !== `${row.trusted ?? ""}|${row.approvedBoot ?? ""}`;
    });
    return ok;
  }

  /** 挂着重新接入请求的主机（Studio 开机时据此重开卡片）。 */
  withRequests(): RemoteHostRecord[] {
    return Object.entries(this.read().hosts)
      .filter(([, r]) => !!r.request && !r.pending)
      .map(([id, r]) => recordOf(id, r));
  }

  /** 项目的主机（含待接入的），按创建先后。 */
  hostsOf(projectId: string): RemoteHostRecord[] {
    return Object.entries(this.read().hosts)
      .filter(([, r]) => r.projectId === projectId)
      .sort(([, a], [, b]) => (a.createdAt ?? a.enrolledAt) - (b.createdAt ?? b.enrolledAt))
      .map(([id, r]) => recordOf(id, r));
  }

  get(hostId: string): RemoteHostRecord | null {
    const r = this.read().hosts[hostId];
    return r ? recordOf(hostId, r) : null;
  }

  countOf(projectId: string): number {
    return Object.values(this.read().hosts).filter((r) => r.projectId === projectId).length;
  }

  /**
   * 把一批房间在表里的东西整个删掉：主机行（已接入的 token 当场作废）、配对码、永久拒绝表。`match` 按房间 id 挑。
   * 成员离开时删他的插件房间，开机迁移删旧的 `staff:` 房间。回删了哪些房间、各多少。幂等：没有匹配的就不写盘。
   */
  purge(match: (projectId: string) => boolean): { rooms: string[]; hosts: number; codes: number; blocked: number } {
    const rooms = new Set<string>();
    const hostIds: string[] = [];
    let codes = 0;
    let blocked = 0;
    this.update((t) => {
      for (const [id, row] of Object.entries(t.hosts)) {
        if (!match(row.projectId)) continue;
        rooms.add(row.projectId);
        hostIds.push(id);
        delete t.hosts[id];
      }
      for (const [k, c] of Object.entries(t.codes)) {
        if (!match(c.projectId)) continue;
        rooms.add(c.projectId);
        codes += 1;
        delete t.codes[k];
      }
      for (const [k, b] of Object.entries(t.blocked ?? {})) {
        if (!match(b.projectId)) continue;
        rooms.add(b.projectId);
        blocked += 1;
        delete t.blocked![k];
      }
      return rooms.size > 0;
    });
    for (const id of hostIds) for (const cb of [...this.invalidated]) cb(id, "host token revoked");
    return { rooms: [...rooms], hosts: hostIds.length, codes, blocked };
  }

  // ─── 文件（与 machine-auth.ts 同一套） ─────────────────────────────────

  private read(): Table {
    let fd: number;
    try {
      fd = openSync(this.file, "r");
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return { v: 1, hosts: {}, codes: {} };
      throw err;
    }
    try {
      const mode = fstatSync(fd).mode & 0o777;
      if (mode & 0o077) throw new Error(`remote host table ${this.file} has mode ${mode.toString(8).padStart(4, "0")} — group/other must have no access (chmod 600 after checking who could read it)`);
      const t = JSON.parse(readFileSync(fd, "utf8")) as Partial<Table>;
      if (t.v !== 1 || !t.hosts || typeof t.hosts !== "object" || !t.codes || typeof t.codes !== "object") throw new Error(`remote host table ${this.file} is malformed`);
      return t as Table;
    } finally {
      closeSync(fd);
    }
  }

  private update(mutate: (t: Table) => boolean | void): void {
    const lock = this.acquireLock();
    try {
      const t = this.read();
      const before = Object.keys(t.codes).length;
      const now = this.now();
      for (const [k, row] of Object.entries(t.codes)) if (row.expiresAt <= now) delete t.codes[k];
      const changed = mutate(t) !== false || Object.keys(t.codes).length !== before;
      if (!changed) return;
      const tmp = `${this.file}.tmp-${process.pid}`;
      rmSync(tmp, { force: true });
      writeFileSync(tmp, JSON.stringify(t) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.file);
    } finally {
      this.releaseLock(lock);
    }
  }

  private acquireLock(): string {
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        writeSync(fd, `${process.pid}\n`);
        closeSync(fd);
        return lock;
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
      }
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const stale = `${lock}.${process.pid}.stale`;
          renameSync(lock, stale);
          if (Date.now() - statSync(stale).mtimeMs > LOCK_STALE_MS) rmSync(stale, { force: true });
          else renameSync(stale, lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`remote host table lock ${lock} is held by another process (waited ${LOCK_WAIT_MS} ms)`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
    }
  }

  private releaseLock(lock: string): void {
    try {
      if (readFileSync(lock, "utf8").trim() === String(process.pid)) rmSync(lock, { force: true });
    } catch {
      /* 已被当作陈锁清掉 */
    }
  }
}

/** 主机自述（名字 / 系统 / 架构 / 用户 / 版本）的唯一规整：控制字符（含换行）换成空格、按字段截断，空 ⇒ 沿用上一份。
 *  落盘（`touch` / `enroll`）与内存里在线那份（manager `onHello`）同一条 —— 这些值会进 AI 提示与 CLI 输出（review #20 [0]）。 */
const metaText = (v: unknown, max: number): string => clip(typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ") : v, max);
export function normalizeMeta(meta: Partial<RemoteHostMeta>, prev?: RemoteHostMeta): RemoteHostMeta {
  return {
    name: metaText(meta.name, 120) || prev?.name || "",
    os: metaText(meta.os, 32) || prev?.os || "",
    arch: metaText(meta.arch, 32) || prev?.arch || "",
    user: metaText(meta.user, 120) || prev?.user || "",
    version: metaText(meta.version, 64) || prev?.version || "",
  };
}

// ─── 机器身份原语（与 genkiai-assist 逐字节一致；向量见 smoke:remote-assist G1） ───────────────

/** Ed25519 原始公钥 → SPKI DER 的前缀（node:crypto 只收 DER / PEM / JWK）。 */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PUB_RE = /^[A-Za-z0-9_-]{43}$/;
const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
/** wire `boot` = sha256("genkiai-assist boot\n" + 原始开机 id) 的前 32 个小写 hex；这里只要求小写 hex、至多 64 个（只比相等、且在签名里；规范的签名向量用的是 `b0b0`）。 */
const BOOT_RE = /^[0-9a-f]{1,64}$/;

/** RFC 4648 base32（`A–Z2–7`、不填充）。 */
function base32(buf: Buffer): string {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const byte of buf) {
    acc = ((acc << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

/** 机器密钥指纹：base32(sha256(原始 32 字节公钥)) 的前 16 个字符，四个一组 `XXXX-XXXX-XXXX-XXXX`。 */
export function machineFingerprint(rawPub: Buffer): string {
  return base32(createHash("sha256").update(rawPub).digest()).slice(0, 16).match(/.{4}/g)!.join("-");
}

/** wire 上的公钥（base64url 不填充的 32 字节）→ 原文；形状不对 ⇒ null。 */
export function machinePubOf(pub: unknown): Buffer | null {
  if (typeof pub !== "string" || !PUB_RE.test(pub)) return null;
  const raw = Buffer.from(pub, "base64url");
  return raw.length === 32 ? raw : null;
}

/**
 * 验 hello 的机器签名：`sig` = Ed25519(UTF-8 `"genkiai-assist hello v1\n" + hostId + "\n" + boot + "\n" + nonce`)，nonce 是这条连接上 Studio 发的 challenge。
 * 对 ⇒ 公钥的指纹；公钥 / 签名 / boot 形状不对或验不过 ⇒ null（调用方回 `reject bad_signature`）。
 */
export function verifyMachineHello(hostId: string, boot: string, nonce: string, pub: unknown, sig: unknown): string | null {
  const raw = machinePubOf(pub);
  if (!raw || typeof sig !== "string" || !SIG_RE.test(sig) || !BOOT_RE.test(boot) || !nonce) return null;
  const signature = Buffer.from(sig, "base64url");
  if (signature.length !== 64) return null;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
    const ok = verifySignature(null, Buffer.from(`genkiai-assist hello v1\n${hostId}\n${boot}\n${nonce}`, "utf8"), key, signature);
    return ok ? machineFingerprint(raw) : null;
  } catch {
    return null;
  }
}

/** enroll 带来的 `boot`：形状对才记成 `approvedBoot`（不对 ⇒ 配完的第一条连接照样要批准，不拒配对）。 */
export function machineBootOf(boot: unknown): string {
  return typeof boot === "string" && BOOT_RE.test(boot) ? boot : "";
}
