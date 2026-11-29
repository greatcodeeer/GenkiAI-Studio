/**
 * 插件（Mail / iPhone）在界面上的判据。纯函数，不碰 DOM；`plugins` 探针逐条核对。iOS 的同名规则是同一张表。
 *  - 列哪几个（`availablePlugins`）：服务端给了哪一格就列哪个，Mail 在前；演示账号一个也不列。
 *  - 三种样子（`mailLook` / `iphoneLook`）：lit（在用）/ attention（要等或要人决定）/ idle（没设置或主机离线）。只给页头的瓦片着色；列表里瓦片一律中性，没有状态点。
 *  - 状态句（`mailStatus` / `iphoneStatus`）：列表里不画，只进那一行的读屏名「名字, 状态句」；iPhone 设置两步标题右边的状态另算（见下）。
 *  - Plugins 键上的提醒点（`pluginsNeedAttention`）：iPhone 的主机在等主人批准重新接入。
 *  - iPhone 页此刻是哪一种（`iphoneView`）：转圈、连上了（直接是手机画面）、设置流程、删除中；页头副题（`iphoneSecondary`）。
 *  - iPhone 设置两步标题右边的状态（`hostStepMark` / `phoneStepMark`）与两步的完成 / 锁定。
 *  - Assistant 设置里可见范围下面那一句（`sharingHistoryNote`）。
 */
import type { IphonePluginHost, IphonePluginInfo, MailboxInfo, PluginsInfo, RemotePhoneCheck } from "@genkiai-studio/shared";
import { t, type I18nKey } from "../../i18n.js";

export type PluginId = "mail" | "iphone";
export type PluginLook = "lit" | "attention" | "idle";
/** 状态前面的点：accent / warn / muted（灰）；null = 不画点。 */
export type PluginTone = "accent" | "warn" | "muted" | null;
/** 一句状态。整句 = `text + tail`（`pluginStatusLine`）；`tail` 是句尾那一段（未读数、主机的在线 / 离线）。 */
export interface PluginStatus {
  text: string;
  tail?: string;
  tone: PluginTone;
}
/** 整句状态（读屏、探针用）。 */
export const pluginStatusLine = (status: PluginStatus): string => status.text + (status.tail ?? "");

/** 这个人能用的插件，按列表的次序（Mail 在前）。演示账号没有；服务端没给的那一格不列。 */
export function availablePlugins(plugins: PluginsInfo | null | undefined, demo: boolean): PluginId[] {
  if (demo || !plugins) return [];
  return [...(plugins.mail ? (["mail"] as const) : []), ...(plugins.iphone ? (["iphone"] as const) : [])];
}

/** Plugins 键上的提醒点：iPhone 的主机在等主人决定让不让它重新接入。 */
export function pluginsNeedAttention(plugins: PluginsInfo | null | undefined): boolean {
  return plugins?.iphone?.host === "awaiting";
}

/** 邮箱地址：服务端给了整条就用它，否则名字 + 域名；还没有名字 ⇒ 空串。 */
export function mailAddress(mail: Pick<MailboxInfo, "address" | "local" | "domain">): string {
  return mail.address ?? (mail.local ? `${mail.local}@${mail.domain}` : "");
}

export function mailLook(mail: Pick<MailboxInfo, "status">): PluginLook {
  return mail.status === "active" ? "lit" : mail.status === "pending" ? "attention" : "idle";
}

export function mailStatus(mail: MailboxInfo): PluginStatus {
  if (mail.status === "pending") return { text: t("plugins.mail.activating"), tone: "warn" };
  if (mail.status !== "active") return { text: t("plugins.mail.notSetUp"), tone: null };
  const unread = mail.unread ?? 0;
  const address = mailAddress(mail);
  return { text: address, ...(unread > 0 ? { tail: ` · ${t("plugins.mail.unread", { n: unread })}` } : {}), tone: "accent" };
}

export function iphoneLook(iphone: Pick<IphonePluginInfo, "host">): PluginLook {
  return iphone.host === "online" ? "lit" : iphone.host === "pending" || iphone.host === "awaiting" ? "attention" : "idle";
}

export function iphoneStatus(iphone: Pick<IphonePluginInfo, "host" | "hostLabel">): PluginStatus {
  // 在线 / 离线的主机行总带名字；没带（老数据）就只写状态
  const named = (state: string, tone: PluginTone): PluginStatus => (iphone.hostLabel ? { text: iphone.hostLabel, tail: ` · ${state}`, tone } : { text: state, tone });
  switch (iphone.host) {
    case "pending":
      return { text: t("plugins.iphone.waitingMachine"), tone: "warn" };
    case "awaiting":
      return { text: t("plugins.iphone.needsApproval"), tone: "warn" };
    case "online":
      return named(t("plugins.iphone.mark.online"), "accent");
    case "offline":
      return named(t("plugins.iphone.mark.offline"), "muted");
    default:
      return { text: t("plugins.iphone.notConnected"), tone: null };
  }
}

/** iPhone 页里那台主机的状态：主机表还没到 / 这台 Studio 没有远程协助，加上插件的五种。 */
export type HostStepState = "loading" | "unavailable" | IphonePluginHost;

