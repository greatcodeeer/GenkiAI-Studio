import type { AIProvider, ProviderHealth } from "./types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("failover");

const COOLDOWN_BASE_MS = 30_000;        // 30s initial cooldown
const COOLDOWN_MAX_MS = 5 * 60_000;     // 5min max cooldown
const FAILURE_THRESHOLD = 3;            // Mark unavailable after N consecutive fails

export class FailoverManager {
  private health = new Map<string, ProviderHealth>();
  private providers = new Map<string, AIProvider>();

  register(provider: AIProvider): void {
    this.providers.set(provider.name, provider);
    this.health.set(provider.name, {
      name: provider.name,
      available: true,
      consecutiveFailures: 0,
      cooldownUntil: 0,
    });
    log.info({ provider: provider.name }, "Provider registered");
  }

  /**
   * Get the first available provider from a priority-ordered list.
   * Skips providers that are in cooldown or marked unavailable.
   */
  resolve(chain: string[]): AIProvider | null {
    const now = Date.now();

    for (const name of chain) {
      const h = this.health.get(name);
      const p = this.providers.get(name);

      if (!p || !h) continue;

      // In cooldown — skip
      if (h.cooldownUntil > now) {
        log.debug({ provider: name, cooldownRemaining: h.cooldownUntil - now }, "Provider in cooldown");
        continue;
      }

      // Too many consecutive failures — skip but check if cooldown expired
      if (!h.available) {
        // Reset if cooldown passed
        if (h.cooldownUntil <= now) {
          h.available = true;
          h.consecutiveFailures = 0;
          log.info({ provider: name }, "Provider cooldown expired, re-enabling");
        } else {
          continue;
        }
      }

      return p;
    }

    // Last resort: return the first provider ignoring health
    const healthReport = [...this.health.values()].map((h) => ({
      name: h.name,
      failures: h.consecutiveFailures,
      cooldownUntil: h.cooldownUntil,
    }));
    log.warn(
      { degraded: "all_providers_cooldown", chain, healthReport },
      "DEGRADED: All AI providers in cooldown, force-using first provider in chain",
    );
    const fallback = chain[0];
    return fallback ? (this.providers.get(fallback) ?? null) : null;
  }

  /** Report a successful call */
  reportSuccess(providerName: string): void {
    const h = this.health.get(providerName);
    if (!h) return;

    h.available = true;
    h.consecutiveFailures = 0;
    h.lastError = undefined;
    h.lastErrorAt = undefined;
  }

  /** Report a failed call */
  reportFailure(providerName: string, error: string): void {
    const h = this.health.get(providerName);
    if (!h) return;

    h.consecutiveFailures++;
    h.lastError = error;
    h.lastErrorAt = Date.now();

    // Exponential backoff cooldown
    const cooldown = Math.min(
      COOLDOWN_BASE_MS * Math.pow(2, h.consecutiveFailures - 1),
      COOLDOWN_MAX_MS,
    );
    h.cooldownUntil = Date.now() + cooldown;

    if (h.consecutiveFailures >= FAILURE_THRESHOLD) {
      h.available = false;
      log.warn(
        { provider: providerName, failures: h.consecutiveFailures, cooldownMs: cooldown },
        "Provider marked unavailable",
      );
    } else {
      log.info(
        { provider: providerName, failures: h.consecutiveFailures, cooldownMs: cooldown },
        "Provider failure recorded",
      );
    }
  }

  /** Get health status for all providers */
  getHealthReport(): ProviderHealth[] {
    return [...this.health.values()];
  }

  getProvider(name: string): AIProvider | undefined {
    return this.providers.get(name);
  }
}
