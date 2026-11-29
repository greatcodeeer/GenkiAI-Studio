/**
 * Mail 插件页：成员给自己的邮箱起名、看收到和寄出的信。邮箱按成员存，值在 `plugins.mail`（`auth.ok` 与 `plugins` 帧给整份）。
 * 外框、页头、操作位、居中一栏、铺满的一块都是 `PluginDialog` / `plugin-parts` 那一套，和 iPhone 页同一个格局。
 * 地址设定以后不能改，这里也不能停用或取消（服务端对 DELETE 回 409 `mailbox_fixed`），所以页面只有两种样子：
 *  - none：居中一栏（`PluginSetup`）：标题、一句说明；名字输入框（框里右边带 `@域名`），边打边校验（`mailboxLocalProblem`），
 *    这个 Space 的邮件还没备好就写一句、不能启用；错误行；最后一句提示 You can't change the address after you set it.（也挂在输入框的读屏说明上）；
 *    主按钮 Enable；小字说明：谁能用这个邮箱、发信要批准。页头副题与操作位空着。
 *  - pending / active：页头副题是地址，操作位一颗 Copy address（复制成功字换成 Copied，常驻的活区域也报一声；剪贴板不让写就选中副题里的地址）；
 *    内容区是信件（`MailInbox`：左边列表、右边阅读区）。两态长得一样，差别只在页头瓦片的颜色。
 * 启用走 `api.mailboxActivate`，服务端随后发 `plugins` 帧。HTTP 回执先套到本页（`applied`），
 * 但只在 store 里的 `mail` 自请求发出起没换过时生效：帧一到（哪怕早于回执）就以帧为准，晚到的回执盖不回旧态。
 * useState 顺序：applied / draft / busy / error / copied；之后是 MailInbox 的（见那边）。
 */
import { useRef, useState } from "react";
import { api, ApiError, MAILBOX_NAME_RULE, mailboxLocalProblem, normalizeMailboxLocal, usePluginsStore, type MailboxInfo } from "@genkiai-studio/shared";
import { IcoCopy, IcoUploadDone } from "../common/icons.js";
import { t, type I18nKey } from "../../i18n.js";
import { MailInbox } from "./MailInbox.js";
import { PluginDialog } from "./PluginDialog.js";
import { mailAddress, mailLook } from "./plugin-model.js";
import { PluginAction, PluginSetup } from "./plugin-parts.js";

/** API 错误码 → 栏内一行说明；没登记的码（服务端以后新加的、网络错）写服务端原话（前面带一句 Couldn't update the mailbox）。 */
const MAILBOX_ERROR_KEYS: Record<string, I18nKey> = {
  mailbox_invalid_name: "plugins.mail.err.invalidName",
  mailbox_reserved: "plugins.mail.err.reserved",
  mailbox_taken: "plugins.mail.err.taken",
  mailbox_recently_released: "plugins.mail.err.recentlyReleased",
  mailbox_limit: "plugins.mail.err.limit",
  mailbox_exists: "plugins.mail.err.exists",
  space_mail_not_ready: "plugins.mail.err.notReady",
  mail_unavailable: "plugins.mail.err.unavailable",
  not_member: "plugins.mail.err.notMember",
};
function mailboxErrorText(err: unknown): string {
  const key = err instanceof ApiError ? MAILBOX_ERROR_KEYS[err.code] : undefined;
  if (key) return t(key, { rule: MAILBOX_NAME_RULE });
  return t("plugins.mail.failed", { reason: err instanceof Error ? err.message : String(err) });
}
const isMailboxInfo = (v: unknown): v is MailboxInfo =>
  !!v && typeof v === "object" && ["none", "pending", "active"].includes(String((v as MailboxInfo).status)) && typeof (v as MailboxInfo).domain === "string";
const storedNow = (): MailboxInfo | undefined => usePluginsStore.getState().plugins.mail;

