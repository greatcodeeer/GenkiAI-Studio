/**
 * Teams 参会这一场用的火山 key 从哪来（T351 方案 A，Ethan 2026-11-16）。
 *
 * 两个来源，先平台后本机：
 *   - **平台**：平台给这一场建一把专用的 key（根仓 `src/service/meetbot-keys.ts`），会议结束收回。Studio 只在内存里拿着它，
 *     不落盘、不进日志、不进席位的环境变量。会议中每个心跳报一次已送去识别的音频秒数，平台记到这个人本周的会议分钟
 *     （与会议转写同一格）。额度用完 ⇒ 心跳回 `exceeded`，总调度让机器人离会。租户 Space 只有这一条路。
 *   - **本机**：这台 Studio 自己有火山 key（母舰的 `config.json`，或 env `STUDIO_VOLC_KEY`）。平台不提供这一面时才用它
 *     （老平台、平台没配火山账号密钥、此刻问不到平台）。这条路不记用量。
 *
 * 平台可用时母舰也走平台：两边同一条路，记账同一个口径。
 */
import { createLogger } from "../log.js";

const log = createLogger("meetbot-keys");

/** 取不到 key。`message` 直接给操作者看。`gone` = 平台已经收回了这一把（这一场该结束）。 */
export class MeetBotKeyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly gone = false,
  ) {
    super(message);
    this.name = "MeetBotKeyError";
  }
}

export interface MeetBotKeyLease {
  apiKey: string;
  /** 多久报一次用量。0 = 不用报（本机的 key）。 */
  beatMs: number;
  /** 报已送去识别的音频秒数（累计值）。`exceeded` ⇒ 本周的会议分钟用完了。失败抛 `MeetBotKeyError`。 */
  beat(audioSec: number): Promise<{ exceeded: boolean }>;
  /** 这一场结束：报最后的数，交回 key。失败抛（平台的租约到期后自己收回）。 */
  release(audioSec: number): Promise<void>;
}

export interface MeetBotKeys {
  /** 这台 Studio 此刻能不能发起参会。项目列表里的 `meetbot` 一格。 */
  available(): boolean;
  /** 给这一场取 key。失败抛 `MeetBotKeyError`。 */
  acquire(operator: { id: string }, sessionId: string): Promise<MeetBotKeyLease>;
}

/** 平台那一面（`VoicePlatformClient` 的三个方法；冒烟里换成假的）。 */
export interface MeetBotKeyPlatform {
  meetbotGrant(user: { id: string; email?: string | null }): Promise<{ grantId: string; apiKey: string; beatSec: number }>;
  meetbotBeat(user: { id: string; email?: string | null }, grantId: string, seconds: number): Promise<{ exceeded: boolean }>;
  meetbotRelease(user: { id: string; email?: string | null }, grantId: string, seconds: number): Promise<void>;
}

export interface MeetBotKeysDeps {
  /** 本机的火山 key（没有 ⇒ null）。 */
  localKey(): string | null;
  /** 平台通道（这台 Studio 没有 ⇒ null）。 */
  platform: MeetBotKeyPlatform | null;
  /** 平台此刻说这一面可用（探针的结论）。 */
  platformReady(): boolean;
  /** 操作者的邮箱（平台按邮箱分桶记账：同一个人在母舰和任意 Space 共用同一份额度）。 */
  emailOf(userId: string): string | null;
}

/** 平台回的失败（`VoicePlatformError`：`status` / `code` / `message`）翻成给操作者看的话。 */
function keyErrorOf(err: unknown, doing: "grant" | "beat" | "release"): MeetBotKeyError {
  const e = err as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof e?.status === "number" ? e.status : 0;
  const code = typeof e?.code === "string" ? e.code : "voice_platform";
  if (status === 402 || code === "voice_budget") return new MeetBotKeyError("meetbot_quota", "This week's meeting minutes are used up.");
  if (code === "meetbot_grant_gone") return new MeetBotKeyError(code, "The speech service key for this meeting was withdrawn.", true);
  if (code === "meetbot_capacity") return new MeetBotKeyError(code, "This Space already runs the maximum number of meeting bots. Try again when one of them has left.");
  if (code === "meetbot_rate_limit" || status === 429) return new MeetBotKeyError("meetbot_rate_limit", "Too many meeting bots were started in the last hour. Try again later.");
  if (code === "meetbot_unsupported" || code === "meetbot_unconfigured") return new MeetBotKeyError("meetbot_unavailable", "Teams join is not available on this Studio.");
  if (doing === "grant") return new MeetBotKeyError("meetbot_platform", "The platform could not issue a speech service key. Try again in a moment.");
  return new MeetBotKeyError("meetbot_platform", "The platform could not be reached.");
}

export function createMeetBotKeys(deps: MeetBotKeysDeps): MeetBotKeys {
  const viaPlatform = (): boolean => !!deps.platform && deps.platformReady();
  return {
    available: () => viaPlatform() || !!deps.localKey(),
    async acquire(operator, sessionId) {
      const platform = deps.platform;
      if (platform && viaPlatform()) {
        const email = deps.emailOf(operator.id);
        const user = { id: operator.id, ...(email ? { email } : {}) };
        let grant: { grantId: string; apiKey: string; beatSec: number };
        try {
          grant = await platform.meetbotGrant(user);
        } catch (err) {
          const mapped = keyErrorOf(err, "grant");
          log.warn("meetbot key was not issued", { sessionId, by: operator.id, code: mapped.code, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
          throw mapped;
        }
        log.info("meetbot key issued by the platform", { sessionId, by: operator.id, grantId: grant.grantId });
        return {
          apiKey: grant.apiKey,
          beatMs: Math.round(grant.beatSec * 1000),
          async beat(audioSec) {
            try {
              return await platform.meetbotBeat(user, grant.grantId, audioSec);
            } catch (err) {
              throw keyErrorOf(err, "beat");
            }
          },
          async release(audioSec) {
            try {
              await platform.meetbotRelease(user, grant.grantId, audioSec);
            } catch (err) {
              throw keyErrorOf(err, "release");
            }
          },
        };
      }
      const local = deps.localKey();
      if (!local) throw new MeetBotKeyError("meetbot_unavailable", "Teams join is not available on this Studio.");
      return { apiKey: local, beatMs: 0, beat: async () => ({ exceeded: false }), release: async () => undefined };
    },
  };
}
