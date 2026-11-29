/**
 * iPhone 插件页：成员把一台插着 iPhone 的 Mac / Linux 机器连进来，备好手机，连上以后这一页就是手机画面。
 * 连接属于成员本人，房间 id 是 `plugins.iphone.room`（`iphone:<userId>`）：接口就是项目的 remote-assist 那一套，项目 id = 这个房间；至多一台。
 * 外框、页头、操作位、居中一栏、铺满的一块都是 `PluginDialog` / `plugin-parts` 那一套，和 Mail 页同一个格局。
 *
 * 此刻是哪一种（判据 `iphoneView`）：
 *  - 连上了（主机在线且已批准、手机检查说就绪）⇒ 内容区只有手机画面（`PhoneViewCard`，连的是插件房间），页头副题是手机名与 iOS 版本，
 *    操作位只有 Delete；没有主机的字、步骤和说明。PhoneViewCard 不给关闭回调：弹窗的 × 关。连上之前先关掉聊天区开着的那份画面（`closePhoneView`），
 *    同一个人不同时开两个观看端。
 *  - 打开时主机在线、第一次检查还没回来（或主机表还没到、`plugins` 帧说在线）⇒ 深底上转圈「正在连接你的 iPhone」。
 *  - 其余 ⇒ 设置流程（`PluginSetup` 居中一栏，两步卡片）；Set up / Check again 之后手机就绪 ⇒ 自己换成手机画面。
 *  - 正在删除 ⇒ 转圈（画面先卸掉）。转圈、出错、没有远程协助都和 Mail 页一样放在铺满的那一块里。
 *  - 主机表第一次没拉到 ⇒ 一句话 + Try again（`failed`，盖过帧里「主机在线」的转圈）。之后哪一次拉表失败 ⇒ 原话写在步骤里或画面上方，下一次拉到就收掉。
 *
 * Delete（页头操作位；有主机行才有，连上和设置时都在）：记下按下那一刻页面上那台主机的 id → 先确认 → 卸掉画面 → `api.iphoneDelete(hostId)`
 * （服务端核对还是那一台；结束画面、主机在线且已批准就让机器放开手机，然后撤掉主机，机器删掉自己的配对；一分钟以内回）→ 重拉主机表 ⇒ 回到「没有主机」。
 * `released: "failed"` ⇒ 设置一栏顶上一句不挡路的说明（带服务端原话，主机照样删了）。
 * 没删成（409 `host_changed`：确认期间连接换了；409 `phone_busy`：手机正在检查或准备，什么都没删；400 `bad_host`）⇒ 写服务端原话、留在本页、重拉主机表；
 * 还连着就重新挂上画面，原话写在画面上方。
 *
 * 第 1 步 Host（标题右边写状态，判据 `hostStepMark`）：
 *  - 没有主机：一句引导 + 选系统与架构；主按钮 Get install command。
 *  - 等待连接：手里有码 ⇒ 安装命令（Copy / New code / 有效期 / 等接入）；没码（重开这一页）⇒ 一句说明，主按钮 Get install command。
 *  - 等批准重新接入：写服务端给的那句话（`approval.text`：谁、主机名、系统账号、机器密钥变没变）和四个决定
 *    Allow / Trust this machine / Deny / Permanently deny（最后一个先确认）。作答带上那次请求的 `approval.key`；
 *    请求已经换了或已经没有（409 `approval_changed`）⇒ 重读主机表：还在等决定就显示新的请求并写一句，已经在别处答过就什么都不写。
 *  - 在线：主机名，旁边一颗急停（还在跑的任务一键停）。离线：主机名 +「怎么再启动」。
 * 第 2 步 Phone：主机在线而且已批准才开，否则整张变淡、只写 Connect a machine first。开着时写检查结果（手机名、缺的那几样、操作失败的话）；
 * 主按钮那一行：Set up（只有它能修的时候，`phoneCanSetUp`）与 Check again。最后三句小字说明。
 *
 * 主机表：打开时拉一次，开着的时候每 3 秒再拉，每个动作之后也拉；`plugins` 帧说主机状态变了也拉一次（轮询本身就够用，这只是更快）。
 * 回包按发出顺序认：比已经落地的那一发旧的不要；动作进行中不发轮询，动作开始前发出的回包也不要。
 * 手机检查（`POST /remote-assist/phone {hostId, op}`）：主机变成在线（或换了一台）就检查一次；换主机或离线就把上一份结果丢掉，旧主机的回包也不要。
 * 安装命令、急停、「怎么再启动」用 Remote Instance 面板的同一套组件。
 *
 * useState 顺序：reply（回包，null = 还没到）/ held / os / arch / busy / error / note；之后 useNow 一个；再是手机检查的 result / phoneBusy / phoneError；
 * 再往下是子组件（RemotePairCommand：copied / sum；RemoteEstop：stopping；连上时 PhoneViewCard：model / retryTick / hasFrame / typing / img / box）。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { api, ApiError, confirmDialog, remoteHostTitle, usePluginsStore, type RemoteApprovalDecision, type RemoteHostInfo, type RemotePairIssue, type RemotePhoneCheck } from "@genkiai-studio/shared";
import { OsArchPicker, RemoteEstop, RemotePairCommand, RemoteStartAgain, remoteDefaultArch, useNow, type RemoteArch, type RemoteOs } from "../preview/RemoteAssistDialog.js";
import { closePhoneView, phoneCanSetUp } from "../liveview/phone-view-model.js";
import { PhoneViewCard } from "../liveview/PhoneViewCard.js";
import { IcoAlertTriangle, IcoTrash } from "../common/icons.js";
import { t, type I18nKey } from "../../i18n.js";
import { PluginDialog } from "./PluginDialog.js";
import { hostStepMark, iphoneLook, iphoneSecondary, iphoneView, phoneLine, phoneStepMark, phoneStepUnlocked, type HostStepState } from "./plugin-model.js";
import { PluginAction, PluginPane, PluginSetup, PluginState, PluginStep } from "./plugin-parts.js";

/** iPhone 连接只给这两个系统（macOS 在前、是缺省）。 */
const SYSTEMS: readonly RemoteOs[] = ["darwin", "linux"];
/** 手里的配对码 + 签码时的系统与架构。 */
type HeldCode = RemotePairIssue & { asked: { os: RemoteOs; arch: RemoteArch } };
/** 轮询间隔。 */
export const IPHONE_POLL_MS = 3000;
/** 这一页会发的手机操作（放开手机并进了 Delete，由服务端做）。 */
type PhoneOp = "check" | "setup";
const PHONE_BUSY: Record<PhoneOp, I18nKey> = { check: "plugins.iphone.phoneChecking", setup: "plugins.iphone.phoneSettingUp" };

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
const isSystem = (os: string): os is RemoteOs => os === "darwin" || os === "linux";
const isArch = (arch: string): arch is RemoteArch => arch === "arm64" || arch === "amd64";

