/**
 * 2026-10-25 · AI 计费方式（Ethan）：owner 第一次进 Space 先选 —— **平台额度**（relay 替这个 Space 开一把 Vercel AI Gateway key，开通即赠 $5）
 * 或**订阅账号**（自己的 Claude / Codex CLI 登录，老形态）。
 *
 * 这里是 Studio 这一侧的编排：key 的事实源是 `model-config.json` 的 billing 段（model-config.ts，0600，对外只给 hasKey）；开 key 走隧道
 * `gateway.key.req`（relay-client.ts；relay gateway.ts 持 Vercel 团队令牌）；用量走 `gateway.usage.req`，这里缓存 60 s。
 *   - 选「平台额度」：本机没 key ⇒ 向 relay 要（relay 不在 / 老 relay / 母舰 ⇒ 503 `gateway_unavailable`；relay 回失败 ⇒ 502 `gateway_<机器码>`）；
 *     有 key ⇒ 只改模式。选「订阅账号」：只改模式，key 留着（切回来直接复用、赠额不丢）。
 *   - `platformAvailable` = relay 此刻报了 gateway 位 **或** 本机已持有 key：relay 掉线不影响已经拿到 key 的 Space 继续用。
 *   - 2026-10-30 自节点 · **自有 key**（`ownKey`）：管理员在 `/admin` 填自己的 Vercel key（admin-api.ts → `ModelConfigStore.setOwnKey`），
 *     与 relay 开的 key 同一个计费段、同一条传输。没有赠额（`grantedUsd` / `giftUsd` 报 null）、不问 relay 用量（`spentUsd` 恒 null，
 *     用量去 Vercel 控制台看）；选「平台额度」= 只改模式，选「订阅账号」照旧留着 key。
 * 所有登录用户都读得到 view（Status 面板显示剩余）；只有 owner 能改（http.ts `requireOwner`）。
 */
import type { AiBillingMeta, AiBillingMode } from "@genkiai-studio/shared/types";
import { ModelConfigError, type ModelConfigStore } from "./model-config.js";
import type { RelayGatewayKeyReply, RelayGatewayUsageReply } from "./relay-client.js";
import { createLogger } from "./log.js";

const log = createLogger("ai-billing");

export const AI_BILLING_USAGE_CACHE_MS = 60_000;

/** relay-client.ts 里这里用到的那几样（冒烟用假的）。 */
export interface AiBillingRelay {
  readonly gatewayAvailable: boolean;
  readonly relayGateway: { giftUsd: number } | null;
  gatewayKeyRequest(): Promise<RelayGatewayKeyReply>;
  gatewayUsageRequest(): Promise<RelayGatewayUsageReply>;
}

export interface AiBillingDeps {
  modelConfig: ModelConfigStore;
  relay: AiBillingRelay | null;
  now?: () => number;
}

export class AiBillingError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = "AiBillingError";
  }
}

export class AiBilling {
  /** 最近一次问到的用量（按 keyId 记：换了 key 作废）。 */
  private usage: { keyId: string; spentUsd: number | null; at: number } | null = null;
  private usageInflight: Promise<void> | null = null;
  /** 在途的选择：同一模式的并发点按复用它；**不同**模式排在它后面跑（review#3 #1：从前不看模式一律复用 ⇒ 另一台设备选订阅会拿到平台额度的结果）。 */
  private choosing: { mode: AiBillingMode; p: Promise<AiBillingMeta> } | null = null;