const HOST_MARK: Record<IphonePluginHost, { key: I18nKey; tone: PluginTone }> = {
  none: { key: "plugins.iphone.mark.none", tone: null },
  pending: { key: "plugins.iphone.mark.pending", tone: "warn" },
  awaiting: { key: "plugins.iphone.mark.awaiting", tone: "warn" },
  online: { key: "plugins.iphone.mark.online", tone: "accent" },
  offline: { key: "plugins.iphone.mark.offline", tone: "muted" },
};

/** 第 1 步标题右边的状态；主机表还没到、或这台 Studio 没有远程协助 ⇒ 不写。 */
export function hostStepMark(state: HostStepState): PluginStatus | null {
  if (state === "loading" || state === "unavailable") return null;
  const mark = HOST_MARK[state];
  return { text: t(mark.key), tone: mark.tone };
}

/** 第 2 步（Phone）开不开：主机连着、而且已经批准（不在等决定）。 */
export function phoneStepUnlocked(state: HostStepState): boolean {
  return state === "online";
}

/**
 * 第 2 步标题右边的状态（锁着的时候不写，由调用方管）：正在检查（含打开后第一次检查还没回来）⇒ Checking…，不带点；
 * 手机就绪 ⇒ Ready + 薄荷点；其余（没就绪、检查没成）⇒ Not ready + 琥珀点。
 */
export function phoneStepMark(o: { result: Pick<RemotePhoneCheck, "ready"> | null | undefined; busy: string; error: string }): PluginStatus {
  if (o.busy === "check" || (!o.result && !o.busy && !o.error)) return { text: t("plugins.iphone.phoneCheckingMark"), tone: null };
  return o.result?.ready ? { text: t("plugins.iphone.phoneReady"), tone: "accent" } : { text: t("plugins.iphone.phoneNotReady"), tone: "warn" };
}

/** iPhone 页此刻是哪一种：loading / connecting（转圈）、failed（主机表第一次没拉到）、live（连上了：只有手机画面）、setup（两步设置）、
 *  unavailable（没有远程协助）、deleting（删除中）。 */
export type IphoneView = "loading" | "connecting" | "failed" | "live" | "setup" | "unavailable" | "deleting";

/**
 * 连上了 = 主机在线而且已批准（不在等接入、不在等决定），手机检查也说就绪 ⇒ 直接是手机画面。
 * 主机表还没到时 `plugins` 帧说主机在线 ⇒ 先写「正在连接你的 iPhone」，省得转两种圈；主机在线、第一次检查还没回来 ⇒ 同样写这一句。
 * 主机表第一次就没拉到（`loadFailed`）⇒ failed（错误与 Try again），盖过帧里的「在线」。
 * 检查回来没就绪、检查失败、没有主机、等接入、等批准、离线 ⇒ 设置流程。正在删除 ⇒ deleting（画面先卸掉）。
 */
export function iphoneView(o: { state: HostStepState; pushed: IphonePluginHost | undefined; loadFailed?: boolean; result: Pick<RemotePhoneCheck, "ready"> | null | undefined; phoneError: string; deleting: boolean }): IphoneView {
  if (o.deleting) return "deleting";
  if (o.state === "loading") return o.loadFailed ? "failed" : o.pushed === "online" ? "connecting" : "loading";
  if (o.state === "unavailable") return "unavailable";
  if (o.state !== "online") return "setup";
  if (o.result?.ready) return "live";
  return !o.result && !o.phoneError ? "connecting" : "setup";
}

/** 页头副题：连上了 ⇒「手机名 · iOS 版本」（检查结果里的手机，不是主机名）；别的时候空着。 */
export function iphoneSecondary(view: IphoneView, result: Pick<RemotePhoneCheck, "phone"> | null | undefined): string {
  return view === "live" && result?.phone ? phoneLine(result.phone) : "";
}

/** 手机那一行：名字（没有就写 iPhone）· iOS 版本（有才写）。页头副题与设置第 2 步共用。 */
export function phoneLine(phone: { name?: string | null; ios?: string | null }): string {
  return [phone.name || t("plugins.iphone.phoneUnknown"), ...(phone.ios ? [t("plugins.iphone.phoneIos", { v: phone.ios })] : [])].join(" · ");
}

/**
 * Assistant 设置里可见范围下面那一句（主人能共享的地方总在）：共享之后队友看得到这只 Assistant 之前的消息；
 * 服务端给了哪几格插件就接上从哪里读到的东西（这一格在就算，`mail: {status: "none"}` 也算；与此刻有没有邮箱、主机无关）；
 * 有 iPhone 这一格时再接一句「共享过就不能用 iPhone，改回私人也一样」。
 */
export function sharingHistoryNote(plugins: PluginsInfo | null | undefined): string {
  const mail = !!plugins?.mail;
  const iphone = !!plugins?.iphone;
  const lead = t(mail && iphone ? "staff.visibilityHistoryBoth" : mail ? "staff.visibilityHistoryMail" : iphone ? "staff.visibilityHistoryIphone" : "staff.visibilityHistory");
  return iphone ? `${lead} ${t("staff.visibilityIphoneRule")}` : lead;
}