/** 一台主机该按哪个系统 / 架构给命令：服务端记下的为准，没记下就用签码时选的。 */
function systemOf(host: Pick<RemoteHostInfo, "os" | "arch"> | null, held: HeldCode | null): { os: RemoteOs; arch: RemoteArch } {
  const os: RemoteOs = host && isSystem(host.os) ? host.os : held?.asked.os ?? "darwin";
  const arch: RemoteArch = host && isSystem(host.os) && isArch(host.arch) ? host.arch : held?.asked.arch ?? remoteDefaultArch(os);
  return { os, arch };
}

/** 重新接入的四个决定，按页面上的次序：名字、一句说明、样子。 */
const DECISIONS: ReadonlyArray<{ decision: RemoteApprovalDecision; label: I18nKey; hint: I18nKey; kind: "primary" | "plain" | "danger" }> = [
  { decision: "allow", label: "plugins.iphone.allow", hint: "plugins.iphone.allowHint", kind: "primary" },
  { decision: "trust", label: "plugins.iphone.trust", hint: "plugins.iphone.trustHint", kind: "plain" },
  { decision: "deny", label: "plugins.iphone.deny", hint: "plugins.iphone.denyHint", kind: "plain" },
  { decision: "block", label: "plugins.iphone.block", hint: "plugins.iphone.blockHint", kind: "danger" },
];

