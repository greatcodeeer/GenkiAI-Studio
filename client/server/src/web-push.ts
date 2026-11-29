/**
 * Web Push — 浏览器通知，零依赖直连各家 push service（RFC 8030/8291/8292）。
 * 与 push.ts (APNs) 平行的兄弟件：本进程直连各家 push service 时订阅数据不出自家 infra；接了 relay Notify 通道
 *（notify-sync.ts）的 Studio 会把订阅连同 VAPID 对交给 relay，由 relay 替它签发（2026-10-30 自节点 · 注释改成事实）。
 *
 * - VAPID 密钥对首启自动生成、kv 持久化（webpush:vapid）——零配置。
 * - 载荷 aes128gcm 加密（RFC 8291：ECDH P-256 + HKDF-SHA256 + AES-128-GCM，
 *   单记录，node:crypto 手写 ~30 行，不引第三方包——见 pnpm 供应链闸门）。
 * - 授权 RFC 8292 vapid t=<ES256 JWT>,k=<公钥>；JWT 按 push service origin 缓存。
 * - 死订阅（404/410）自动清库，与 APNs 的 Unregistered 自净同语义。
 *
 * 推送内容与 iOS 完全一致：调用方传同一个 PushNote（title/body/tab），
 * data 附 projectId/tab 供 service worker 点击深链。
 */
import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { StudioDb, WebPushSub } from "./db.js";
import { pushDestinationFields, type PushNote } from "./push.js";
import type { Agent } from "undici";
import { assertPublicEndpoint, pinnedDispatcher } from "./model-config.js";
import { createLogger } from "./log.js";

const log = createLogger("webpush");

/** JWT sub —— push service 要求语法合法的联系方式（不必真实收信）。
 *  2026-10-30 自节点 · env `STUDIO_WEBPUSH_CONTACT` 可改（`mailto:` / `https:`；裸邮箱补 `mailto:`；别的形状不收，回缺省）。 */
const VAPID_SUB = vapidContactOf(process.env["STUDIO_WEBPUSH_CONTACT"]);

/** VAPID 联系方式收口（RFC 8292 §2.1：`mailto:` 或 `https:` URI）。 */
export function vapidContactOf(raw: string | undefined): string {
  const s = (raw ?? "").trim();
  if (/^(?:mailto:\S+@\S+|https:\/\/\S+)$/i.test(s)) return s;
  if (/^[^\s@:]+@[^\s@]+$/.test(s)) return `mailto:${s}`;
  return "mailto:ops@genkiai.studio";
}

/** 通知存活期：与"回来看一眼"的场景匹配，过期不投即弃。 */
const TTL_SECONDS = 24 * 3600;

const b64u = (b: Buffer): string => b.toString("base64url");
/** 兼容 base64url / 标准 base64 两种客户端编码（subscribe 校验与加密共用）。 */
export const fromB64Any = (s: string): Buffer => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

export interface VapidKeys {
  /** 未压缩 P-256 公钥（65B）的 base64url —— applicationServerKey / k= 参数 */
  publicKey: string;
  /** 私钥 JWK（d/x/y）—— ES256 签 JWT 用 */
  privateJwk: { kty: "EC"; crv: "P-256"; d: string; x: string; y: string };
}

export class WebPushService {
  private keys!: VapidKeys;
  private signKey!: KeyObject;

  /** `allowPrivateHost`（接线层按部署给：云租户槽位 `cfg.relay` 在席 ⇒ false 拦内网，独立 / 母舰 ⇒ true 放）。
   *  缺省 false ⇒ 默认安全。投递前对订阅端点做公网校验 + 连接钉死，堵 SSRF 与 DNS rebinding（见 `deliver`）。 */
  constructor(private db: StudioDb, private allowPrivateHost = false) {
    // 自愈到底：kv 里 JSON 合法但 JWK 语义损坏（截断的 d、缺 x/y）会让 createPrivateKey
    // 抛错——推送小功能绝不能把整个网关拖进 crash-loop（对照 push.ts 的"降级禁用"，
    // 这里零配置自生成，重建密钥就是文档承诺的自愈）
    try {
      this.adoptKeys(this.loadOrCreateKeys());
    } catch (err) {
      log.warn("stored VAPID keys unusable — regenerating", { err: err instanceof Error ? err.message : String(err) });
      this.adoptKeys(this.generateKeys());
    }
  }

  private adoptKeys(keys: VapidKeys): void {
    this.signKey = createPrivateKey({ key: keys.privateJwk, format: "jwk" });
    this.keys = keys; // signKey 成功后才落位——半初始化状态不可见
  }

  /** 客户端 pushManager.subscribe 用的 applicationServerKey（base64url）。 */
  publicKey(): string {
    return this.keys.publicKey;
  }

  /** 2026-10-23 · 整对钥匙（含私钥 JWK）：只交给 relay 的 Notify 通道（notify-sync.ts），让 relay 替这台 Studio 签 Web Push。 */
  exportKeys(): VapidKeys {
    return { publicKey: this.keys.publicKey, privateJwk: { ...this.keys.privateJwk } };
  }

