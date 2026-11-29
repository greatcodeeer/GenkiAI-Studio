/**
 * T226 · Team 邀请即门户准入 —— 把「该被门户担保的邮箱全集」推给入口云门户（口径见下，T239 改口）。
 *
 * 病灶（2026-09-05）：Ethan 在母舰 Settings → Team 里加了一个邮箱，那人从 App 登录先撞门户内测闸
 * （当时的内测提示 "GenkiAI is in private beta"；2026-10-09 起名单外的人看到的是候补页）。邀请写在 Studio 的 sqlite，门户只认 relay.json 的 `betaAllowlist`，
 * 两套账互不相知。现在每台 Studio 自己为成员担保：
 *   - 租户机：隧道 `members` 帧（hello.ok 后立即一帧、变化即发；断连时静默，重连的 hello.ok 重放）；
 *   - 母舰：`/admin/members`（带目录条目 label/url，门户把它列成额外条目 —— 与 Zion 条目同型）。
 * 名单（T239 起）= **属于这台 Studio 至少一个 team（admin team 也算）的已注册用户** ∪ **指向仍存在的 team（或旧版无 team_id）的未认领邀请**，
 * 小写去重排序。T226 原口径是「已注册即担保」——Ethan 把母舰 teams 删光后，早先受邀的邮箱仍在目录里看到 Zion、进去零 team
 * （2026-09-07）。整体替换语义：移出最后一个 team / 删掉唯一 team / 撤销唯一邀请，下一帧名单里就没有他；加回即有。
 *
 * 去抖：Team 面板一次操作会连喊几次 broadcastTeams，合并成一次推；名单没变就不打网络。
 */
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";
import type { RelayAdmin } from "./relay-admin.js";
import type { RelayHostClient } from "./relay-client.js";

const log = createLogger("member-sync");

/** 母舰在门户担保表里的来源名与目录条目名（与 relay `ADMIN_EXTRA_SPACES` 的 Zion 同名，目录里看起来是同一条）。 */
export const MOTHERSHIP_MEMBER_SOURCE = "zion";
export const MOTHERSHIP_MEMBER_LABEL = "Zion";

export const MEMBER_SYNC_DEBOUNCE_MS = 750;
/** 母舰启动后首推的延迟：等 http/hub 起完，别和 gateway started 抢同一拍。 */
export const MEMBER_SYNC_BOOT_DELAY_MS = 3_000;

export interface MemberSyncDeps {
  db: Pick<StudioDb, "listUsers" | "listInvites" | "teamsOfUser" | "listTeams">;
  relayClient: Pick<RelayHostClient, "sendMembers"> | null;
  relayAdmin: Pick<RelayAdmin, "pushMembers"> | null;
  /** 母舰的目录条目；null = 不走管理端（租户机、或母舰没配 STUDIO_PUBLIC_URL）。 */
  entry: { source: string; label: string; url: string } | null;
  /** T260(3) · 启动收口：boot 窗口内的那次 vouched 折进 `boot settled`（回 true ⇒ 本行降 debug）；缺省不折。push failed 的 WARN 不经它。 */
  foldBootLine?: (fields: Record<string, unknown>) => boolean;
  /** 测试注入 */
  debounceMs?: number;
  bootDelayMs?: number;
}

export class MemberSync {
  private timer: NodeJS.Timeout | null = null;
  private bootTimer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private dirty = false;
  /** 上一次成功推到管理端的名单（相同就不再打网络） */
  private lastAdminPushed: string | null = null;
  /** 隧道路最近一次成功发出的名单签名（review#1 minor：从前只有母舰路做「名单没变不打网络」）；重连重放由 relay-client 的 hello.ok 自己发，不经这里 */
  private lastTunnelPushed: string | null = null;
  private stopped = false;

  constructor(private deps: MemberSyncDeps) {}

