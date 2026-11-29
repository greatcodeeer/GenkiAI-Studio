/**
 * 成员行上的声纹控件 —— **一个成员一条**，就挂在邮箱后面。
 *
 * ## 它为什么长这样
 * Ethan 2026-07-31 五次拍板，一路收敛到这里：
 *  ① "声纹应该在管理员的部分中设置而不是会议的时候" → 从会议流程搬走；
 *  ② "声纹库的逻辑和识别要分开" → 识别改成转写之后的后置匹配；
 *  ③ "按 team 中的人去匹配" → 作用域从项目改成 team；
 *  ④ 团队管理页里独立的一节；
 *  ⑤ **"挪进成员列表每行的邮箱后面……只有 team 成员就可以"** → 声纹成为**成员属性**。
 *
 * 于是**昵称输入框整个消失**了：显示名就是成员名（服务端自己查），没有"填个名字"这一步，
 * 也没有"选哪个成员"这一步 —— 你点的就是那一行。录完直接上传，中间不再有草稿态。
 *
 * "谁能改"仍然是**结构性**的：写操作都在服务端同一道 `requireOwner` 闸门后面，
 * 这里只是不给非 owner 渲染入口（不然人录完 6 秒才吃一个 403，那段录音白录）。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, confirmDeleteVoicePrint, confirmDialog } from "@genkiai-studio/shared";
import type { VoicePrint } from "@genkiai-studio/shared";
import { t } from "../../i18n.js";
import { IcoAlertTriangle, IcoMic, IcoSpinner, IcoStop, IcoX } from "../common/icons.js";
import { cancelVoiceSample, recordVoiceSample, stopVoiceSample, subscribeVoiceSample, voiceSampleSnapshot } from "../../lib/voiceprint-recorder.js";

export function MemberVoicePrint({
  teamId,
  userId,
  memberName,
  print,
  canEdit,
  onChanged,
}: {
  teamId: string;
  userId: string;
  /** 只用于删除确认的文案（"删掉谁的声纹"）—— 显示名仍由服务端解析，这里不作数 */
  memberName: string;
  print: VoicePrint | undefined;
  canEdit: boolean;
  onChanged: () => Promise<void> | void;
}) {
  const sample = useSyncExternalStore(subscribeVoiceSample, voiceSampleSnapshot);
  // **谁在录**：录音器是模块级单例（一次只能录一段），它自己不知道是哪一行按的。
  // 这一位就是那个答案 —— 本行显示计时器，其余行的按钮置灰。
  const [mine, setMine] = useState(false);
  // **卸载时要能判断"正在录的是不是我这一行"** —— 清理函数里读不到 state 的最新值，
  // 只能靠 ref。面板一关所有行一起卸载，只有真在录的那一行该去放弃。
  const mineRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // `sample.starting` 一并算进来：**启动窗口里 `recording` 还是 false**，不算它的话
  // 其余行在权限框弹着的那几秒看起来还是可点的（点了也只会被录音器的认领挡掉）。
  const otherRecording = (sample.starting || sample.recording || sample.finishing) && !mine;

  const record = async (): Promise<void> => {
    // **`mineRef` 必须进守卫，而且必须是 ref 不是 state**（review #9 major）：
    // 同一行在启动窗口里连点两次时，`sample.*` 全是 false、`setMine` 又还没生效 ⇒
    // 第二次进得来，把 `mineRef` 置 true 再在 `finally` 里置 false，
    // **第一次那个真正在录的会话就此失去 owner 标记** —— 卸载时不再取消，
    // 于是"关掉面板还是会静默入库"那条又活了。ref 是同步的，挡得住同一 tick 的连点。
    if (busy || mineRef.current || sample.starting || sample.recording || sample.finishing) return;
    setError(null);
    setMine(true);
    mineRef.current = true;
    try {
      const got = await recordVoiceSample();
      if (!got) return;
      setBusy(true);
      // **录完直接交**：没有昵称要填，也没有成员要选 —— 那两步随第五次拍板一起没了。
      // `teamId`/`userId` 是渲染这一行时就钉死的，中间没有可以切走的窗口。
      await api.enrollVoicePrint(teamId, userId, got.blob, got.mime);
      await onChanged();
    } catch (err) {
      // 就地显示而不是 toast：错的多半是"样本太短"，人要看着这句话决定重录
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMine(false);
      mineRef.current = false;
      setBusy(false);
    }
  };

  // **关掉面板 = 放弃这次录制**。不接这一条的后果不是"少一个停止按钮"：录音器是模块级单例，
  // 面板一关按钮就没了、它却还在跑，到点自停之后那次 enroll 照常发出去 ——
  // **在人已经关掉面板之后，静默往库里写进一条他的录音**。
  // （已经在上传的那次不撤：录音是他按下去、也录完了的，把它半路扔掉才是意外。）
  useEffect(
    () => () => {
      if (mineRef.current) cancelVoiceSample();
    },
    [],
  );

  const remove = async (): Promise<void> => {
    if (!print || busy) return;
    // **先过二次确认**（bugfind #1 @ `3034a276`）。T41 那轮 Ethan 在卡上没选这一处，
    // bugfind #1 的卡上他改了主意（"四处全补"）—— PLAN 的 T41 块已就地标注被取代。
    // 文案取 shared 那份唯一事实源，与 iOS 同一句。
    if (!(await confirmDialog(confirmDeleteVoicePrint(memberName)))) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteVoicePrint(teamId, print.id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // 非 owner：有声纹就只显示时长，没有就什么都不显示（服务端也拦，这里只是别给死入口）。
  // **当前这条到不了** —— Teams 的入口在两端都被 owner 闸门挡着（`AccountHud` / iOS `SpaceActions`）。
  // 留着是跟 `TeamsModal` 自己的既有约定（"普通成员打开时只读展示自己所属的组"）走；
  // 那道入口闸门与这条约定的不一致是 Teams 本来就有的，不在 T40 的范围里。
  // **控件整体只用图标**（Ethan 2026-07-31：「整体简洁些，用图标就好不用显示声纹秒数」）：
  // 成员行本来就挤着头像/名字/邮箱/owner 标签/移除按钮，再塞两串英文按钮文字 + 一个秒数，
  // 一行就散了。**样本时长不再露出**（它对 owner 不构成任何决策 —— 要么录过要么没录过，
  // 有没有由麦克风图标的亮/暗表达）；文字全部退到 `title`/`aria-label` 里。
  if (!canEdit) {
    // 非 owner：录没录过仍要看得见，但这里没有可点的东西 —— 一个点亮的麦克风就够了。
    return print ? (
      <span className="mv-wrap" title={t("voice.enrolled")} aria-label={t("voice.enrolled")}>
        <IcoMic className="ico mv-on" />
      </span>
    ) : null;
  }

  if (mine && (sample.recording || sample.finishing)) {
    // 录音中这个秒数是**倒计时性质的反馈**（说够 2 秒了没有），与"声纹时长"不是一回事，留着。
    return (
      <span className="mv-rec">
        <span className="voice-dot" />
        <span className="mv-elapsed">{(sample.elapsedMs / 1000).toFixed(1)}s</span>
        <button className="ghost mv-btn" onClick={stopVoiceSample} disabled={sample.finishing} title={t("voice.stop")} aria-label={t("voice.stop")}>
          <IcoStop size={11} />
        </button>
      </span>
    );
  }

  const recordLabel = busy ? t("voice.saving") : print ? t("voice.reRecord") : t("voice.record");
  return (
    <span className="mv-wrap">
      {error && (
        <span className="mv-err" title={error} aria-label={error}>
          <IcoAlertTriangle size={12} />
        </span>
      )}
      <button className="ghost mv-btn" onClick={() => void record()} disabled={busy || otherRecording} title={recordLabel} aria-label={recordLabel}>
        {busy ? <IcoSpinner size={12} /> : <IcoMic className={print ? "ico mv-on" : "ico"} />}
      </button>
      {print && (
        <button className="ghost mv-btn" onClick={() => void remove()} disabled={busy} title={t("voice.remove")} aria-label={t("voice.remove")}>
          <IcoX size={11} />
        </button>
      )}
    </span>
  );
}