  /** Fire-and-forget：项目可见**且未静音**用户的全部浏览器订阅（收件人集合与 APNs
   *  notifyProject 同一个 `db.pushTargetsForProject()`，两通道不会各算各的）。 */
  notifyProject(projectId: string, note: PushNote): void {
    // 收件人经 pushTargetsForProject（已剔除把本项目静音的用户）
    const subs = this.db.pushTargetsForProject(projectId).flatMap((u) => this.db.webPushForUser(u.id));
    void this.fanout(subs, this.payloadOf(note, projectId)).catch((err) => log.warn("web push dispatch failed", { err: err instanceof Error ? err.message : String(err) }));
  }

  /** 按人投递（人类 @ 提及）——**刻意不过滤项目静音**（与 APNs notifyUsers 同口径：
   *  静音只挡项目级广播，点名找你照常送）。只发被点名那几个人的浏览器订阅，与 APNs
   *  `PushService.notifyUsers` 同扇出面、同 PushNote，两通道内容一致。
   *  可见性由调用方保证（ws-hub 从 usersForProject 里映射目标）。 */
  notifyUsers(userIds: readonly string[], projectId: string, note: PushNote): void {
    if (userIds.length === 0) return;
    const subs = [...new Set(userIds)].flatMap((uid) => this.db.webPushForUser(uid));
    void this.fanout(subs, this.payloadOf(note, projectId)).catch((err) => log.warn("web push notifyUsers failed", { err: err instanceof Error ? err.message : String(err) }));
  }

