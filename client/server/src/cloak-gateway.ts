/**
 * CDP 网关的**控制面那一半**（2026-09-24 · 租户 uid 隔离 W1，决议 36；3-6 拆分）：单元 token 的铸 / 验、对端 uid 提示、`lv-*` 策略、席位 env。
 *
 * 监听与数据面 3-6 起在**接入端包**里（`client/agent/src/cloak-gateway.ts`，听在工作机的 127.0.0.1:<STUDIO_CLOAK_GATEWAY_PORT>）：拆分形态下席位与
 * 容器都在工作机，控制面回环上的口席位够不着（3-5 写明的未做）；母舰 / 旧形态同一形状（D15）—— Studio 不再自己听 9222。留在这里的是只有控制面
 * 答得了的：HMAC key（`<dataDir>/cloak-gateway.key`）与按 db 判的 lv-* 可见性。接入端每个请求问一次 `cloak.admit {token, peerUid, turnKey}`（PROTOCOL §4.10），
 * 这里回 `{unit, lv}`；CDP 字节本地进容器，一个都不过链路。
 *
 *  · token = `<单元名>.<HMAC-SHA256(key, 单元名) 前 32 hex>`（shared `CLOAK_TOKEN_RE`；签名与恒时比较是 key-file.ts 的 `keyedSignature` /
 *    `keyedSignatureValid`，`hex32` 形态）—— 无状态可验，Studio 重启不失效、长寿对话席手里的照旧能用；轮换 = 删 key。ns = 单元名（gk-p-<n> / gk-s-<n>）。
 *  · **授权只认 token**（2-2）：身份 = token 里的单元名。接入端报的对端 uid（/proc/net/tcp）只是**本机一致性提示**（`peerUidHint` = 隔离开关）：
 *    对不上 / 认不出记一行 + `stats.peerMismatch`，token 有效照放（uid 只防误伤，威胁模型 S7）。
 *  · `lv-*`（按人的浏览器）不加前缀、跨项目共享：token 只认得出**单元**，同一单元可以同时有几个人的轮在跑，所以席位随请求出示轮 nonce
 *    （`GENKIAI_TURN_KEY`，接入端放进 `cloak.admit` 的 `turnKey`），一次准入回执只带**那一轮**此刻开着的 lv 指纹（发起人 + 那一轮里点过同意的人；
 *    与 http.ts 浏览器态端点的 restore 同一份判据）。没出示 / 不是这个单元活着的轮 ⇒ 空。接入端按回执过滤状态页、放行 /json/version 与
 *    upgrade —— 每个请求重问，轮一结束旧 ws 地址立刻连不回去。
 *  · 席位 env（exec.ts 的追加缝）：CLOAK_HOST / CLOAK_PORT = 接入端 hello 报的网关地址（`host.cloakGateway`）+ 本单元的 CLOAK_TOKEN；
 *    这台机器没起网关（没报）⇒ env 不动，席位按自己环境里的地址直连（母舰 / 开发态）。
 *  · 在线表 / 保留声明在接入端那头（连接就在那里）：拆分形态的控制面回收器经 `cloak.online` 取（`cloakOnline`），回执按不可信输入验形状。
 */
import { cloakOnlineReplyOf, CLOAK_LV_MAX, CLOAK_TOKEN_RE, parseUnitName } from "@genkiai-studio/shared/agent-protocol";
import { currentWorkAgent } from "./agent-client/boot.js";
import { worthLogging, type AgentLinkHost, type CloakAdmitRequest } from "./agent-client/link-host.js";
import { keyedSignature, keyedSignatureValid, loadOrCreateKeyFile } from "./key-file.js";
import { createLogger } from "./log.js";
import { unitUid } from "./units/registry.js";

const log = createLogger("cloak-gateway");

/** 签名器是 key-file.ts 那一份（`hex32` 形态 = W1 起的 `<ns>.<hex32>`，已发出去的照旧有效）。 */
export function mintCloakToken(key: Buffer, ns: string): string {
  return `${ns}.${keyedSignature(key, ns, "hex32")}`;
}

/** 验真：形状对且 HMAC 对（key-file.ts 的恒时比较）⇒ ns；否则 null。 */
export function verifyCloakToken(key: Buffer, token: string | null | undefined): string | null {
  const m = token ? CLOAK_TOKEN_RE.exec(token) : null;
  return m && keyedSignatureValid(key, m[1]!, m[2]!, "hex32") ? m[1]! : null;
}

export function unitUidOf(ns: string): number | null {
  const parsed = parseUnitName(ns);
  return parsed ? unitUid(parsed.num) : null;
}

/** key 文件：64 hex（32 字节）；没有就生成（0600）；形状不对就抛（原则 8：坏 key 不许静默换新让旧 token 全体失效又没人知道）。实现与席位会话 token 的 key 同一份（key-file.ts）。 */
export function loadOrCreateGatewayKey(file: string): Buffer {
  return loadOrCreateKeyFile(file, "cloak gateway key");
}

export interface CloakGatewayPolicy {
  /** 出示的轮 nonce 指的那一轮此刻开着的按人浏览器（lv-* 指纹）：那一轮的发起人 + 那一轮里点过同意的人（browser-access.ts）。nonce 没出示 /
   *  不是这个单元此刻活着的轮 ⇒ 空。`"pending"` = 此刻答不出（开机对账还没完成、上一个进程的轮还没接回）—— 回执带 lvPending，接入端按
   *  「没确认」而不是「没有」处理，不关人开着的连接。 */
  liveViewSeeds(ns: string, turnKey: string | null): string[] | "pending";
}

