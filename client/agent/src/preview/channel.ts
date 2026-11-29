/**
 * `preview.*` 通道（PROTOCOL §4.5，3-4）：预览在**这台机器上**才做得了的四件事 —— dev server 本身仍由 Studio 经 `proc.spawn` 起
 *（同一套席位规则、同一张命令表，没有第二条起进程的路），这里只管它周围的东西：
 *  · `preview.open { projectId, public }` ⇒ 在回环上分一个端口（`listen(0)`，strictPort 由 dev 命令兜 TOCTOU）；按单元登记环回闸
 *    （`sudo genkiai-preview-fw allow <口> <单元>`：同机别的单元连它 reject —— 从前 Studio 本机 sudo 的 `TODO(3-4)`）；公网模式再在段里开闸
 *    （`gate.ts`，未 arm 前一律 403）。**先登记、再把端口交出去**：dev server 绑口时闸已在（W9 review #1 [4]）。
 *  · `preview.arm { projectId, token }` ⇒ 把控制面签的 token 交给闸：载荷的 (机器, 项目, 公网端口) 与期限按 `previewTokenFits` 判（E13 ③），
 *    对不上 ⇒ `EACCES`。再 arm 一枚 = 换 token，旧链接当场失效。
 *  · `preview.probe { projectId, path }` ⇒ 对这个预览的回环端口 GET 一次，回状态（Studio 据此判就绪 —— 探活只能在 dev server 所在的机器上做）。
 *  · `preview.close { projectId }` ⇒ 关闸放端口；环回闸**只在那个口没人听了才撤**（dev server 杀不死 ⇒ 闸留着，回执 `held` 点名），
 *    之后每一拍复查。判据是「口有没有人听」这一事实本身，不是 Studio 说它死没死。
 *  · `preview.list` ⇒ 开着的预览（Studio 重启后据此认领 / 收掉，接入端里的闸比 Studio 活得长）。
 * 每一拍（60 s）对开着的预览幂等重登记环回闸（发版热装 nft 表 / 表被重建之后 ≤ 一拍补回），并复查待撤的口。
 * 链路断了什么都不动：闸与 dev server 都比 Studio 活得长（控制面挂了公网预览照常 —— 大纲 §0 故障影响），下一个 Studio 按 list 认领。
 * **接入端自己重启**（3-4 review）：开着的预览落在 `<dir>/previews.json`（`dir` = 注入的 GENKIAI_AGENT_DIR，与 proc.ts 的持久会话落账同一个目录）；
 * 下一个接入端启动时把 dev server 还在听回环口的认回 —— 闸在同一个公网口上重开、**未 arm**（Studio 认领时再 arm），环回闸重登记；dev server 不在了的作废。
 * 读的环境只有 `GENKIAI_AGENT_PREVIEW_PORTS`（公网段覆盖）与 `GENKIAI_AGENT_PREVIEW_FW`（助手路径），外加起进程同一套席位身份的输入（seat.ts）；碰的文件只有那一份记录。
 * 5-2 review · 回环口的属主（`acceptedBy`，main.ts 注入 proc-net 的读法）：闸连上回环口之后、转发任何字节之前核「接受**这条**连接的 socket 是这个预览的
 * 单元的」—— 环回闸管的是谁**连得上**这个口，管不住别的单元的席位抢先 / 事后**绑**它（dev server 起不来或死了的那一刻）；核的是这条连接对面那一行的
 * uid = 单元的 uid（30000 + n），每条连接现查、不缓存（复审：从前查 LISTEN 行、缓存 1 s —— 口一换主，那一秒里的请求照样转给新主）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { request } from "node:http";
import { join } from "node:path";
import type { FrameLink } from "@genkiai-studio/shared/agent-link";
import {
  parseUnitName,
  PREVIEW_CAPABILITIES,
  PREVIEW_PUBLIC_PORT_RANGE,
  previewTokenClaimsUnverified,
  previewTokenFits,
  type PreviewArmFrame,
  type PreviewCloseFrame,
  type PreviewOpened,
  type PreviewOpenFrame,
  type PreviewProbeFrame,
  type PreviewRecord,
  UNIT_UID_BASE,
} from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "../agent.js";
import type { Logger } from "../log.js";
import { seatHostFromEnv, seatUserFor } from "../seat.js";
import { sudoHelperRun, type HelperRun } from "../unit.js";
import type { UnitLookup } from "../units.js";
import { openGate, PreviewGate } from "./gate.js";

/** 环回闸助手的缺省路径（sudoers 只放行这一条，genkiai-host-migrate 的 PREVIEW_FW_LINE）。 */
export const PREVIEW_FW_DEFAULT = "/usr/local/sbin/genkiai-preview-fw";
const FENCE_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 3_000;
const LISTEN_CHECK_MS = 1_000;
const TICK_MS = 60_000;
/** 开着的预览的记录（`<dir>/previews.json`）：接入端重启后认回用。 */
export const PREVIEWS_FILE = "previews.json";