export function MailPluginPage({ onClose }: { onClose: () => void }) {
  const stored = usePluginsStore((s) => s.plugins.mail);
  const [applied, setApplied] = useState<{ base: MailboxInfo | undefined; info: MailboxInfo } | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const addressRef = useRef<HTMLParagraphElement>(null);
  // Enter 与点击可能在 busy 渲染出来之前同一拍各到一次：只放第一下
  const inflight = useRef(false);
  const mailbox = applied && applied.base === stored ? applied.info : stored;
  if (!mailbox) return null;

  const local = normalizeMailboxLocal(draft);
  const problem = local ? mailboxLocalProblem(local) : null;
  const notReady = mailbox.ready === false;
  const canEnable = !!local && !problem && !notReady && !busy;
  const address = mailAddress(mailbox);

  const enable = async () => {
    if (!canEnable || inflight.current) return;
    inflight.current = true;
    const base = storedNow();
    setBusy(true);
    setError("");
    try {
      const info = await api.mailboxActivate(local);
      if (isMailboxInfo(info)) setApplied({ base, info });
      setDraft("");
    } catch (err) {
      setError(mailboxErrorText(err));
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Safari 没有手势 / 没有权限时剪贴板会拒：选中地址让人自己复制
      const el = addressRef.current;
      const sel = typeof window === "undefined" ? null : window.getSelection();
      if (el && sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  };

  if (mailbox.status !== "none") {
    const copyAction = (
      <>
        <PluginAction icon={copied ? <IcoUploadDone size={15} strokeWidth={2.25} /> : <IcoCopy size={15} />} label={copied ? t("plugins.mail.copied") : t("plugins.mail.copy")}
          onClick={() => void copy()} testId="plugin-mail-copy" />
        {/* 活区域常驻（先空着挂上、再填字）：读屏器只播报已经挂着的活区域里的变化 */}
        <span className="plugin-sr" role="status">{copied ? t("plugins.mail.copied") : ""}</span>
      </>
    );
    return (
      <PluginDialog id="mail" look={mailLook(mailbox)} title={t("plugins.mail")} secondary={address} secondaryRef={addressRef} actions={copyAction} onClose={onClose}>
        <div className="plugin-mail" data-testid="plugin-mail" data-state={mailbox.status}>
          <MailInbox address={address} />
        </div>
      </PluginDialog>
    );
  }

  return (
    <PluginDialog id="mail" look={mailLook(mailbox)} title={t("plugins.mail")} onClose={onClose}>
      <PluginSetup title={t("plugins.mail.setupTitle")} lead={t("plugins.mail.subtitle")} notes={[t("plugins.mail.note")]} testId="plugin-mail" state="none"
        primary={
          <button type="button" className="primary" disabled={!canEnable} aria-busy={busy} onClick={() => void enable()} data-testid="plugin-mail-enable">
            {busy ? t("plugins.mail.enabling") : t("plugins.mail.enable")}
          </button>
        }>
        <div className="plugin-field-group">
          <label className="plugin-mail-field" data-invalid={problem ? "true" : undefined}>
            <input
              value={draft}
              onChange={(e) => { setDraft(e.target.value); setError(""); }}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void enable(); } }}
              placeholder={t("plugins.mail.namePh")}
              aria-label={t("plugins.mail.nameLabel")}
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? "plugin-mail-problem plugin-mail-fixed" : "plugin-mail-fixed"}
              maxLength={64}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              data-testid="plugin-mail-input"
            />
            <span className="plugin-mail-suffix" data-testid="plugin-mail-suffix">@{mailbox.domain}</span>
          </label>
          {problem && <p id="plugin-mail-problem" className="plugin-hint danger" data-testid="plugin-mail-problem">{problem}</p>}
          {notReady && <p className="plugin-hint" data-testid="plugin-mail-not-ready">{t("plugins.mail.notReady")}</p>}
          {error && <p className="plugin-hint danger" role="alert" data-testid="plugin-mail-error">{error}</p>}
          <p id="plugin-mail-fixed" className="plugin-hint" data-testid="plugin-mail-fixed">{t("plugins.mail.fixed")}</p>
        </div>
      </PluginSetup>
    </PluginDialog>
  );
}