  /** 账号级额度提醒：只发这几个人的订阅（调用方传 Space 管理员）。返回是否至少送达一个订阅。 */
  async notifyUsage(userIds: readonly string[], note: PushNote): Promise<boolean> {
    try {
      return await this.fanout([...new Set(userIds)].flatMap((uid) => this.db.webPushForUser(uid)), this.payloadOf(note));
    } catch (err) {
      log.warn("web push notifyUsage failed", { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** 统一扇出（endpoint 是 PK，天然无重复）。返回是否至少一个订阅送达。 */
  private async fanout(subs: WebPushSub[], payload: Buffer): Promise<boolean> {
    if (subs.length === 0) return false;
    const results = await Promise.all(subs.map((s) => this.deliver(s, payload)));
    return results.some(Boolean);
  }

  private payloadOf(note: PushNote, projectId?: string): Buffer {
    return Buffer.from(
      JSON.stringify({
        title: note.title ?? "GenkiAI Studio",
        body: note.body,
        ...(projectId ? { projectId } : {}),
        ...pushDestinationFields(note),
      }),
      "utf8",
    );
  }

  /** 单订阅投递：加密 → POST。永久性失败自清库：404/410（订阅死亡）、401/403
   *  （VAPID 换钥后的 mismatch——文档承诺的换钥自愈路径，留着只会永远失败刷日志）、
   *  以及密钥结构非法（加密都过不去，永无送达可能）。返回是否送达。 */
  private async deliver(sub: WebPushSub, payload: Buffer): Promise<boolean> {
    let origin: string;
    let body: Buffer;
    try {
      origin = new URL(sub.endpoint).origin;
    } catch {
      this.db.deleteWebPush(sub.endpoint);
      return false;
    }
    try {
      body = this.encrypt(payload, sub);
    } catch (err) {
      // 坏密钥（长度不对/非法曲线点）在任何未来投递中都同样失败——直接清
      log.warn("web push subscription has unusable keys — purging", { origin, err: err instanceof Error ? err.message : String(err) });
      this.db.deleteWebPush(sub.endpoint);
      return false;
    }
    // 第五轮安全 · SSRF + DNS rebinding：订阅端点由任一成员自报。多租户槽位（`cfg.relay` 在席）里一个成员能借投递
    // 让控制机对内网 / 别的槽位回环 / IMDS 发 POST。投递前解析主机名、拒私网 / 回环 / 链路本地 / ULA / CGNAT / 多播，
    // 并把校验过的地址钉死进连接（堵「校验一次解析、连接另一次解析」的 rebinding）。重定向一律不跟（见 redirect: "manual"，
    // 否则端点回一个 302 到 http://169.254.169.254 就绕过了 https 闸）。母舰 / 独立（allowPrivateHost）跳过解析闸，仍不跟转。
    let dispatcher: Agent | undefined;
    if (!this.allowPrivateHost) {
      try {
        dispatcher = pinnedDispatcher(await assertPublicEndpoint(sub.endpoint));
      } catch (err) {
        // 解析不到或指向私网（含投递期 rebinding）：本次不投，但不清库（可能是暂时性解析失败，清了会误删正常订阅）。
        log.warn("web push endpoint failed public-address check — skipping delivery", { origin, err: err instanceof Error ? err.message : String(err) });
        return false;
      }
    }
    try {
      const init: RequestInit = {
        method: "POST",
        headers: {
          authorization: `vapid t=${this.authJwt(origin)}, k=${this.keys.publicKey}`,
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(TTL_SECONDS),
          urgency: "high",
        },
        body,
        signal: AbortSignal.timeout(15_000),
        redirect: "manual",
      };
      // `dispatcher` 是 undici（Node 内置 fetch 底层）的 RequestInit 扩展；@types/node 捆的 undici-types 与本地 undici 版本
      // 不一致，交叉类型对不上，故松散挂上（运行时已验证全局 fetch 读取 dispatcher.connect.lookup）。与 model-config 同法。
      if (dispatcher) (init as unknown as { dispatcher?: unknown }).dispatcher = dispatcher;
      const res = await fetch(sub.endpoint, init);
      // 不读的响应体要显式取消，连接才会归还 / 关闭（推送服务成功时回空体 201）。
      if (res.ok) {
        void res.body?.cancel().catch(() => {});
        return true;
      }
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
        log.info("purging web push subscription", { origin, status: res.status });
        void res.body?.cancel().catch(() => {});
        this.db.deleteWebPush(sub.endpoint);
        return false;
      }
      log.warn("push service rejected a web push", { origin, status: res.status, body: (await res.text().catch(() => "")).slice(0, 140) });
      return false;
    } catch (err) {
      log.warn("web push delivery threw", { origin, err: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      // 一次性钉死连接池：每次投递各建一个 Agent，用完即关（与 model-config probeCustomEndpoint 同法），不留闲置 socket。
      void dispatcher?.close().catch(() => {});
    }
  }

  /** RFC 8291 aes128gcm 单记录加密：
   *  IKM = HKDF(salt=auth, ikm=ECDH(as, ua), info="WebPush: info"||0||ua_pub||as_pub, 32)
   *  CEK/NONCE = HKDF(salt=salt16, ikm=IKM, info="Content-Encoding: aes128gcm|nonce"||0, 16/12)
   *  体 = salt(16)||rs(4)||idlen(1)||as_pub(65)||GCM(明文||0x02)。 */
  private encrypt(payload: Buffer, sub: WebPushSub): Buffer {
    const uaPub = fromB64Any(sub.p256dh);
    const authSecret = fromB64Any(sub.auth);
    if (uaPub.length !== 65 || authSecret.length !== 16) throw new Error(`bad subscription keys (p256dh=${uaPub.length}B auth=${authSecret.length}B)`);
    const ecdh = createECDH("prime256v1");
    const asPub = ecdh.generateKeys();
    const shared = ecdh.computeSecret(uaPub);
    const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPub, asPub]);
    const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
    const salt = randomBytes(16);
    const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
    const cipher = createCipheriv("aes-128-gcm", cek, nonce);
    const sealed = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
    const header = Buffer.alloc(16 + 4 + 1);
    salt.copy(header, 0);
    header.writeUInt32BE(4096, 16); // rs：单记录，任意 ≥ 体积的值
    header.writeUInt8(asPub.length, 20);
    return Buffer.concat([header, asPub, sealed]);
  }

  /** RFC 8292 授权 JWT（ES256，aud = push service origin）。每次现签——
   *  ES256 一次 ~0.2ms、只发生在推送扇出时，不值得为它养一个按用户可控 origin
   *  增长的缓存（也消掉 exp 与缓存窗的隐式耦合）。 */
  private authJwt(audience: string): string {
    const now = Math.floor(Date.now() / 1000);
    const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const payload = b64u(Buffer.from(JSON.stringify({ aud: audience, exp: now + 12 * 3600, sub: VAPID_SUB })));
    const signingInput = `${header}.${payload}`;
    const sig = sign("sha256", Buffer.from(signingInput), { key: this.signKey, dsaEncoding: "ieee-p1363" });
    return `${signingInput}.${b64u(sig)}`;
  }

  /** kv 持久化的 VAPID 密钥对；缺失/损坏则生成新对（旧订阅随之失效属预期——
   *  浏览器端启动重订阅 + deliver 的 401/403 清库让存量自然换代）。 */
  private loadOrCreateKeys(): VapidKeys {
    const raw = this.db.kvGet("webpush:vapid");
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as VapidKeys;
        if (parsed.publicKey && parsed.privateJwk?.d) return parsed;
      } catch {
        /* 损坏则重建 */
      }
    }
    return this.generateKeys();
  }

  private generateKeys(): VapidKeys {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = pair.privateKey.export({ format: "jwk" }) as VapidKeys["privateJwk"];
    // 未压缩点 0x04||x||y —— applicationServerKey 要的原始形态
    const publicKey = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]));
    const keys: VapidKeys = { publicKey, privateJwk: jwk };
    this.db.kvSet("webpush:vapid", JSON.stringify(keys));
    log.info("generated new VAPID keypair for web push");
    return keys;
  }
}