/** `GENKIAI_AGENT_PREVIEW_PORTS="3000-3099"` 覆盖公网段（冒烟）；格式不对回缺省。 */
export function previewPortRange(env: NodeJS.ProcessEnv): [number, number] {
  const m = (env["GENKIAI_AGENT_PREVIEW_PORTS"] ?? "").trim().match(/^(\d{2,5})-(\d{2,5})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a >= 1024 && b >= a && b <= 65535) return [a, b];
  }
  return [PREVIEW_PUBLIC_PORT_RANGE[0], PREVIEW_PUBLIC_PORT_RANGE[1]];
}

/** 系统临时端口：listen(0) 取号即关（dev 命令的 strictPort 兜住 TOCTOU —— 被抢就起不来、转 error）。只绑回环。 */
function allocLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** 回环上这个口此刻有没有人在听（连得上 ⇒ 有；连不上也不拒、超时 ⇒ 按「还在」算：闸宁可留着）。 */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port });
    const done = (v: boolean): void => {
      s.destroy();
      resolve(v);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(LISTEN_CHECK_MS, () => done(true));
  });
}

/** 对回环端口 GET 一次：回状态码；没连上 / 超时 ⇒ null。 */
function probe(port: number, path: string): Promise<number | null> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", timeout: PROBE_TIMEOUT_MS }, (res) => {
      res.destroy();
      resolve(res.statusCode ?? null);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export interface PreviewChannelOptions {
  /** 这台机器的 id（token 绑的那一个；引导之后才有，所以是取值函数）。 */
  machineId: () => string;
  /** 租户 uid 隔离（config.isolation）：关着 ⇒ 没有单元，环回闸不登记。 */
  isolation: boolean;
  /** 目录属主 → 单元（units.ts `unitLookupByOwner(config.roots)`，与起进程同一个身份来源）。 */
  unitOf: UnitLookup;
  env: NodeJS.ProcessEnv;
  log: Logger;
  /** 换掉真执行（冒烟）；缺省 `sudo -n -- <GENKIAI_AGENT_PREVIEW_FW> <argv…>`。 */
  fenceRun?: HelperRun;
  tickMs?: number;
  /** 接入端的数据目录（GENKIAI_AGENT_DIR）：开着的预览落 `<dir>/previews.json`，重启后认回；不给 ⇒ 不落、不认回（进程内冒烟）。 */
  dir?: string;
  /** 接受了「闸本端口 `clientPort` → 回环口 `port`」这条连接的 socket 的 uid（main.ts 注入 proc-net 的读法）；读不到 ⇒ null。不给 ⇒ 闸不核属主（冒烟 / 母舰）。 */
  acceptedBy?: (port: number, clientPort: number) => Promise<number | null>;
}

/** 盘上一条预览记录（接入端自己写的，读回来仍逐字段验）。 */
interface PreviewOnDisk {
  projectId: string;
  port: number;
  publicPort: number | null;
  user: string | null;
}
const isPort = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1024 && v <= 65535;
function isPreviewOnDisk(v: unknown): v is PreviewOnDisk {
  const r = v as PreviewOnDisk;
  return !!r && typeof r === "object" && typeof r.projectId === "string" && isPort(r.port) && (r.publicPort === null || isPort(r.publicPort)) && (r.user === null || typeof r.user === "string");
}

interface OpenPreview {
  projectId: string;
  /** dev server 的回环端口 */
  port: number;
  gate: PreviewGate | null;
  /** 环回闸登记给谁（单元名）；null = 这台机器 / 这个项目没有单元，不登记。 */
  user: string | null;
  /** 上一次登记的结果（只在翻转时记日志）。 */
  fenced: boolean | null;
}