  /**
   * 该被门户担保的邮箱全集（T239）：
   *   - 已注册用户：**属于至少一个 team** 才算（`teamsOfUser` 非空；admin team 是 team，所以 owner/管理员恒在）——
   *     只有用户行、不在任何 team 的人，门户不再给他列这个 space（他进来也只会看到零个 team）；
   *   - 未认领邀请：指向的 team **仍存在**（或旧版通用邀请没有 team_id）才算 —— `deleteTeam` 会连带删邀请，这里是防御纵深。
   * 判据是「属于 team」而不是「看得到项目」：team 存在但一个项目都没挂的成员仍是成员。小写去重排序，形状稳定（可直接比较）。
   */
  emails(): string[] {
    const out = new Set<string>();
    const teams = new Set(this.deps.db.listTeams().map((t) => t.id));
    for (const u of this.deps.db.listUsers()) {
      const e = u.email.trim().toLowerCase();
      if (!e) continue;
      if (this.deps.db.teamsOfUser(u.id).length === 0) continue;
      out.add(e);
    }
    for (const inv of this.deps.db.listInvites()) {
      if (inv.claimedAt) continue;
      if (inv.teamId && !teams.has(inv.teamId)) continue;
      const e = inv.email.trim().toLowerCase();
      if (e) out.add(e);
    }
    return [...out].sort();
  }

  get enabled(): boolean {
    return !!this.deps.relayClient || !!(this.deps.relayAdmin && this.deps.entry);
  }

  start(): void {
    if (!this.enabled) return;
    // 租户机那条路由 hello.ok 自己重放；这里的首推只对管理端那条路有意义
    if (this.deps.relayAdmin && this.deps.entry) {
      this.bootTimer = setTimeout(() => {
        this.bootTimer = null;
        this.schedule("boot");
      }, this.deps.bootDelayMs ?? MEMBER_SYNC_BOOT_DELAY_MS);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = null;
    this.bootTimer = null;
  }

  /** 去抖后推一次；推的过程中又来变化 ⇒ 完成后再推一次（不丢最后一次变化）。 */
  schedule(reason: string): void {
    if (this.stopped || !this.enabled) return;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(reason);
    }, this.deps.debounceMs ?? MEMBER_SYNC_DEBOUNCE_MS);
  }

  /** 冒烟用：等在途与排队的推送全部落定。 */
  async settle(): Promise<void> {
    while (this.timer || this.inflight) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
        void this.flush("settle");
      }
      await this.inflight;
    }
  }

  private flush(reason: string): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      while (this.dirty && !this.stopped) {
        this.dirty = false;
        await this.pushOnce(reason);
      }
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async pushOnce(reason: string): Promise<void> {
    let emails: string[];
    try {
      emails = this.emails();
    } catch (err) {
      log.warn("member list unavailable", { reason, err: err instanceof Error ? err.message : String(err) });
      return;
    }
    const key = emails.join(",");
    let viaTunnel = false;
    if (this.deps.relayClient && key !== this.lastTunnelPushed) {
      viaTunnel = this.deps.relayClient.sendMembers();
      if (viaTunnel) this.lastTunnelPushed = key;
    }
    let viaAdmin: "sent" | "unchanged" | "failed" | "off" = "off";
    if (this.deps.relayAdmin && this.deps.entry) {
      if (key === this.lastAdminPushed) viaAdmin = "unchanged";
      else {
        const r = await this.deps.relayAdmin.pushMembers({ ...this.deps.entry, emails });
        if (r.ok) {
          this.lastAdminPushed = key;
          viaAdmin = "sent";
          const fields = { reason, count: emails.length, via: "admin", upstreamMs: r.upstream.ms, detail: r.detail };
          log[this.deps.foldBootLine?.(fields) ? "debug" : "info"]("portal members vouched", fields);
        } else {
          viaAdmin = "failed";
          // 不重试：下一次变化 / 下一次启动会再推；这一行是值班看得到的唯一线索
          log.warn("portal members push failed", { reason, count: emails.length, detail: r.detail, upstreamMs: r.upstream.ms, upstreamStatus: r.upstream.status });
        }
      }
    }
    if (viaTunnel) {
      const fields = { reason, count: emails.length, via: "tunnel" };
      log[this.deps.foldBootLine?.(fields) ? "debug" : "info"]("portal members vouched", fields);
    }
    else if (viaAdmin === "off" && this.deps.relayClient && key !== this.lastTunnelPushed) log.debug("members frame deferred (relay not connected)", { reason, count: emails.length });
  }
}
