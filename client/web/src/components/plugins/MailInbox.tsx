/**
 * Mail 页的信件：铺满内容区的一块（`PluginPane`），左边列表、右边阅读区。
 * 列表（`api.mailMessages`，从新到旧，一页 `MAIL_PAGE_SIZE` 封）：打开就拉第一页；`plugins.mail.unread` 一变（新信到了、读过一封）再拉第一页、
 * 并进手里已经翻到的（`mailMergeFirst`），选中的那封不变。最后一封后面还有 ⇒ 列表末尾 Load more（`before` = 最后一封的 id）。
 * 回包按发出的先后认：后发的第一页回来以后，先发的不要；Load more 回来时尾巴已经换了也不要。
 * Load more 回 404 `no_message`（`before` 那封已经不在了，比如过了保留期被清掉）⇒ 手里翻到的都不要，重拉第一页换上去；
 * 选中的那封还在第一页里就留着选中，不在就回到没选。
 * 一行：发件人（寄出的信写 To: 收件人）、右边日期、主题、一行灰色摘要；未读加粗；选中的那行有底色。
 * 第一页还没到 ⇒ 转圈；第一页出错 ⇒ 一句话 + Retry；一封也没有 ⇒ No mail yet（整块居中）。翻页或重拉出错 ⇒ 列表末尾一行小字，列表照旧。
 * 阅读区（`MailReader`，换一封就换一份）：没选 ⇒ 一句 Select an email to read。
 * 窄屏（≤ 640px）只显示一栏（`data-view`）：没选是列表，点一封进阅读区，阅读区左上角 Back 回列表。
 * useState 顺序：page（null = 第一页还没到）/ listError / loadingMore / selected；之后是 MailReader 的 message / error。
 */
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, usePluginsStore, type MailMessageFull, type MailMessageMeta } from "@genkiai-studio/shared";
import { IcoAlertTriangle, IcoArrowLeft, IcoClip, IcoMail } from "../common/icons.js";
import { t, type I18nKey } from "../../i18n.js";
import { PluginPane, PluginState } from "./plugin-parts.js";
import { MAIL_FRAME_SANDBOX, MAIL_PAGE_SIZE, mailAppend, mailFrameDoc, mailFullDate, mailListDate, mailMergeFirst, mailParty, mailSafeHref, mailSender, mailSize, mailTextParts, type MailPage } from "./mail-model.js";

/** 读信的错误码 → 一句话；没登记的码写服务端原话。 */
const MAIL_READ_ERRORS: Record<string, I18nKey> = {
  mail_unavailable: "plugins.mail.err.unavailable",
  no_mailbox: "plugins.mail.err.noMailbox",
  no_message: "plugins.mail.err.noMessage",
  demo_refused: "plugins.mail.err.demo",
};
function readErrorText(err: unknown): string {
  const key = err instanceof ApiError ? MAIL_READ_ERRORS[err.code] : undefined;
  return key ? t(key) : err instanceof Error ? err.message : String(err);
}