  constructor(private readonly deps: AiBillingDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  view(): AiBillingMeta {
    const b = this.deps.modelConfig.billing();
    const ownKey = b.kind === "own";
    const relayGateway = this.deps.relay?.gatewayAvailable ? this.deps.relay.relayGateway : null;
    const usage = !ownKey && this.usage && this.usage.keyId === b.keyId ? this.usage : null;
    return {
      mode: b.mode,
      platformAvailable: relayGateway !== null || b.hasKey,
      // 2026-10-30 自节点 · 自有 key 没有赠额 / 上限：两格报 null（页面不画「$0 included」）
      giftUsd: ownKey ? null : (relayGateway?.giftUsd ?? null),
      hasKey: b.hasKey,
      grantedUsd: ownKey ? null : b.grantedUsd,
      spentUsd: usage?.spentUsd ?? null,
      spentAt: usage?.at ?? null,
      ownKey,
    };
  }

  /** owner 的选择：同一模式的并发点按复用同一次（开 key 只开一把）；不同模式串行、各自生效（后到的赢，与单设备先后点按同义）。 */
  choose(mode: AiBillingMode): Promise<AiBillingMeta> {
    const cur = this.choosing;
    if (cur && cur.mode === mode) return cur.p;
    const run = (): Promise<AiBillingMeta> => this.chooseNow(mode);
    const p = (cur ? cur.p.then(run, run) : run()).finally(() => {
      if (this.choosing?.p === p) this.choosing = null;
    });
    this.choosing = { mode, p };
    return p;
  }

  private async chooseNow(mode: AiBillingMode): Promise<AiBillingMeta> {
    const store = this.deps.modelConfig;
    if (mode === "subscription") {
      store.setBillingMode("subscription");
      return this.view();
    }
    // 已持有 key（relay 开过的，或自节点管理员自填的 own key）⇒ 下面只改模式，不再向 relay 要
    if (!store.billing().hasKey) {
      const relay = this.deps.relay;
      if (!relay?.gatewayAvailable) throw new AiBillingError("gateway_unavailable", 503, "API KEY is not available right now: the relay is offline or does not offer it to this Space.");
      const r = await relay.gatewayKeyRequest();
      if (!r.ok) {
        log.warn("platform key request failed", { error: r.error });
        throw new AiBillingError(`gateway_${r.error}`, r.error === "relay_disconnected" || r.error === "relay_timeout" ? 503 : 502, `The relay could not issue this Space's key (${r.error}).`);
      }
      store.setPlatformKey({ key: r.key, keyId: r.keyId, grantedUsd: r.grantedUsd });
      this.usage = { keyId: r.keyId, spentUsd: 0, at: this.now() };
      log.info("platform credits chosen; key issued", { keyId: r.keyId, grantedUsd: r.grantedUsd });
      return this.view();
    }
    try {
      store.setBillingMode("platform");
    } catch (err) {
      if (err instanceof ModelConfigError) throw new AiBillingError(err.code, 409, err.message);
      throw err;
    }
    return this.view();
  }

  /** 刷一次用量（缓存 60 s；`force` 跳过缓存）。没 key / 自有 key（relay 不认识它）/ relay 不在 ⇒ 不问，返回现状。 */
  async refreshUsage(force = false): Promise<AiBillingMeta> {
    const b = this.deps.modelConfig.billing();
    const relay = this.deps.relay;
    if (!b.hasKey || !b.keyId || b.kind === "own" || !relay?.gatewayAvailable) return this.view();
    const fresh = this.usage && this.usage.keyId === b.keyId && this.now() - this.usage.at < AI_BILLING_USAGE_CACHE_MS;
    if (fresh && !force) return this.view();
    if (!this.usageInflight) {
      const keyId = b.keyId;
      this.usageInflight = relay
        .gatewayUsageRequest()
        .then((r) => {
          if (r.ok && r.keyId === keyId) {
            this.usage = { keyId, spentUsd: r.spentUsd, at: this.now() };
            // 管理员加赠改了这把 key 的上限 ⇒ 账面跟着改（否则两端一直显示旧上限、还可能误报「用完」）
            this.deps.modelConfig.updatePlatformGrant(keyId, r.grantedUsd);
          } else if (!r.ok) log.info("platform usage request failed", { error: r.error });
        })
        .finally(() => (this.usageInflight = null));
    }
    await this.usageInflight;
    return this.view();
  }
}
