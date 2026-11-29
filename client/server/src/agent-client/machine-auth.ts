/**
 * 3-1 · 机器表（D23 / E17）：机器 id ↔ 机器 token、一次性引导密钥 —— 控制面数据目录里的 `<dataDir>/agent-machines.json`（0600），
 * 从不进发布产物、从不进工作机。
 *
 * - 机器 token = 32 字节随机、base64url（shared `MACHINE_SECRET_RE`）。表里只存它的 sha256：数据目录备份 / 泄露不直接等于能冒充工作机。
 * - 引导密钥同形，一次性、有期限（缺省 1 小时）：`issueBootstrapKey(机器 id)` 由开通流程调（4-2 接进 user-data；冒烟的回环远程模式由
 *   boot.ts 给自己起的接入端铸），`exchange` 换过即废、同时给那台机器铸一枚新 token（旧 token 当场失效 —— 重新开通就是换身份）。
 * - 文件就是事实：每次操作现读现写。**只有这个类写这张表**（Studio 进程里的那一份，以及 3-6 起控制机上的 `client/scripts/host/agent-machine.mjs`
 *   —— 同一个类、另一个进程：铸引导密钥 / 收回 / 列表）：写 = 同目录临时文件 + rename（一次 rename 换整张表，读的一方永远看到完整的一份，0600）；
 *   读 → 改 → 写在一个同步调用里走完（没有 await），同一进程内的两次 `update` 天然串行。**跨进程**靠 `<表>.lock` 的独占创建（`wx`，内容 = 持有者 pid）串行：
 *   CLI 铸密钥的那一刻 Studio 可能正在为另一台机器换 token，两边各读一份、后写的会把先写的整份盖掉（丢一枚刚铸的密钥 = 接入端永远 401、没人知道为什么）——
 *   等锁至多 LOCK_WAIT_MS、比 LOCK_STALE_MS 还老的锁当作前任崩溃留下的：**改名**（`rename` 原子，两个等锁的进程只有一个改得成）再删，别人照旧等；
 *   释放只删自己 pid 的那把（3-6 review：从前两个等锁的进程都 `rm` 陈锁，后删的会把先到者刚建的新锁删掉 ⇒ 两个写者）。等不到就抛（大声失败，不静默丢更新）。
 *   一个 Space 一两台机器、只在连接 / 引导时碰，不值得缓存。数据目录必须已在（Studio 的 dataDir 由 config 建；这里不替谁建目录 —— 打错的 `--data-dir` 不许静默长出一张新表）。
 *   权限宽了（组 / 他人有任何位）⇒ 抛，不替人 chmod（与 key-file.ts 同一条纪律）—— AgentServer 把这个抛当控制面自己的故障回 503，不是 401。
 * - 判据只有这一处：升级请求的 token → 机器 id（`machineOf`），AgentServer 在接受升级之前问它（PROTOCOL §3、威胁模型 S2）。
 * - 一台机器的 token 作废（`revoke` 收回、`exchange` 换新）⇒ `onTokenInvalidated` 回调：AgentServer 据此关掉它拿旧 token 认的连接。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { MACHINE_ID_RE, MACHINE_SECRET_RE, type MachineCredential, type MachineId } from "@genkiai-studio/shared/agent-protocol";
import { VAULT_FILES } from "../vault.js";

/** 引导密钥的缺省期限：开通到接入端第一次拨号是几分钟的事；留一小时给慢的首次开机。 */
export const BOOTSTRAP_TTL_MS = 60 * 60_000;
/** 跨进程写锁（`<表>.lock`，独占创建）：一次 update 是毫秒级的事，等 2 s 还拿不到就是有人卡住 / 崩了；比 10 s 还老的锁当作前任留下的清掉。 */
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 20;

interface MachineRow {
  /** sha256(token) hex。 */
  token: string;
  enrolledAt: number;
  host: { hostname: string; arch: string } | null;
}
interface BootstrapRow {
  machine: MachineId;
  expiresAt: number;
}
interface Table {
  v: 1;
  machines: Record<MachineId, MachineRow>;
  /** 键 = sha256(引导密钥) hex。 */
  bootstrap: Record<string, BootstrapRow>;
}

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const secret = (): string => randomBytes(32).toString("base64url");