export function MailInbox({ address }: { address: string }) {
  const unread = usePluginsStore((s) => s.plugins.mail?.unread ?? 0);
  const [page, setPage] = useState<MailPage | null>(null);
  const [listError, setListError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const mounted = useRef(true);
  /** 第一页请求的序号：只认最后发出的那一发。 */
  const gen = useRef(0);
  const moreBusy = useRef(false);

  /** 拉第一页：平时并进手里的（`mailMergeFirst`）；`fresh` ⇒ 整个换掉（翻页的游标已经失效），选中的那封不在了就不选。 */
  const refresh = useCallback(async (fresh = false) => {
    const mine = ++gen.current;
    try {
      const r = await api.mailMessages({ limit: MAIL_PAGE_SIZE });
      if (!mounted.current || mine !== gen.current) return;
      const first: MailPage = { items: r.items ?? [], more: !!r.more };
      setPage((cur) => (fresh ? first : mailMergeFirst(cur, first)));
      if (fresh) setSelected((cur) => (cur && first.items.some((m) => m.id === cur) ? cur : null));
      setListError("");
    } catch (cause) {
      if (mounted.current && mine === gen.current) setListError(readErrorText(cause));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // 打开时拉第一页；未读数一变（新信到了、读过一封）再拉
  useEffect(() => { void refresh(); }, [unread, refresh]);

  const loadMore = async () => {
    const before = page?.items.at(-1)?.id;
    if (!page?.more || !before || moreBusy.current) return;
    moreBusy.current = true;
    setLoadingMore(true);
    setListError("");
    try {
      const r = await api.mailMessages({ limit: MAIL_PAGE_SIZE, before });
      if (mounted.current) setPage((cur) => (cur && cur.items.at(-1)?.id === before ? mailAppend(cur, { items: r.items ?? [], more: !!r.more }) : cur));
    } catch (cause) {
      // 游标那封已经不在了：翻到的都作废，从第一页重来（这一下不算出错）
      if (mounted.current && cause instanceof ApiError && cause.code === "no_message") void refresh(true);
      else if (mounted.current) setListError(readErrorText(cause));
    } finally {
      moreBusy.current = false;
      if (mounted.current) setLoadingMore(false);
    }
  };

  /** 读过一封收到的信：列表里那一行先改成已读（服务端随后发的 plugins 帧会让列表重拉）。 */
  const markRead = useCallback((id: string) => {
    setPage((cur) => (cur ? { ...cur, items: cur.items.map((m) => (m.id === id && !m.read ? { ...m, read: true } : m)) } : cur));
  }, []);

  if (!page) {
    return (
      <PluginPane testId="plugin-mail-inbox" view="list">
        {listError
          ? <PluginState icon={<IcoAlertTriangle size={20} />} tone="danger" title={t("plugins.mail.listFailed")} text={listError} testId="plugin-mail-list-error"
              action={<button type="button" data-testid="plugin-mail-retry" onClick={() => void refresh()}>{t("plugins.retry")}</button>} />
          : <PluginState spin title={t("plugins.mail.loading")} testId="plugin-mail-list-loading" />}
      </PluginPane>
    );
  }
  if (page.items.length === 0) {
    return (
      <PluginPane testId="plugin-mail-inbox" view="list">
        <PluginState icon={<IcoMail size={22} />} title={t("plugins.mail.empty")} text={t("plugins.mail.emptyText", { address })} testId="plugin-mail-empty" />
      </PluginPane>
    );
  }
  const meta = selected ? page.items.find((m) => m.id === selected) ?? null : null;
  return (
    <PluginPane testId="plugin-mail-inbox" view={selected ? "reader" : "list"}>
      <div className="plugin-mail-list" data-testid="plugin-mail-list">
        <ul>
          {page.items.map((m) => (
            <li key={m.id}>
              <button type="button" className="plugin-mail-row" aria-current={m.id === selected ? "true" : undefined} data-unread={!m.read || undefined}
                data-testid={`plugin-mail-row-${m.id}`} onClick={() => setSelected(m.id)}>
                <span className="plugin-mail-row-top">
                  <span className="plugin-mail-row-from">{mailSender(m, t("plugins.mail.toLabel"))}</span>
                  <time className="plugin-mail-row-date" dateTime={new Date(m.date).toISOString()}>{mailListDate(m.date)}</time>
                </span>
                <span className="plugin-mail-row-subject">{m.subject || t("plugins.mail.noSubject")}</span>
                {m.snippet && <span className="plugin-mail-row-snippet">{m.snippet}</span>}
              </button>
            </li>
          ))}
        </ul>
        {page.more && (
          <button type="button" className="plugin-mail-more" disabled={loadingMore} aria-busy={loadingMore || undefined} data-testid="plugin-mail-more" onClick={() => void loadMore()}>
            {loadingMore ? t("plugins.mail.loadingMore") : t("plugins.mail.loadMore")}
          </button>
        )}
        {listError && <p className="plugin-hint danger plugin-mail-list-hint" role="alert" data-testid="plugin-mail-list-hint">{listError}</p>}
      </div>
      {selected
        ? <MailReader key={selected} id={selected} meta={meta} onRead={markRead} onBack={() => setSelected(null)} />
        : <div className="plugin-mail-reader" data-testid="plugin-mail-reader" data-state="none">
            <PluginState icon={<IcoMail size={22} />} title={t("plugins.mail.pick")} testId="plugin-mail-pick" />
          </div>}
    </PluginPane>
  );
}

/**
 * 阅读区：`api.mailMessage(id)` 拿整封（读一封收到的未读信，服务端就把它标成已读，随后的 plugins 帧带着新的未读数）。
 * 页头：主题（大字）、发件人（名字 + 邮箱）与完整日期、收件人；有附件 ⇒ 名字与大小（不能下载）；太长被截了 ⇒ 一句说明。
 * 正文：有 HTML ⇒ 沙箱 iframe（`mailFrameDoc`：不给脚本、不同源；链接开新页签；白纸底，铺满余下的高度、在里面滚）；
 * 没有 ⇒ 保留换行的纯文字，里面的 http(s) 链接可点（新页签，noopener noreferrer），服务端补列的链接（`links`，正文里没写出的）列在下面。
 * 还没到 ⇒ 转圈；出错 ⇒ 一句话 + Retry。
 * useState 顺序：message / error。
 */
function MailReader({ id, meta, onRead, onBack }: { id: string; meta: MailMessageMeta | null; onRead: (id: string) => void; onBack: () => void }) {
  const [message, setMessage] = useState<MailMessageFull | null>(null);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const unreadIn = !!meta && !meta.read && meta.dir === "in";

  const load = useCallback(async () => {
    setError("");
    try {
      const full = await api.mailMessage(id);
      if (!mounted.current) return;
      setMessage(full);
      if (unreadIn) onRead(id);
    } catch (cause) {
      if (mounted.current) setError(readErrorText(cause));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const back = (
    <button type="button" className="ghost plugin-mail-back" data-testid="plugin-mail-back" onClick={onBack}>
      <IcoArrowLeft size={16} />
      <span>{t("plugins.mail.back")}</span>
    </button>
  );
  if (!message) {
    return (
      <div className="plugin-mail-reader" data-testid="plugin-mail-reader" data-state={error ? "error" : "loading"}>
        {back}
        {error
          ? <PluginState icon={<IcoAlertTriangle size={20} />} tone="danger" title={t("plugins.mail.readFailed")} text={error} testId="plugin-mail-read-error"
              action={<button type="button" data-testid="plugin-mail-read-retry" onClick={() => void load()}>{t("plugins.retry")}</button>} />
          : <PluginState spin title={t("plugins.mail.opening")} testId="plugin-mail-read-loading" />}
      </div>
    );
  }
  return <MailMessageView message={message} back={back} />;
}

export function MailMessageView({ message, back, toLabel = t("plugins.mail.toLabel") }: {
  message: MailMessageFull;
  back?: ReactNode;
  toLabel?: string;
}) {
  const from = mailParty(message.from);
  const text = message.text ?? "";
  // 服务端已经去掉正文里写出过的链接；这里只放行 http(s) / mailto
  const links = (message.links ?? []).filter((l) => mailSafeHref(l.url));
  const files = message.attachments ?? [];
  return (
    <article className="plugin-mail-reader" data-testid="plugin-mail-reader" data-state="open">
      {back}
      <header className="plugin-mail-head">
        <h3 className="plugin-mail-subject" data-testid="plugin-mail-subject">{message.subject || t("plugins.mail.noSubject")}</h3>
        <div className="plugin-mail-meta">
          <span className="plugin-mail-from" data-testid="plugin-mail-from">
            {from.name ? <><strong>{from.name}</strong> <span className="plugin-mail-email">{from.email}</span></> : <strong>{from.email}</strong>}
          </span>
          <time className="plugin-mail-date" dateTime={new Date(message.date).toISOString()} data-testid="plugin-mail-date">{mailFullDate(message.date)}</time>
        </div>
        <p className="plugin-mail-to" data-testid="plugin-mail-to">{toLabel} {message.to}</p>
        {files.length > 0 && (
          <ul className="plugin-mail-files" aria-label={t("plugins.mail.attachments")} data-testid="plugin-mail-attachments">
            {files.map((f, i) => (
              <li key={`${f.name}-${i}`}>
                <IcoClip size={13} />
                <span className="plugin-mail-file-name">{f.name}</span>
                <span className="plugin-mail-file-size">{mailSize(f.size)}</span>
              </li>
            ))}
          </ul>
        )}
        {(message.truncated || message.htmlTruncated) && <p className="plugin-hint" data-testid="plugin-mail-truncated">{t("plugins.mail.truncated")}</p>}
      </header>
      {message.html
        ? <div className="plugin-mail-paper">
            <iframe className="plugin-mail-frame" title={message.subject || t("plugins.mail.noSubject")} sandbox={MAIL_FRAME_SANDBOX} referrerPolicy="no-referrer"
              srcDoc={mailFrameDoc(message.html)} data-testid="plugin-mail-frame" />
          </div>
        : <div className="plugin-mail-body">
            {text
              ? <div className="plugin-mail-text" data-testid="plugin-mail-text">
                  {mailTextParts(text).map((part, i) => (part.url
                    ? <a key={i} href={part.url} target="_blank" rel="noopener noreferrer">{part.text}</a>
                    : <Fragment key={i}>{part.text}</Fragment>))}
                </div>
              : <p className="plugin-hint" data-testid="plugin-mail-no-text">{t("plugins.mail.noText")}</p>}
            {links.length > 0 && (
              <section className="plugin-mail-links" data-testid="plugin-mail-links">
                <h4>{t("plugins.mail.links")}</h4>
                <ul>
                  {links.map((l, i) => (
                    <li key={`${l.url}-${i}`}><a href={mailSafeHref(l.url)!} target="_blank" rel="noopener noreferrer" title={l.url}>{l.label || l.url}</a></li>
                  ))}
                </ul>
              </section>
            )}
          </div>}
    </article>
  );
}