export class PreviewChannel implements Channel {
  readonly prefix = "preview";
  readonly capabilities = PREVIEW_CAPABILITIES;
  private readonly previews = new Map<string, OpenPreview>();
  /** 每个项目此刻排着的请求链（`serial`）。 */
  private readonly inflight = new Map<string, Promise<void>>();
  /** 关了闸、环回闸还攥着的口：端口 → 项目与属主单元（口放了才撤）。 */
  private readonly held = new Map<number, { projectId: string; user: string }>();
  private readonly range: [number, number];
  private readonly fenceRun: HelperRun;
  private readonly timer: ReturnType<typeof setInterval>;
  private ticking = false;
  /** `<dir>/previews.json`；null = 不落。 */
  private readonly file: string | null;
  /** 启动时的认回在途：请求等它跑完再答（Studio 开机认领的 `preview.list` 要看到认回的）。 */
  private readonly restored: Promise<void>;

  constructor(private readonly opts: PreviewChannelOptions) {
    this.range = previewPortRange(opts.env);
    this.fenceRun = opts.fenceRun ?? sudoHelperRun((opts.env["GENKIAI_AGENT_PREVIEW_FW"] ?? "").trim() || PREVIEW_FW_DEFAULT);
    this.file = opts.dir ? join(opts.dir, PREVIEWS_FILE) : null;
    this.restored = this.restore();
    this.timer = setInterval(() => void this.tick(), opts.tickMs ?? TICK_MS);
    this.timer.unref();
  }

