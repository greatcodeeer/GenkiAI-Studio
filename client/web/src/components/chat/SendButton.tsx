/**
 * T145 · 输入框右侧那一位（发送 / 停止），从 `Composer` 里抽出来单独成文件。
 *
 * 分家的两条理由都实在：
 *  ① **口径只此一份**。形态由 shared 的 `composerSendState()` 给出，iOS 那颗调的是同一个函数 ——
 *     两端各写一份 `pending && ...` 就是下一个"改一处漏两处"。
 *  ② **可探针**。整个 `Composer` 顶上还 import 了 meeting-recorder / composer-draft（摸
 *     sessionStorage）等一串东西，probe 一 import 就得连它们一起拉起来；这颗键只依赖
 *     shared 的纯函数 + i18n，独立出来才跑得动两态渲染断言。
 *
 * 2026-08-27（用户点名，向 iOS 对齐）：回合在跑且手里没草稿时，这一位整个是「停止」——
 * Easy 模式没有顶部 Interrupt（整条 chat-head 都藏了），这里是急停的唯一落点。
 * 一打字（有草稿）就变回发送键，回车照样把下一条消息排进队列 —— 停止不挡追一句。
 *
 * **停止键那一支刻意不走 `composerSendState`**（与 iOS 同注释同理由）：它有自己的让位判据
 * `composerShowsStop`（connBusy / dataPending 都让位；2026-09-08 起加载态高于 busy——此前"加载态不许
 * 波及停止键"的口径被 Ethan 报的"切项目时 loading 被 busy 盖住"推翻）。
 */
import { composerHasDraft, composerSendState, composerShowsStop } from "@genkiai-studio/shared";
import { t } from "../../i18n.js";

const SEND_GLYPH = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
    <path d="M3 11.5 21 3l-8.5 18-2.4-7.1L3 11.5z" fill="currentColor" />
  </svg>
);

export function SendButton({
  text,
  attachmentCount,
  uploading,
  dataPending,
  connBusy,
  busy,
  memoryDegraded,
  dictating = false,
  onSend,
  onStop,
}: {
  text: string;
  attachmentCount: number;
  uploading: boolean;
  /** `useActiveProjectStore(projectDataPending)` 的值 —— 右侧面板此刻在不在等数据 */
  dataPending: boolean;
  /** `useOverlayState().connBusy` 的值 —— 连接层在忙（syncing/重连中，2026-08-28 起不再全屏盖） */
  connBusy: boolean;
  /** 回合在不在跑（`turn.activity !== "idle"`，与原顶部 Interrupt 同一判据） */
  busy: boolean;
  /** 2026-09-08 · 当前房是 Assistant 房且其 `runtime.memoryUnreachable` 为真 —— 发送键画橙色菊花、不禁用（口径在 shared `composerSendState`） */
  memoryDegraded: boolean;
  /** 2026-09-17（Ethan）· 口述进行中（录音 / 识别中 / 失败待决）：输入区此刻是频谱条，没有可发的草稿 ⇒ 这一位是**禁用的发送键**（不是停止键；停止 / 取消在频谱条里） */
  dictating?: boolean;
  onSend: () => void;
  onStop: () => void;
}) {
  if (dictating) {
    const lockedTitle = t("dictation.sendLocked");
    return (
      <button className="send primary" disabled title={lockedTitle} aria-label={lockedTitle} data-dictating="1">
        {SEND_GLYPH}
      </button>
    );
  }
  const hasDraft = composerHasDraft({ text, attachmentCount });
  // 七调（Meng 报重连窗口残留停止键）：停止键让位判据下沉 shared 单点（composerShowsStop）——
  // connBusy 时停止指令发不出去、turn 忙态还是断线前旧读数，改显示三柱先说"连接在路上"。
  // 2026-09-08（Ethan 报 bug）：加载态高于 busy——数据在路上时不画停止键，先画菊花（次序 conn > loading > 停止键，口径在 shared composerShowsStop；
  // dataPending 仍只喂 composerSendState 这一处，停止键吃的是它的 loading 输出）
  const state = composerSendState({ text, attachmentCount, uploading, dataPending, connBusy, memoryDegraded });
  if (composerShowsStop({ turnBusy: busy, hasDraft, connBusy, loading: state.loading })) {
    const stopTitle = t("composer.stop");
    return (
      <button className="send stop" onClick={onStop} title={stopTitle} aria-label={stopTitle}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
        </svg>
      </button>
    );
  }
  const title = state.conn ? t("composer.sendSyncing") : state.loading ? t("composer.sendLoading") : uploading ? t("composer.sendUploading") : state.degraded ? t("composer.sendMemoryDegraded") : t("composer.send");
  return (
    <button className={state.degraded ? "send primary memory-degraded" : "send primary"} onClick={onSend} disabled={state.disabled} title={title} aria-label={title} aria-busy={state.loading || state.conn}>
      {state.conn ? (
        /* 三柱同步动画（2026-08-28 Meng 给的 svg-spinners bars-fade 形）：SMIL 版靠 document
           级 id 串相位，多实例会互相勾 begin，故改 CSS 动画（.conn-bars，节奏 1:1 复刻）。 */
        <svg className="conn-bars" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
          <rect width="6" height="14" x="1" y="4" fill="currentColor" />
          <rect width="6" height="14" x="9" y="4" fill="currentColor" />
          <rect width="6" height="14" x="17" y="4" fill="currentColor" />
        </svg>
      ) : state.loading ? (
        <span className="spinner" />
      ) : state.degraded ? (
        /* 2026-09-08 Ethan：记忆不可达不往 chat 写字——同一只菊花换橙色（.memory-degraded 只改色），键照常可点 */
        <span className="spinner" data-memory-degraded="1" />
      ) : (
        SEND_GLYPH
      )}
    </button>
  );
}