/**
 * 手机检查：`hostId` 换了（主机变成在线、换了一台、离线 ⇒ null）就把上一份结果丢掉，有主机就马上检查一次。
 * 一次只做一个操作；旧主机那一发的回包不要。检查说就绪 ⇒ 先关掉聊天区开着的画面，再落结果（插件页随即挂上自己的画面）。
 * useState 顺序：result / phoneBusy / phoneError。
 */
function usePhoneCheck(room: string, hostId: string | null) {
  const [result, setResult] = useState<RemotePhoneCheck | null>(null);
  const [busy, setBusy] = useState<PhoneOp | "">("");
  const [error, setError] = useState("");
  const mounted = useRef(true);
  /** 换一次主机加一；回包只认同一代的。 */
  const gen = useRef(0);
  const running = useRef(false);

  const run = useCallback(async (op: PhoneOp) => {
    if (!hostId || running.current) return;
    const mine = gen.current;
    running.current = true;
    setBusy(op);
    setError("");
    try {
      const r = await api.remotePhoneOp(room, { hostId, op });
      if (!mounted.current || mine !== gen.current) return;
      if (r.result.ready) closePhoneView();
      setResult(r.result);
    } catch (cause) {
      if (mounted.current && mine === gen.current) setError(messageOf(cause));
    } finally {
      if (mine === gen.current) {
        running.current = false;
        if (mounted.current) setBusy("");
      }
    }
  }, [room, hostId]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    gen.current += 1;
    running.current = false;
    setResult(null);
    setBusy("");
    setError("");
    if (hostId) void run("check");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId]);

  return { result, busy, error, run };
}