  /** 帧的形状已由 shared 的 SHAPES 验过（agent.ts 分发之前），这里按类型读字段。同一个项目的 open / arm / probe / close 串行（`serial`）。 */
  async request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    await this.restored;
    if (t === "preview.list") {
      link.reply(id, { previews: this.list() });
      return;
    }
    const projectId = (frame as { projectId?: unknown }).projectId;
    if (typeof projectId !== "string") {
      link.fail(id, "EBADFRAME", `unknown ${t}`);
      return;
    }
    await this.serial(projectId, async () => {
      if (t === "preview.open") link.reply(id, { ...(await this.open(projectId, (frame as unknown as PreviewOpenFrame).public)) });
      else if (t === "preview.arm") link.reply(id, { rotated: this.arm(projectId, (frame as unknown as PreviewArmFrame).token) });
      else if (t === "preview.probe") link.reply(id, { status: await probe(this.need(projectId).port, (frame as unknown as PreviewProbeFrame).path) });
      else if (t === "preview.close") link.reply(id, { held: await this.close((frame as unknown as PreviewCloseFrame).projectId) });
      else link.fail(id, "EBADFRAME", `unknown ${t}`);
    });
  }

  /**
   * 同一个项目的请求排队跑（3-4 review）：两个并发的 `preview.open` 从前各开一道闸、后者盖掉前者的登记 ⇒ 前者的公网口漏在段里没人关。
   * 排在后面的 open 走到 `open()` 时前者已登记完，照常先关它。失败照样传给调用方（agent.ts 回 fail），只是不打断队列。
   */
  private serial<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.inflight.get(projectId) ?? Promise.resolve()).then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    this.inflight.set(projectId, settled);
    void settled.then(() => {
      if (this.inflight.get(projectId) === settled) this.inflight.delete(projectId);
    });
    return run;
  }

  /** 诊断 / 冒烟：开着的预览。 */
  list(): PreviewRecord[] {
    return [...this.previews.values()].map((p) => ({ projectId: p.projectId, port: p.port, publicPort: p.gate?.publicPort ?? null }));
  }

  /** 收摊（冒烟 / 进程退出前）：停拍、关所有闸。环回闸与盘上的记录不动 —— dev server 不随接入端走，下一个接入端按记录认回。 */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all([...this.previews.values()].map((p) => p.gate?.close()));
    this.previews.clear();
  }

  /** 开着的预览 → `<dir>/previews.json`（同步小文件；写失败只记警告，不挡预览）。 */
  private save(): void {
    if (!this.file) return;
    const previews: PreviewOnDisk[] = [...this.previews.values()].map((p) => ({ projectId: p.projectId, port: p.port, publicPort: p.gate?.publicPort ?? null, user: p.user }));
    try {
      writeFileSync(this.file, `${JSON.stringify({ previews })}\n`, { mode: 0o600 });
    } catch (err) {
      this.opts.log.warn("preview record write failed", { file: this.file, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * 启动时认回上一个接入端开着的预览：dev server 还在听回环口的才算 —— 闸在同一个公网口上重开（未 arm：Studio 认领时按 pidfile 那枚再 arm）、环回闸重登记；
   * 口没人听了 / 闸重开不了（口被占）的作废（Studio 认领时对不上 ⇒ 按陈旧收）。记录是接入端自己写的，读回来照样逐字段验。
   */
  private async restore(): Promise<void> {
    if (!this.file) return;
    let recs: unknown;
    try {
      recs = (JSON.parse(readFileSync(this.file, "utf8")) as { previews?: unknown }).previews;
    } catch {
      return; // 没有 / 坏了 ⇒ 没有可认回的
    }
    if (!Array.isArray(recs)) return;
    for (const r of recs) {
      if (!isPreviewOnDisk(r) || this.previews.has(r.projectId) || !(await listening(r.port))) continue;
      const p: OpenPreview = { projectId: r.projectId, port: r.port, gate: null, user: r.user, fenced: null };
      if (r.publicPort !== null) {
        const gate = new PreviewGate(r.publicPort, r.port, this.opts.log.child("gate"), Date.now, this.ownedBy(r.port, r.user));
        try {
          await gate.listen();
        } catch (err) {
          this.opts.log.warn("preview gate could not be reopened; preview not adopted", { projectId: r.projectId, publicPort: r.publicPort, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        p.gate = gate;
      }
      this.previews.set(p.projectId, p);
      if (p.user) await this.assertFence(p);
      this.opts.log.info("preview adopted from the previous agent", { projectId: p.projectId, port: p.port, publicPort: p.gate?.publicPort ?? null });
    }
    this.save();
  }

  private need(projectId: string): OpenPreview {
    const p = this.previews.get(projectId);
    if (!p) throw coded("ENOENT", `no open preview for project ${projectId}`);
    return p;
  }

  /**
   * 闸的属主判据（见文件头）：没有单元（隔离关 / 固定席位）或没注入读法 ⇒ 不核；否则接受这条连接的 socket 必须是单元的 uid —— 表读不到 / 找不到那一行 ⇒ 不转
   *（隔离开着的机器都是 Linux，读不到就是出了事）。每条连接现查。
   */
  private ownedBy(port: number, user: string | null): (clientPort: number) => Promise<boolean> {
    const unit = user ? parseUnitName(user) : null;
    const read = this.opts.acceptedBy;
    if (!unit || !read) return async () => true;
    const uid = UNIT_UID_BASE + unit.num;
    return async (clientPort) => (await read(port, clientPort)) === uid;
  }

  /** 环回闸登记给谁：dev server 以谁的身份跑（`seatUserFor`，proc.spawn 同一条判据）且那是一个单元；否则不登记（母舰 / 开发态 / 固定席位）。 */
  private fenceUserFor(projectId: string): string | null {
    try {
      const user = seatUserFor({ projectId }, seatHostFromEnv(this.opts.env, "", this.opts.isolation), this.opts.unitOf);
      return user && parseUnitName(user) ? user : null;
    } catch {
      return null; // 查不到单元：dev server 同一条判据也起不来（EPERM），这里没有要护的口
    }
  }

  private async open(projectId: string, isPublic: boolean): Promise<PreviewOpened> {
    await this.close(projectId); // 同一个项目再开：旧的先关（闸放端口，环回闸等口放了再撤）
    const user = this.fenceUserFor(projectId);
    const port = await allocLoopbackPort();
    const p: OpenPreview = { projectId, port, gate: null, user, fenced: null };
    this.previews.set(projectId, p);
    if (user) {
      await this.assertFence(p); // 先登记、再把端口交出去：dev server 绑口时闸已在
      if (!p.fenced) {
        // fail-closed（第五轮安全）：隔离单元要围栏才不被同机其它单元直连回环端口。nft / genkiai-preview-fw 未就位时
        // 从前只记一条 warn 就照样把端口交出去 ⇒ dev server 对同机其它租户裸奔。现在撤掉这次 open，不交端口；助手就位后重开。
        await this.close(projectId);
        throw coded("EPERM", `preview loopback fence could not be applied for ${projectId} (nft/genkiai-preview-fw not ready) — refusing to expose an unfenced dev server port to same-host units`);
      }
    }
    if (isPublic) {
      const used = new Set([...this.previews.values()].map((x) => x.gate?.publicPort ?? 0));
      try {
        p.gate = await openGate(this.range, used, (publicPort) => new PreviewGate(publicPort, port, this.opts.log.child("gate"), Date.now, this.ownedBy(port, user)));
      } catch (err) {
        await this.close(projectId); // 段用尽：回环端口与环回闸一起放掉（口没人听 ⇒ 当场撤）
        throw err;
      }
    }
    this.save();
    this.opts.log.info("preview opened", { projectId, port, publicPort: p.gate?.publicPort ?? null, fenced: p.fenced });
    return { port, publicPort: p.gate?.publicPort ?? null };
  }

  /** token 只记是否换了一枚，不记值（C10）。 */
  private arm(projectId: string, token: string): boolean {
    const p = this.need(projectId);
    if (!p.gate) throw coded("EINVAL", `preview ${projectId} has no public gate`);
    const claims = previewTokenClaimsUnverified(token);
    if (!claims || !previewTokenFits(claims, { m: this.opts.machineId(), p: projectId, port: p.gate.publicPort }, Date.now())) {
      throw coded("EACCES", "gate token refused: malformed, expired, or not bound to this machine / project / gate port");
    }
    const rotated = p.gate.arm(token, claims.exp);
    this.opts.log.info(rotated ? "preview gate token rotated" : "preview gate armed", { projectId, publicPort: p.gate.publicPort, exp: claims.exp });
    return rotated;
  }

  /** 关闸放端口；环回闸按口复查（没人听了才撤）。回这个项目还攥着闸的口。 */
  private async close(projectId: string): Promise<number[]> {
    const p = this.previews.get(projectId);
    if (p) {
      this.previews.delete(projectId);
      await p.gate?.close();
      if (p.user) this.held.set(p.port, { projectId, user: p.user });
      this.save();
      this.opts.log.info("preview closed", { projectId, port: p.port, publicPort: p.gate?.publicPort ?? null });
    }
    await this.releaseFences(projectId);
    return [...this.held].filter(([, h]) => h.projectId === projectId).map(([port]) => port);
  }

  /** 待撤的口里没人听了的：撤登记（best-effort：助手没到位也不再攥着 —— 与从前 Studio 本机那一版同一待遇）。`projectId` 为 null ⇒ 全部复查。 */
  private async releaseFences(projectId: string | null): Promise<void> {
    for (const [port, h] of [...this.held]) {
      if ((projectId !== null && h.projectId !== projectId) || (await listening(port))) continue;
      this.held.delete(port);
      const ok = await this.fence("deny", port, h.user);
      if (!ok) this.opts.log.warn("preview loopback fence could not be withdrawn (nft/genkiai-preview-fw not ready?)", { projectId: h.projectId, port });
    }
  }

  /** 登记 / 重登记（nft add element 幂等）；结果翻转时才记日志。 */
  private async assertFence(p: OpenPreview): Promise<void> {
    const ok = await this.fence("allow", p.port, p.user!);
    if (ok !== p.fenced) {
      if (ok) this.opts.log.info("preview loopback fence applied", { projectId: p.projectId, port: p.port });
      else this.opts.log.warn("preview loopback fence not applied (nft/genkiai-preview-fw not ready?) — dev server may be reachable by same-host units", { projectId: p.projectId, port: p.port });
    }
    p.fenced = ok;
  }

  private async fence(action: "allow" | "deny", port: number, user: string): Promise<boolean> {
    return (await this.fenceRun([action, String(port), user], FENCE_TIMEOUT_MS)).status === 0;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const p of [...this.previews.values()]) if (p.user && this.previews.get(p.projectId) === p) await this.assertFence(p);
      await this.releaseFences(null);
    } finally {
      this.ticking = false;
    }
  }
}