export interface CloakGatewayAuthorityOpts {
  keyFile: string;
  /** 隔离开着 ⇒ 核一下接入端报的对端 uid 是不是 token 单元的 uid：对不上 / 认不出只记日志 + 计数，**不拒**（2-2：授权只认 token）。 */
  peerUidHint: boolean;
}

export class CloakGatewayAuthority {
  /** 2-2 · 本机一致性提示的读数：token 有效、对端 uid 却对不上 / 认不出的次数（只记不拒）；`refused` = 形状 / HMAC 不对被拒的次数。 */
  readonly stats = { peerMismatch: 0, refused: 0 };
  /** lv-* 策略要 db / 单元表 / 员工表 —— 它们在接入端面之后才建好，studio.ts 建好再装；没装 ⇒ 回执 lvPending（单元自己的浏览器照常，lv-* 等策略装好）。 */
  policy: CloakGatewayPolicy | null = null;
  private readonly key: Buffer;

  constructor(private readonly opts: CloakGatewayAuthorityOpts) {
    this.key = loadOrCreateGatewayKey(opts.keyFile);
  }

  tokenFor(ns: string): string {
    return mintCloakToken(this.key, ns);
  }

  /** `cloak.admit` 的判定：token 验真 ⇒ 单元 + 出示的那一轮此刻开着的 lv-*（封顶 CLOAK_LV_MAX；答不出 ⇒ lvPending）；拒 ⇒ null（接入端回席位 401，文案不区分原因）。 */
  admit(req: CloakAdmitRequest): { unit: string; lv: string[]; lvPending?: true } | null {
    const ns = verifyCloakToken(this.key, req.token);
    if (!ns) {
      const n = ++this.stats.refused;
      if (worthLogging(n)) log.warn("cloak gateway: token refused", { count: n });
      return null;
    }
    if (this.opts.peerUidHint) this.notePeerHint(ns, req.peerUid);
    const seeds = this.policy?.liveViewSeeds(ns, req.turnKey) ?? "pending";
    return seeds === "pending" ? { unit: ns, lv: [], lvPending: true } : { unit: ns, lv: seeds.slice(0, CLOAK_LV_MAX) };
  }

  /**
   * 2-2 · 本机一致性提示：接入端报的回环对端 uid 是不是 token 单元的 uid。对不上 / 认不出（接入端没报、不是单元名）⇒ 记一行（1、2、4、8… 次）+
   * `stats.peerMismatch`；**不拒** —— token 是 Studio 签的授权，工作机的进程表只是那台机器上的旁证（而且是接入端说的，C12）。
   */
  private notePeerHint(ns: string, uid: number | null): void {
    const expected = unitUidOf(ns);
    if (expected !== null && uid === expected) return;
    const n = ++this.stats.peerMismatch;
    if (worthLogging(n)) log.warn("cloak gateway: peer uid does not match the token's unit (hint only; the token authorizes)", { ns, expected, uid, count: n });
  }

  /**
   * 席位 env：CLOAK_HOST / CLOAK_PORT 指向**这台工作机上**的网关（接入端 hello 报的地址）+ 本单元的 CLOAK_TOKEN。ns 为 null（负载没有单元）、
   * 此刻没有链路、或这台机器没起网关 ⇒ null，env 不动（席位按自己环境里的地址直连 —— 母舰 / 开发态今天的形态）。
   */
  seatEnvFor(ns: string | null): Record<string, string> | null {
    const gw = currentWorkAgent()?.info.host.cloakGateway;
    if (!ns || !gw) return null;
    return { CLOAK_HOST: gw.host, CLOAK_PORT: String(gw.port), CLOAK_TOKEN: this.tokenFor(ns) };
  }
}

/** 空表：没有链路 / 接入端没起网关 / 回执坏形状 —— 回收器那一拍只剩容器报的连接数（保守：没有在线表就没有「不在用」的证明，见 cloak-reaper.ts）。 */
const NO_TABLE = { seeds: new Set<string>(), keeps: {} as Record<string, number> };

/**
 * 工作机上网关的权威在线表与保留声明（`cloak.online`，PROTOCOL §4.10）—— 拆分形态的控制面回收器判「在用」/「保留」的输入。
 * 接入端没声明这个能力（老接入端 / 没起网关）⇒ 空表；回执按形状验（`cloakOnlineReplyOf`），不对 ⇒ 记坏回执、空表。
 */
export async function cloakOnline(link: AgentLinkHost | null): Promise<{ seeds: ReadonlySet<string>; keeps: Record<string, number> }> {
  if (!link || !link.info.capabilities.includes("cloak.online")) return NO_TABLE;
  let reply: Record<string, unknown>;
  try {
    reply = await link.request("cloak.online", {}, 10_000);
  } catch (err) {
    log.warn("cloak gateway: online table not available", { err: err instanceof Error ? err.message : String(err) });
    return NO_TABLE;
  }
  const table = cloakOnlineReplyOf(reply);
  if (!table) {
    link.noteBadReply("cloak.online", "seeds / keeps malformed or over the ceiling");
    return NO_TABLE;
  }
  return { seeds: new Set(table.seeds), keeps: table.keeps };
}