export function IphonePluginPage({ onClose }: { onClose: () => void }) {
  const iphone = usePluginsStore((s) => s.plugins.iphone);
  const roomId = iphone?.room ?? "";
  const [reply, setReply] = useState<{ hosts: RemoteHostInfo[]; enabled: boolean } | null>(null);
  const [held, setHeldState] = useState<HeldCode | null>(null);
  const [os, setOs] = useState<RemoteOs>("darwin");
  const [arch, setArch] = useState<RemoteArch>("arm64");
  /** 正在做的动作：create / code / delete / 四个决定之一；空串 = 没有。 */
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  /** 删除时机器没能放开手机：一句不挡路的说明（主机照样删了）。 */
  const [note, setNote] = useState("");
  const now = useNow(15_000, !!held);
  const mounted = useRef(true);
  /** 主机表请求的序号：issued = 最近发出的，applied = 最近落地的（或被动作作废到的）。 */
  const issued = useRef(0);
  const applied = useRef(0);
  /** 有动作在进行：不发轮询、不认轮询回包。 */
  const acting = useRef(false);
  /** 拉主机表失败时写下的那句话：下一次拉到时，错误行还是它就收掉（动作的错误不动）。 */
  const loadError = useRef("");
  /** 手里的码（与 held 同步写，主机表回包到时按它判还算不算数）。 */
  const heldRef = useRef<HeldCode | null>(held);
  const setHeld = useCallback((next: HeldCode | null) => {
    heldRef.current = next;
    setHeldState(next);
  }, []);
  /** 一份主机表落地：码只在它那台还在表里、还在等待连接时算数，否则丢掉，界面只按主机表画。 */
  const land = useCallback((hosts: RemoteHostInfo[], enabled: boolean) => {
    setReply({ hosts, enabled });
    const code = heldRef.current;
    if (code && !hosts.some((h) => h.id === code.hostId && h.pending)) setHeld(null);
  }, [setHeld]);
  /** `plugins` 帧里这台主机的状态：一变就重拉主机表。 */
  const pushed = iphone?.host;

  /** 动作的回包直接落地：比它早发出的主机表回包都作废。 */
  const apply = useCallback((hosts: RemoteHostInfo[], enabled = true) => {
    applied.current = ++issued.current;
    land(hosts, enabled);
  }, [land]);
  /** 拉一次主机表；这一发落地了就回它拉到的主机表，没落地（有动作在进行、被更新的一发盖过、失败、页面已关）回 null。 */
  const load = useCallback(async (): Promise<RemoteHostInfo[] | null> => {
    if (acting.current || !roomId) return null;
    const mine = ++issued.current;
    const fresh = () => mounted.current && !acting.current && mine > applied.current;
    try {
      const r = await api.getRemoteHosts(roomId);
      if (!fresh()) return null;
      applied.current = mine;
      const hosts = r.hosts ?? [];
      land(hosts, r.enabled !== false);
      if (loadError.current) {
        const stale = loadError.current;
        loadError.current = "";
        setError((cur) => (cur === stale ? "" : cur));
      }
      return hosts;
    } catch (cause) {
      if (fresh()) {
        loadError.current = messageOf(cause);
        setError(loadError.current);
      }
      return null;
    }
  }, [roomId, land]);
  /** 动作开始：在途的主机表回包作废，动作期间不发轮询。 */
  const begin = useCallback(() => {
    acting.current = true;
    applied.current = ++issued.current;
  }, []);
  /** 动作结束：放开轮询并马上重拉。 */
  const end = useCallback(() => {
    acting.current = false;
    void load();
  }, [load]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // 打开时拉一次；`plugins` 帧里主机状态一变再拉
  useEffect(() => { void load(); }, [load, pushed]);

  const host = reply?.hosts[0] ?? null;
  const poll = reply?.enabled !== false;
  useEffect(() => {
    if (!poll) return;
    const timer = window.setInterval(() => void load(), IPHONE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [poll, load]);

  // 表里还没有那台、但刚签到码（建好之后、下一次拉表之前）⇒ 按等待连接显示
  const pendingHeld = !host && held?.hostId ? held : null;
  const state: HostStepState = !reply ? "loading" : !reply.enabled ? "unavailable" : host ? (host.pending ? "pending" : host.awaiting ? "awaiting" : host.online ? "online" : "offline") : pendingHeld ? "pending" : "none";
  const unlocked = phoneStepUnlocked(state) && !!host;
  const phone = usePhoneCheck(roomId, unlocked ? host!.id : null);

  const create = async () => {
    if (busy) return;
    begin();
    setBusy("create");
    setError("");
    setNote("");
    try {
      const issue = await api.issueRemotePairCode(roomId, { os, arch });
      if (!mounted.current) return;
      setHeld({ ...issue, asked: { os, arch } });
    } catch (cause) {
      // 409 remote_room_limit / remote_room_conflict 等：服务端原话，随后重拉
      if (mounted.current) setError(messageOf(cause));
    } finally {
      if (mounted.current) setBusy("");
      end();
    }
  };

  const newCode = async (target: RemoteHostInfo | null) => {
    const hostId = target?.id ?? held?.hostId;
    if (busy || !hostId) return;
    const asked = systemOf(target, held);
    begin();
    setBusy("code");
    setError("");
    try {
      const issue = await api.issueRemotePairCode(roomId, { hostId });
      if (mounted.current) setHeld({ ...issue, asked });
    } catch (cause) {
      if (mounted.current) setError(messageOf(cause));
    } finally {
      if (mounted.current) setBusy("");
      end();
    }
  };

  /**
   * Delete：带上按下那一刻页面上那台主机的 id；先确认；画面先卸掉（同步重渲）再请求；之后重拉主机表。机器没能放开手机 ⇒ 写一句（主机照样删了）。
   * 没删成（host_changed / phone_busy / bad_host）⇒ 服务端原话进错误行，留在本页；手机还就绪就重新挂上画面。
   */
  const remove = async () => {
    const hostId = host?.id ?? held?.hostId;
    if (busy || !hostId) return;
    const ok = await confirmDialog({ title: t("plugins.iphone.deleteTitle"), body: t("plugins.iphone.deleteBody"), confirmLabel: t("plugins.iphone.delete"), danger: true });
    if (!ok || !mounted.current) return;
    begin();
    flushSync(() => {
      setBusy("delete");
      setError("");
      setNote("");
    });
    try {
      const r = await api.iphoneDelete(hostId);
      if (!mounted.current) return;
      setHeld(null);
      if (r.released === "failed") setNote(r.message ? t("plugins.iphone.releaseFailed", { reason: r.message }) : t("plugins.iphone.releaseFailedPlain"));
    } catch (cause) {
      if (mounted.current) setError(messageOf(cause));
    } finally {
      if (mounted.current) setBusy("");
      end();
    }
  };

  /**
   * 对重新接入的请求作答。带的是按下那一刻那次请求的 key：请求已经换了或已经没有 ⇒ 服务端回 409 `approval_changed`，这里重读主机表。
   * 重读之后那台还在等决定（换了一次新的请求）⇒ 显示新的请求、写一句「请求变了，再看一遍」；
   * 已经不在等了（在别的设备上答过、连接被删）⇒ 页面按读到的画，不写那一句：没有什么要人再答的。
   */
  const decide = async (target: RemoteHostInfo, decision: RemoteApprovalDecision) => {
    const key = target.approval?.key;
    if (busy || !key) return;
    if (decision === "block") {
      const ok = await confirmDialog({ title: t("plugins.iphone.blockConfirm"), confirmLabel: t("plugins.iphone.block"), danger: true });
      if (!ok || !mounted.current) return;
    }
    begin();
    setBusy(decision);
    setError("");
    let changed = false;
    try {
      const r = await api.remoteApproval(roomId, { hostId: target.id, key, decision });
      if (mounted.current) apply(r.hosts ?? [], r.enabled !== false);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "approval_changed") changed = true;
      else if (mounted.current) setError(messageOf(cause));
    } finally {
      if (mounted.current) setBusy("");
      // 动作结束：放开轮询并马上重拉（与 end() 同），这里要等它的结果
      acting.current = false;
      const hosts = await load();
      if (changed && mounted.current && hosts?.some((h) => h.id === target.id && !!h.awaiting)) setError(t("plugins.iphone.approvalChanged"));
    }
  };

  const pick = (next: RemoteOs) => {
    if (next !== os) setArch(remoteDefaultArch(next));
    setOs(next);
  };

  if (!iphone) return null;

  const view = iphoneView({ state, pushed, loadFailed: !reply && !!error, result: phone.result, phoneError: phone.error, deleting: busy === "delete" });
  const hasHost = !!host || !!pendingHeld;
  const deleteAction = hasHost && view !== "loading" && view !== "failed" && view !== "unavailable"
    ? <PluginAction icon={<IcoTrash size={15} />} label={t("plugins.iphone.delete")} danger disabled={!!busy} busy={busy === "delete"} onClick={() => void remove()} testId="plugin-iphone-delete" />
    : undefined;
  const look = iphoneLook({ host: state === "loading" || state === "unavailable" ? iphone.host : state });
  const frame = (body: ReactNode) => (
    <PluginDialog id="iphone" look={look} title={t("plugins.iphone")} secondary={iphoneSecondary(view, phone.result)} actions={deleteAction} onClose={onClose}>
      {body}
    </PluginDialog>
  );

  if (view === "live") {
    return frame(<>
      {/* 没删成、拉表失败：原话写在画面上方，画面照常 */}
      {error && <p className="plugin-notice danger" role="alert" data-testid="plugin-iphone-error">{error}</p>}
      <PluginPane dark testId="plugin-iphone-live">
        <PhoneViewCard room={roomId} />
      </PluginPane>
    </>);
  }
  if (view === "connecting") {
    return frame(
      <PluginPane dark testId="plugin-iphone-connecting">
        <PluginState spin title={t("plugins.iphone.connecting")} />
      </PluginPane>,
    );
  }
  // 转圈 / 出错 / 没有远程协助：和 Mail 页一样放在铺满的那一块里
  if (view === "deleting") return frame(<PluginPane><PluginState spin title={t("plugins.iphone.deleting")} text={t("plugins.iphone.deletingText")} testId="plugin-iphone-deleting" /></PluginPane>);
  if (view === "loading") return frame(<PluginPane><PluginState spin title={t("common.loading")} testId="plugin-iphone-loading" /></PluginPane>);
  if (view === "failed") {
    return frame(
      <PluginPane>
        <PluginState icon={<IcoAlertTriangle size={20} />} tone="danger" title={t("plugins.iphone.loadFailed")} text={error} testId="plugin-iphone-error"
          action={<button type="button" data-testid="plugin-iphone-retry" onClick={() => { setError(""); void load(); }}>{t("plugins.retry")}</button>} />
      </PluginPane>,
    );
  }
  if (view === "unavailable") return frame(<PluginPane><PluginState icon={<IcoAlertTriangle size={20} />} title={t("plugins.iphone.unavailable")} testId="plugin-iphone-unavailable" /></PluginPane>);

  // ── 设置流程 ──
  let hostBody: ReactNode;
  let primary: ReactNode = null;
  if (state === "none") {
    hostBody = <>
      <p className="plugin-text" data-testid="plugin-iphone-lead">{t("plugins.iphone.lead")}</p>
      <OsArchPicker os={os} arch={arch} onOs={pick} onArch={setArch} systems={SYSTEMS} />
    </>;
    primary = (
      <button type="button" className="primary" disabled={!!busy} aria-busy={busy === "create"} data-testid="plugin-iphone-create" onClick={() => void create()}>
        {busy === "create" ? t("remote.create.busy") : t("remote.pending.getCode")}
      </button>
    );
  } else if (state === "pending") {
    const code = held && (pendingHeld || held.hostId === host?.id) ? held : null;
    const sys = systemOf(host, held);
    if (code) {
      hostBody = <RemotePairCommand issue={code} os={sys.os} arch={sys.arch} issuing={busy === "code"} onNewCode={() => void newCode(host)} now={now} />;
    } else {
      hostBody = <p className="plugin-hint" data-testid="plugin-iphone-nocode">{t("plugins.iphone.noCode")}</p>;
      primary = (
        <button type="button" className="primary" disabled={!!busy} aria-busy={busy === "code"} data-testid="plugin-iphone-get-code" onClick={() => void newCode(host)}>
          {busy === "code" ? t("remote.create.busy") : t("remote.pending.getCode")}
        </button>
      );
    }
  } else if (state === "awaiting") {
    // 机器开着、在等主人决定 ⇒ 不给「怎么再启动」；急停只看在线：批准过的那条连接可能还连着、还在跑任务，主人的急停不能拿走
    const live = host!;
    const request = live.approval;
    hostBody = <>
      <p className="plugin-text plugin-request" role="status" data-testid="plugin-iphone-approval">{request?.text ?? t("plugins.iphone.approvalFallback")}</p>
      <div className="plugin-choices" role="group" aria-label={t("plugins.iphone.mark.awaiting")}>
        {DECISIONS.map(({ decision, label, hint, kind }) => (
          <button key={decision} type="button" className={kind === "primary" ? "plugin-choice primary" : kind === "danger" ? "plugin-choice danger" : "plugin-choice"} disabled={!!busy || !request}
            aria-busy={busy === decision} data-testid={`plugin-iphone-${decision}`} onClick={() => void decide(live, decision)}>
            <span className="plugin-choice-label">{t(label)}</span>
            <span className="plugin-choice-hint">{t(hint)}</span>
          </button>
        ))}
      </div>
      {live.online && <div className="plugin-host-line"><span className="plugin-spacer" /><RemoteEstop projectId={roomId} host={live} onStart={begin} onDone={end} /></div>}
    </>;
  } else {
    const live = host!;
    hostBody = <>
      <div className="plugin-host-line">
        <p className="plugin-host" data-testid="plugin-iphone-host">{remoteHostTitle(live)}</p>
        {live.online && <RemoteEstop projectId={roomId} host={live} onStart={begin} onDone={end} />}
      </div>
      {!live.online && <RemoteStartAgain host={live} />}
    </>;
  }

  // 第 2 步：主机在线时写检查结果，主按钮那一行换成 Set up / Check again
  let phoneStep: ReactNode;
  if (unlocked) {
    const result = phone.result;
    const canSetUp = phoneCanSetUp(result);
    phoneStep = (
      <PluginStep n={2} title={t("plugins.iphone.phone")} mark={phoneStepMark({ result, busy: phone.busy, error: phone.error })} done={!!result?.ready} testId="plugin-iphone-phone"
        state={result ? (result.ready ? "ready" : "not-ready") : "checking"}>
        {result?.phone && <p className="plugin-host" data-testid="plugin-iphone-phone-name">{phoneLine(result.phone)}</p>}
        {result && result.missing.length > 0 && (
          <ul className="plugin-missing" data-testid="plugin-iphone-phone-missing">
            {result.missing.map((m, i) => <li key={`${m.code}-${i}`} data-code={m.code}>{m.text}</li>)}
          </ul>
        )}
        {result?.message && <p className="plugin-hint danger" data-testid="plugin-iphone-phone-message">{result.message}</p>}
        {phone.busy && <p className="plugin-hint" role="status" data-testid="plugin-iphone-phone-busy">{t(PHONE_BUSY[phone.busy])}</p>}
        {phone.error && <p className="plugin-hint danger" role="alert" data-testid="plugin-iphone-phone-error">{phone.error}</p>}
      </PluginStep>
    );
    primary = <>
      <button type="button" disabled={!!phone.busy || !!busy} aria-busy={phone.busy === "check"} data-testid="plugin-iphone-phone-check" onClick={() => void phone.run("check")}>
        {t("plugins.iphone.phoneCheck")}
      </button>
      {canSetUp && (
        <button type="button" className="primary" disabled={!!phone.busy || !!busy} aria-busy={phone.busy === "setup"} data-testid="plugin-iphone-phone-setup" onClick={() => void phone.run("setup")}>
          {t("plugins.iphone.phoneSetup")}
        </button>
      )}
    </>;
  } else {
    phoneStep = (
      <PluginStep n={2} title={t("plugins.iphone.phone")} locked testId="plugin-iphone-phone">
        <p className="plugin-hint" data-testid="plugin-iphone-phone-locked">{t("plugins.iphone.phoneLocked")}</p>
      </PluginStep>
    );
  }

  return frame(
    <PluginSetup title={t("plugins.iphone.setupTitle")} lead={t("plugins.iphone.subtitle")} primary={primary} testId="plugin-iphone-setup" state={state}
      notes={[t("plugins.iphone.notePhone"), t("plugins.iphone.noteTrust"), t("plugins.iphone.noteAssistants")]}>
      {note && <p className="plugin-notice" role="status" data-testid="plugin-iphone-note">{note}</p>}
      <div className="plugin-steps">
        <PluginStep n={1} title={t("plugins.iphone.host")} mark={hostStepMark(state)} done={state === "online"} testId="plugin-iphone" state={state}>
          {hostBody}
          {error && <p className="plugin-hint danger" role="alert" data-testid="plugin-iphone-error">{error}</p>}
        </PluginStep>
        {phoneStep}
      </div>
    </PluginSetup>,
  );
}