export class MachineRegistry {
  readonly file: string;
  private readonly invalidated = new Set<(machine: MachineId, why: string) => void>();

  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.file = join(dataDir, VAULT_FILES.machineTable);
  }

  /** 一台机器的 token 作废时（收回 / 引导换新）回调 —— 它此刻的连接是拿旧 token 认的，得关掉。返回退订。 */
  onTokenInvalidated(cb: (machine: MachineId, why: string) => void): () => void {
    this.invalidated.add(cb);
    return () => this.invalidated.delete(cb);
  }

  /** 给机器 `machineId` 铸一枚一次性引导密钥（原文只在返回值里，表里存 sha256）。 */
  issueBootstrapKey(machineId: MachineId, ttlMs: number = BOOTSTRAP_TTL_MS): string {
    if (!MACHINE_ID_RE.test(machineId)) throw new Error(`bad machine id: ${machineId}`);
    const key = secret();
    this.update((t) => {
      // 一台机器至多一枚待用的引导密钥：新铸的替掉旧的（4-7 真机：第一次开通在建卷时失败、重试又铸一枚 ⇒ 前一枚在表里活到过期，
      // 谁拿到都能以这台机器的身份引导、顶掉它的 token）
      for (const [k, row] of Object.entries(t.bootstrap)) if (row.machine === machineId) delete t.bootstrap[k];
      t.bootstrap[sha256(key)] = { machine: machineId, expiresAt: this.now() + ttlMs };
    });
    return key;
  }

  /**
   * 引导密钥换机器身份：认得、没过期、`allow(机器 id)` 放行 ⇒ 密钥作废、铸一枚新 token（替掉这台机器的旧 token）、返回；否则 null（不作废 ——
   * `allow` 拒的是来路不对，例如 `local` 的密钥从非回环地址来，那枚密钥还属于它真正的主人）。
   */
  exchange(bootstrapKey: string, host: { hostname: string; arch: string }, allow: (machine: MachineId) => boolean = () => true): MachineCredential | null {
    if (!MACHINE_SECRET_RE.test(bootstrapKey)) return null;
    let cred: MachineCredential | null = null;
    this.update((t) => {
      const k = sha256(bootstrapKey);
      const row = t.bootstrap[k];
      if (!row || row.expiresAt <= this.now() || !allow(row.machine)) return false;
      delete t.bootstrap[k];
      const token = secret();
      t.machines[row.machine] = { token: sha256(token), enrolledAt: this.now(), host: { hostname: host.hostname.slice(0, 255), arch: host.arch.slice(0, 32) } };
      cred = { id: row.machine, token };
      return true;
    });
    if (cred) this.tokenInvalidated((cred as MachineCredential).id, "machine token rotated by bootstrap");
    return cred;
  }

  /**
   * 4-2 · 一枚**还没用掉、没过期**的引导密钥属于哪台机器；不认得 / 用过 / 过期 ⇒ null。**不花密钥**：取包（`GET /agent/package`）只看，
   * 引导（`exchange`）才花 —— 同一枚密钥先取包再换 token 是首次开机的固定顺序。
   */
  bootstrapMachineOf(bootstrapKey: string): MachineId | null {
    if (!MACHINE_SECRET_RE.test(bootstrapKey)) return null;
    const want = Buffer.from(sha256(bootstrapKey), "hex");
    let found: MachineId | null = null;
    for (const [k, row] of Object.entries(this.read().bootstrap)) {
      const have = Buffer.from(k, "hex");
      if (have.length === want.length && timingSafeEqual(have, want) && row.expiresAt > this.now() && found === null) found = row.machine;
    }
    return found;
  }

  /** 升级请求里的 token → 机器 id；不认得 ⇒ null。逐行定长比较（表里一两行）。 */
  machineOf(token: string): MachineId | null {
    if (!MACHINE_SECRET_RE.test(token)) return null;
    const want = Buffer.from(sha256(token), "hex");
    let found: MachineId | null = null;
    for (const [id, row] of Object.entries(this.read().machines)) {
      const have = Buffer.from(row.token, "hex");
      if (have.length === want.length && timingSafeEqual(have, want) && found === null) found = id;
    }
    return found;
  }

  /** 收回一台机器的 token：它此刻的连接被关、下一次连接 401；返回原来有没有。 */
  revoke(machineId: MachineId): boolean {
    let had = false;
    this.update((t) => {
      had = machineId in t.machines;
      delete t.machines[machineId];
      return had;
    });
    if (had) this.tokenInvalidated(machineId, "machine token revoked");
    return had;
  }

  private tokenInvalidated(machine: MachineId, why: string): void {
    for (const cb of [...this.invalidated]) cb(machine, why);
  }

  /** 已登记的机器（诊断用：不含 token 摘要）。 */
  machines(): Array<{ id: MachineId; enrolledAt: number; host: MachineRow["host"] }> {
    return Object.entries(this.read().machines).map(([id, r]) => ({ id, enrolledAt: r.enrolledAt, host: r.host }));
  }

  /** 还没用掉、也没过期的引导密钥（诊断 / `agent-machine.mjs list`）：只有机器 id 与到期时刻，没有任何原文或摘要。 */
  pendingBootstraps(now: number = this.now()): Array<{ machine: MachineId; expiresAt: number }> {
    return Object.values(this.read().bootstrap).filter((r) => r.expiresAt > now).map((r) => ({ machine: r.machine, expiresAt: r.expiresAt }));
  }

  // ─── 文件 ─────────────────────────────────────────────────────────────

  private read(): Table {
    let fd: number;
    try {
      fd = openSync(this.file, "r");
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return { v: 1, machines: {}, bootstrap: {} };
      throw err;
    }
    try {
      const mode = fstatSync(fd).mode & 0o777;
      if (mode & 0o077) throw new Error(`machine table ${this.file} has mode ${mode.toString(8).padStart(4, "0")} — group/other must have no access (chmod 600 after checking who could read it)`);
      const t = JSON.parse(readFileSync(fd, "utf8")) as Partial<Table>;
      if (t.v !== 1 || !t.machines || typeof t.machines !== "object" || !t.bootstrap || typeof t.bootstrap !== "object") throw new Error(`machine table ${this.file} is malformed`);
      return t as Table;
    } finally {
      closeSync(fd);
    }
  }

  /** 读 → 改 → 写回（过期的引导密钥顺手扫掉），同步走完、持锁走完；`mutate` 回 false ⇒ 没改，不写。写 = 临时文件（独占创建）+ rename。 */
  private update(mutate: (t: Table) => boolean | void): void {
    const lock = this.acquireLock();
    try {
      const t = this.read();
      const before = Object.keys(t.bootstrap).length;
      const now = this.now();
      for (const [k, row] of Object.entries(t.bootstrap)) if (row.expiresAt <= now) delete t.bootstrap[k];
      const changed = mutate(t) !== false || Object.keys(t.bootstrap).length !== before;
      if (!changed) return;
      const tmp = `${this.file}.tmp-${process.pid}`;
      rmSync(tmp, { force: true });
      writeFileSync(tmp, JSON.stringify(t) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.file);
    } finally {
      this.releaseLock(lock);
    }
  }

  /**
   * `<表>.lock` 的独占创建（内容 = 持有者 pid）；拿不到就短等重试，超过 LOCK_WAIT_MS 抛。比 LOCK_STALE_MS 老的锁：先 `rename` 到 `<锁>.<pid>.stale`
   * —— rename 是原子的，几个同时发现陈锁的进程只有一个改得成，改成的删掉它再去独占创建，别人 rename 失败（ENOENT）照旧等；改名到手的若其实是别人
   * 刚建的新锁（stat 与 rename 之间换了主人）就放回去。谁都不 `rm` 一把不是自己的锁。
   */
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
        continue; // 刚被持有者删掉 / 被别的等锁者改名：马上再试
      }
      if (Date.now() >= deadline) throw new Error(`machine table ${this.file} is locked by another writer (${lock}) — retry; if its holder is gone, remove the lock file`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
    }
  }

  /** 只删自己 pid 的那把锁（别人清陈锁时可能已经把它换成了自己的）。 */
  private releaseLock(lock: string): void {
    try {
      if (readFileSync(lock, "utf8").trim() === String(process.pid)) rmSync(lock, { force: true });
    } catch {
      /* 锁已不在（被当陈锁清掉）：没什么可释放的 */
    }
  }
}
