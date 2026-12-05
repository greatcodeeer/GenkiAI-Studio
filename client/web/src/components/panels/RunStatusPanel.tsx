import { useEffect, useRef, useState } from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { AI_GATEWAY_PRICING_URL, aiBillingTopUpUrl, aiBillingCreditsLabel, api, beginCliAccountAdd, beginCliAccountSignin, chooseAiBilling, CLI_ACCOUNT_PROVIDERS, cliAccountDisplayName, cliAccountGroup, cliAccountRows, cliProviderLabel, cliAccountRowName, cliAccountSignedIn, confirmDialog, formatClaudeEffortLabel, issueTargetProjectId, refreshAiBillingUsage, refreshMeta, runCliAccountAction, statusDataPending, switchClaudeAccount, useActiveProjectStore, useAiBillingStore, useAuthStore, useCliLoginFlowStore, useConnectionStore, useProjectsStore } from "@genkiai-studio/shared";
import type { AiBillingMeta, AiBillingMode, BgTask, ClaudeAccountsMeta, ClaudeAccountView, CliAccountProvider, CliAccountQuota, CliAccountsMeta, CliAccountView, CliUsageProjectRow, SeatRootGrantView, SeatRootOverview } from "@genkiai-studio/shared";
import { elapsedLabel } from "../common/ui.js";
import { IcoActivity, IcoRefreshCw, IcoSettingsCog } from "../common/icons.js";
import { formatAccountQuota, QuotaToolRow } from "./QuotaRow.js";
import { useIsDemo } from "../common/DemoBand.js";
import { Loading } from "../common/loading.js";
import { cliAccountPlatformsFor } from "../../lib/account-platforms.js";
import { cliProviderIconUrl } from "./cliProviderIcons.js";
import { StatusCard } from "./StatusCard.js";
import { t } from "../../i18n.js";

export function RunStatusPanel() {
  const bgTasks = useActiveProjectStore((s) => s.bgTasks);
  const session = useActiveProjectStore((s) => s.session);
  const projectId = useActiveProjectStore((s) => s.projectId);
  // ROOT APPROVALS 读的项目：项目房 = 本房；席位房 = 跟随的项目（没有 ⇒ 不出这张卡）。席位房的房间 id 不是项目 id，拿它去读服务端回 404
  const rootProjectId = useActiveProjectStore(issueTargetProjectId);
  const serviceRestart = useActiveProjectStore((s) => s.serviceRestart);
  const projectLoading = useActiveProjectStore((s) => s.loading);
  // B25 · snapshot 未落地时整个面板体走加载指示（panel-head 的连接态照常显示）——
  // 否则冷启动/弱网窗口里 idle 活动行、"No background tasks"、0/0/0 计数全是把默认值当事实。
  // 2026-08-31：席位房间显示的是保留切片（八调八批）——就绪判据换 statusDataPending，
  // 席位快照的等待窗口不再把现成内容盖成菊花。
  const dataPending = useActiveProjectStore(statusDataPending);
  // 八调八批：项目档案按 statusProjectId 查——席位房间里它保留着上一个项目（项目房间恒等于 projectId）
  const statusProjectId = useActiveProjectStore((s) => s.statusProjectId);
  const project = useProjectsStore((s) => s.projects.find((p) => p.id === statusProjectId));
  const meta = useAuthStore((s) => s.meta);
  const user = useAuthStore((s) => s.user);
  const ready = useConnectionStore((s) => s.ready);
  // 零项目/未选项目不是「加载中」：auth.ok 对账已完成（ready 与项目列表同一帧落地）且没有
  // 活跃房间时，永远不会再有快照来解除 pending —— B25 的闸只针对「选了项目、快照在路上」。
  // 此时放行面板体：项目级分区各按空态渲染（活动行走 panel.noProject），
  // QUOTA / CLI ACCOUNTS 等全局卡照常 —— 账号引导恰恰把还没建项目的新用户指到这里，
  // steps/queue/cron 三个 tab 对同一状态早就走 panel.noProject 空态而不是菊花。
  const noProject = ready && projectId === null;
  const pending = dataPending && !noProject;
  const [now, setNow] = useState(Date.now());

  // 只显示活跃任务（2026-07-19 T2）：服务端已终态即删，这里再滤一道防旧服务端残留
  const liveBg = liveBgTasks(bgTasks);
  // 秒表只为活的 bg 任务走（活动行 2026-09-20 撤掉后，turn 的 elapsed 不再有人画）
  const hasLiveBg = liveBg.length > 0;
  useEffect(() => {
    if (!hasLiveBg) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [hasLiveBg]);
  useEffect(() => {
    // 2026-07-28 Status 独立成 tab 后本面板按需挂载：定时器只在停留期间跑，切走即停。
    // 不在挂载时补一刷的话，切回来会先看到一份最长 60s+ 的陈旧额度（此前面板常驻，没这个缝）。
    void refreshMeta();
    const timer = setInterval(() => {
      setNow(Date.now());
      void refreshMeta();
    }, 60_000);
    return () => clearInterval(timer);
  }, []);

  // Dev / Plan are project-scoped. During refresh, meta can arrive before the
  // project snapshot; do not show global defaults as if they were this project.
  const sessionReady = !projectLoading && !!session.model;
  const devModel = sessionReady ? (session.model ?? "—") : "—";
  const devEffort = sessionReady ? formatClaudeEffortLabel(session.effort) : "—";
  // Design 行（2026-09-11 Ethan：MODEL 卡要有一行 Design，放 Dev 之上）：DESIGN 阶段（bug 根因 / rubric）跑的模型
  // = 服务端已解析的 `session.planModel`（项目覆写 ?? 全局默认）；规划轮失败不换模型，这一行永远是设置里选的那个。
  // **不做阶段高亮**——2026-09-04 退掉的 Plan 行正是因为亮起的槽让人误读成
  // 「另一个可配置的模型」；这一行只回答"DESIGN 用哪个模型"。iOS RunStatusBar 同款。
  const designModel = !sessionReady ? "—" : (session.planModel ?? meta?.planModel ?? "—");
  const designEffort = !sessionReady ? "—" : formatClaudeEffortLabel(session.planEffort ?? meta?.planEffort);

  return (
    <section className="panel status-panel">
      {/* 2026-09-20（Ethan）：原 Status 拆成两个分区 —— 上半「Project」= 专属当前项目的状态（后台任务 / 模型槽；会话上下文行 2026-09-28 起搬进项目设置弹窗），
          标题右侧挂项目名；下半「Status」= 整个 Studio 的全局状态（额度 / CLI 账号）。两者不再混在一个标题下。
          主项目独有的 SERVICES 卡 2026-10-05（Ethan）撤出 Status，10-06 起服务控制整个搬出 Studio（独立控制页 ops.rsi.am，`client/ops/`），Status 对所有项目同形。
          活动行（Idle / Working… 那条）同批撤掉：正在跑什么从对话里就看得出，而它只反映 chat 这一席、Auto-Run 根本不进这一行。
          项目名按 statusProjectId 取（席位房间里保留的是上一个项目，与下面这些分区显示的数据同一个主语）。 */}
      {/* 同日二调（Ethan）：标题写「⚙ Current」——齿轮与 Setting tab 同一枚。
          三调（Ethan）：撤掉「▸ 项目名」那一串；标题与下面 Status 标题逐项同形（同图标尺寸 / 同字 / 同间距，写法一模一样），
          项目名挪到右端，借 Status 行「Live」的那套样式（.status-connection：同字号 / 字重 / 主绿 / 靠右），超长省略。无项目时右端留空。 */}
      <div className="panel-head status-project-head">
        <span className="t"><IcoSettingsCog size={12} /> {t("run.current")}</span>
        <span className="spacer" />
        {project && (
          <span className="status-connection status-project-name" style={{ color: "var(--accent)" }} title={project.name}>
            {project.name}
          </span>
        )}
      </div>

      {/* B25：快照未落地时项目分区走加载指示；下面 Status 分区的标题（连接态）照常显示、全局卡等快照落地再画（与拆分前同一条闸） */}
      {pending ? <Loading className="pad" /> : noProject ? (
        <div className="status-noproject">{t("panel.noProject")}</div>
      ) : <>
      {/* 会话上下文 + Compact / New Chat 这一行 2026-09-28（Ethan）搬进项目设置弹窗（模型表上方）——Current 从 MODEL 开始，更简洁。 */}
      <div className="status-card-grid">
        {/* 同日二调（Ethan）：MODEL 排在 BACKGROUND TASKS 之上；后台任务全部展开、不再内滚（内滚会抢整页的上下滑动，任务本来也不多） */}
        <StatusCard title={t("run.modelGroup")}>
          <ModelRow label={t("run.design")} model={designModel} effort={designEffort} title={t("run.designTitle")} />
          {/* 2026-10-13 Ethan · Chat 模型并入 Dev：Dev 行即对话 / 定时任务席用的模型，不再单列 Chat。 */}
          <ModelRow label={t("run.dev")} model={devModel} effort={devEffort} />
          <ModelRow label={t("run.review")} model={session.reviewModel ?? meta?.reviewModel ?? "—"} effort={rawEffort(session.reviewEffort ?? meta?.reviewEffort)} />
          {/* T53 的 Claude CLI 版本行 2026-08-14 由 Ethan 裁定退场：MODEL 卡只回答"哪个槽用哪个
              模型"。版本与地板判定仍照常由服务端体检并端出（`/api/meta` 的 cliVersion + 日志），
              **数据还在，这里不再消费它** —— cli-version-ui-check 已翻成反向守卫看着这件事。 */}
        </StatusCard>
        <StatusCard title={t("run.bgGroup")}>
          {liveBg.length === 0 ? (
            <div className="bg-empty">{t("run.bgNone")}</div>
          ) : (
            <div className="bg-list">
              {liveBg.map((task) => (
                <BgTaskRow key={task.id} task={task} now={now} />
              ))}
            </div>
          )}
        </StatusCard>
      </div>
      </>}

      <div className="panel-head status-section-head">
        <span className="t"><IcoActivity size={12} /> {t("run.status")}</span>
        <span className="spacer" />
        <span className="status-connection" style={{ color: ready ? "var(--accent)" : "var(--danger)" }}>
          {ready ? t("run.live") : t("run.reconnecting")}
        </span>
      </div>

      {!pending && <>
      <div className="status-card-grid">
        <StatusCard title={t("run.quotaGroup")}>
          {/* 2026-10-26 · Ethan：切到 API KEY 之后不再画订阅账号的 5h / 7d 窗与重置时间，顶上只有一行已花金额；Subscription（含还没选、老服务端没有 aiBilling）照旧三行窗口 */}
          {meta?.aiBilling?.mode === "platform" ? (
            <ApiKeyUsageRow billing={meta.aiBilling} disabled={!ready} />
          ) : (
          <>
          <QuotaToolRow
            tool="Claude"
            fiveHour={meta?.cliUsage?.claudeCli.fiveHour}
            sevenDay={meta?.cliUsage?.claudeCli.sevenDay}
            available={meta?.cliUsage?.claudeCli.available === true}
            now={now}
            weeklyOnly={meta?.cliUsage?.claudeCli.weeklyOnly === true}
          />
          {/* T86 · Fable 额度是 QUOTA 区自己的一行，**不依赖 Plan 槽当前用不用 fable 模型**。
              以前它只在上面 planUsage 那个条件里露脸，于是 Plan 槽一换模型就整个看不见了。
              2026-08-14 Ethan 裁定：Fable **只有 7d 窗**（上游 oauth/usage 就没有 fable 的
              5h scoped 条目——B40 的 A0 格逐字如此），所以走 weeklyOnly，别再渲染一个恒为
              `5h[—]` 的空格；Plan 行那份用量同日退场。 */}
          <QuotaToolRow
            tool="Fable"
            fiveHour={meta?.cliUsage?.claudeFable?.fiveHour}
            sevenDay={meta?.cliUsage?.claudeFable?.sevenDay}
            available={meta?.cliUsage?.claudeFable?.available === true}
            now={now}
            weeklyOnly
          />
          <QuotaToolRow tool="Codex" fiveHour={meta?.cliUsage?.codexCli.fiveHour} sevenDay={meta?.cliUsage?.codexCli.sevenDay} available={meta?.cliUsage?.codexCli.available === true} now={now} weeklyOnly />
          {/* Gemini：服务端有 Gemini 账号才给 `geminiCli`（`agy usage` 的「Gemini Models」组）；上游只给周窗的账号带 weeklyOnly */}
          {meta?.cliUsage?.geminiCli ? (
            <QuotaToolRow
              tool="Gemini"
              fiveHour={meta.cliUsage.geminiCli.fiveHour}
              sevenDay={meta.cliUsage.geminiCli.sevenDay}
              available={meta.cliUsage.geminiCli.available === true}
              now={now}
              weeklyOnly={meta.cliUsage.geminiCli.weeklyOnly === true}
            />
          ) : null}
          </>
          )}
          <UsageProjectsBlock rows={meta?.cliUsage?.projects} channel={meta?.cliUsage?.projectsChannel ?? "subscription"} />
        </StatusCard>
        {user?.role === "owner" && rootProjectId ? <RootApprovalsBlock projectId={rootProjectId} now={now} /> : null}
        {/* 2026-10-25 · AI 计费方式（API KEY / Subscription）：服务端给了 aiBilling 才画；owner 在这里随时切、看剩余额度。
            Ethan 10-26：CLI 账号配置归在 Subscription 栏下 —— 有 aiBilling 时独立的 CLI ACCOUNTS 卡不再画；老服务端（没有 aiBilling）照旧独立一卡。 */}
        {meta?.aiBilling ? (
          <StatusCard title={t("run.aiBillingGroup")}>
            <AiBillingBlock billing={meta.aiBilling} cliAccounts={meta.cliAccounts ?? null} isOwner={user?.role === "owner"} disabled={!ready || serviceRestart.state === "running"} now={now} topUpUrl={aiBillingTopUpUrl(meta)} />
          </StatusCard>
        ) : meta?.cliAccounts ? (
          <StatusCard title={t("run.cliAccountsGroup")}>
            <CliAccountsBlock accounts={meta.cliAccounts} isOwner={user?.role === "owner"} disabled={!ready || serviceRestart.state === "running"} now={now} />
          </StatusCard>
        ) : meta?.claudeAccounts ? (
          // 旧服务端兼容：/api/meta 还没有 cliAccounts 时回落 T54 双账号块。
          <StatusCard title={t("run.claudeAccountGroup")}>
            <ClaudeAccountBlock accounts={meta.claudeAccounts} isOwner={user?.role === "owner"} disabled={!ready || serviceRestart.state === "running"} />
          </StatusCard>
        ) : null}
      </div>
      </>}

    </section>
  );
}

/**
 * T54 · Claude 双账号块（quota 区正下方）。
 *
 * **非 owner 也渲染**——Details 原话是「其他成员只能看到当前活跃账号」，不是看不到：
 * 名单与活跃标记照常显示，只是没有切换按钮、并给出一句为什么。
 * 真正的权限闸在服务端（POST 非 owner 403，且在写盘之前就拒）；这里的 owner 判定
 * 只是别让人点一个注定失败的按钮。
 */
/** W6（决议 40 ⑦）· 按项目 token 台账：近 7 天、一个项目一行（服务端已把 claude / codex 合计）、按总量降序、最多 12 行。不写 provider 与 turns（项目会切换通道）。老服务端没有这个字段 ⇒ 不渲染。
 *  2026-10-26 · 行只算当前计费模式那条通道（服务端 `projectsChannel`）：API KEY 模式只有走网关的轮、Subscription 只有订阅账号的轮；空表文案按通道说清。标题仍是 7 天窗（顶行的金额是 key 开通以来的总数，两者不相加）。 */
function UsageProjectsBlock({ rows, channel }: { rows: CliUsageProjectRow[] | undefined; channel: AiBillingMode }) {
  if (!rows) return null;
  const fmt = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));
  return (
    <div className="usage-projects">
      <div className="usage-projects-title">{t("run.usageProjects")}</div>
      {rows.length === 0 ? (
        <div className="usage-projects-empty">{channel === "platform" ? t("run.usageProjectsEmptyPlatform") : t("run.usageProjectsEmpty")}</div>
      ) : (
        rows.map((r) => (
          <div key={r.projectId} className="usage-project-line" title={r.projectId}>
            <span className="usage-project-name">{r.name}</span>
            <span className="usage-project-nums">{t("run.usageProjectLine", { input: fmt(r.inputTokens), output: fmt(r.outputTokens) })}</span>
          </div>
        ))
      )}
    </div>
  );
}

/** 2026-10-26 · API KEY 模式下 USAGE 卡顶上那一行（Ethan：切到 API KEY 之后不要过期日期之类，改成使用金额）：「API KEY · $1.04 of $5 used」+ 无底色刷新图标
 *  （问 relay 要这把 key 的已花，60 s 缓存在服务端）。金额是这把 key 开通以来的总数，不是 7 天窗；没问到用量 ⇒ 只给上限（shared `aiBillingCreditsLabel`）。 */
function ApiKeyUsageRow({ billing, disabled }: { billing: AiBillingMeta; disabled: boolean }) {
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await refreshAiBillingUsage();
    } finally {
      setRefreshing(false);
    }
  };
  const label = aiBillingCreditsLabel(billing) || "—";
  return (
    <div className="status-line-row quota-line quota-apikey-line">
      <span className="status-line-left">
        <span className="status-line-label">{t("run.aiBillingModePlatform")}</span>
      </span>
      <span className="status-line-right quota-value quota-apikey-value" title={label}>
        <span>{label}</span>
        <button type="button" className="ghost icon-btn ai-billing-refresh" aria-label={t("run.aiBillingRefresh")} title={t("run.aiBillingRefresh")} disabled={disabled || refreshing} onClick={() => void refresh()}>
          <IcoRefreshCw size={14} />
        </button>
      </span>
    </div>
  );
}

function ClaudeAccountBlock({ accounts, isOwner, disabled }: { accounts: ClaudeAccountsMeta; isOwner: boolean; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function requestSwitch(target: ClaudeAccountView): Promise<void> {
    const ok = await confirmDialog({
      title: t("run.claudeAccountConfirmTitle"),
      // W6（决议 40 ④）：切号即时生效、不重启 —— 文案说的是"新轮立刻用、在跑的轮留在旧账号"。
      body: t("run.claudeAccountConfirmBody", { name: target.email ?? target.label }),
      confirmLabel: t("run.claudeAccountConfirm"),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    const out = await switchClaudeAccount(target.id);
    setBusy(false);
    if (!out.ok) setError(out.error ?? t("run.claudeAccountFailed"));
  }

  return (
    <>
      {accounts.accounts.map((account) => {
        // **"正在用"看 effectiveConfigDir，不看 active。** W6 起切号当场重跑注入，两者正常同步；
        // 只在注入失败这种异常下分叉 —— 那时上面 USAGE 卡的读数属于 effective 那个账号，
        // 照 `active` 标就是把 A 的额度挂在 B 名下（rubric R2 禁止的冒充）。
        const inUse = !!accounts.effectiveConfigDir && account.configDir === accounts.effectiveConfigDir;
        const pending = account.id === accounts.active && !inUse;
        return (
          <div key={account.id} className={`claude-account-line${inUse ? " active" : ""}`} title={account.configDir}>
            {/* 小点已按 Ethan 要求（2026-08-06）去掉；同日第二轮：label（Account 1/2）也不显示了，
                邮箱直接占这个位置，没登录过（email=null）才回落 label。 */}
            <span className="claude-account-name">{account.email ?? account.label}</span>
            {inUse ? (
              <span className="claude-account-state">{t("run.claudeAccountActive")}</span>
            ) : pending ? (
              <span className="claude-account-state">{t("run.claudeAccountPending")}</span>
            ) : isOwner ? (
              <button className="claude-account-switch" disabled={disabled || busy} onClick={() => void requestSwitch(account)}>
                {busy ? <span className="spinner" /> : null}
                {t("run.claudeAccountSwitch")}
              </button>
            ) : (
              <span className="claude-account-state">{t("run.claudeAccountIdle")}</span>
            )}
          </div>
        );
      })}
      {accounts.accounts.some((a) => a.id === accounts.active && a.configDir !== accounts.effectiveConfigDir) && (
        <div className="claude-account-note">{t("run.claudeAccountPendingNote")}</div>
      )}
      {accounts.staleSeats > 0 && <div className="claude-account-note">{t("run.claudeAccountStaleSeats", { n: accounts.staleSeats })}</div>}
      {/* `exists` 只说目录在不在——macOS 凭据在 Keychain 里，文件系统看不出登录态。
          所以文案说的是"还没建过目录"，不是"没登录"。 */}
      {accounts.accounts.some((a) => !a.exists) && <div className="claude-account-note">{t("run.claudeAccountSetup")}</div>}
      {!isOwner && <div className="claude-account-note">{t("run.claudeAccountOwnerOnly")}</div>}
      {error && <div className="status-service-error">{error}</div>}
    </>
  );
}

/** 账号菜单弹出时那颗齿轮的位置（视口坐标）。菜单挂在 body 上 fixed 定位，不受面板 overflow / transform 影响。 */
type MenuRect = { top: number; bottom: number; right: number };
/** 账号块的弹出菜单：某个账号的齿轮菜单（provider + id），或 Add 的平台菜单。 */
type AcctMenu = { provider: CliAccountProvider; id: string; rect: MenuRect } | { add: true; rect: MenuRect };
const isAddMenu = (menu: AcctMenu): menu is { add: true; rect: MenuRect } => "add" in menu;
const ACCT_MENU_WIDTH = 230;
/** 约等于标题 + 四项的高度：下方放得下就往下开，放不下就开在空间更大的一侧（bottom 定位，不必先量菜单高度）。 */
const ACCT_MENU_HEIGHT = 210;
/** 菜单离齿轮的间距、离视口边的留白。 */
const ACCT_MENU_GAP = 6;
const ACCT_MENU_EDGE = 8;
function acctMenuPosition(r: AcctMenu["rect"]): CSSProperties {
  const left = Math.max(ACCT_MENU_EDGE, Math.min(r.right - ACCT_MENU_WIDTH, window.innerWidth - ACCT_MENU_WIDTH - ACCT_MENU_EDGE));
  const below = window.innerHeight - r.bottom - ACCT_MENU_GAP - ACCT_MENU_EDGE;
  const above = r.top - ACCT_MENU_GAP - ACCT_MENU_EDGE;
  // 两侧都限高：矮窗口、页面放大、长邮箱折行时菜单在自己里面滚，动作不会落到视口外
  if (below >= ACCT_MENU_HEIGHT || below >= above) return { left, top: r.bottom + ACCT_MENU_GAP, maxHeight: Math.max(0, below) };
  return { left, bottom: window.innerHeight - r.top + ACCT_MENU_GAP, maxHeight: Math.max(0, above) };
}

/**
 * 多账号注册表块（2026-08-20 三轮，Ethan 直接指令）：折叠行 = 状态点 + 昵称（邮箱）+ 7d 用量，
 * 行尾齿轮（SVG，Ethan 指定图标）在按钮处弹出该账号的菜单（2026-10-04 Ethan：不再展开改布局，iOS 同款）——
 * 标题是昵称 / 邮箱，动作 Switch（不在用的才有）/ Re-sign in / Edit / Remove；「在用」看状态点，菜单里不再写。
 * 未登录账号行上另有 Sign in 链接。Claude / Codex / Gemini 的账号是**一张表**（shared `cliAccountRows` 的顺序），行首是平台徽标；
 * 头部只有一颗 Add，弹出平台菜单（服务端没给的平台不列，`unavailable` 的置灰写原因）。Gemini 的行有额度就画 5h + 7d（`agy usage`），没有就不写窗口。
 * 登录是**远端流**：服务端 spawn CLI 拿到链接端上来，用户在自己浏览器完成
 * （claude 贴授权码回来、codex 输一次性设备码），不再去服务端跑命令。
 * "正在用"仍看 effectiveDir 不看 active（T54 冒充规则原样适用）。
 */
/**
 * 2026-10-25 · AI BILLING 块（Ethan；10-26 定名 API KEY / Subscription，再调「克制、高级」，三调「更简洁」）：**只画当前模式那一段**（未激活的一段整个隐藏，不标 Active），
 * 不画选项框 / 单选圈 / 大按钮。底部**唯一一颗**「Switch to <另一模式>」⇒ `confirmDialog` 二次确认 ⇒ `chooseAiBilling`（切到 Subscription 不删 key，切回来直接复用）。
 * API KEY 段 = 说明 + 一行两个文字链接：Vercel pricing、右边 Top up（shared `aiBillingTopUpUrl`：门户充值页 `/subscriptions/topup?space=<本 Space>`，母舰 / 老服务端没有 ⇒ 不画；已花金额 2026-10-26 起只在 USAGE 卡顶行 `ApiKeyUsageRow` 画，这里不再有 CREDITS 行）；平台不可用（母舰 zion 不在门户目录、或 relay 不在且没 key）⇒ 没有切换键，底部一句「API KEY is not available on this Studio.」。
 * Subscription 段 = 原 CLI ACCOUNTS 卡的账号配置整个嵌在段下。还没选 ⇒ 两段都画（细线分开），底部「Use API KEY」/「Use Subscription」小键（第一次选不二次确认，与前置选择卡同）。
 * 用完 ⇒ API KEY 段一句提示（对话席那边另发罐头通告）。
 */
export function AiBillingBlock({ billing, cliAccounts, isOwner, disabled, now, topUpUrl }: { billing: AiBillingMeta; cliAccounts: CliAccountsMeta | null; isOwner: boolean; disabled: boolean; now: number; topUpUrl: string | null }) {
  const busy = useAiBillingStore((s) => s.busy);
  const error = useAiBillingStore((s) => s.error);
  // 2026-10-28 · 演示账号（App Review）：门户充值是 App 外的购买入口（审核指南 3.1.1）⇒ Top up 不画，用完的提示也不提充值
  const demo = useIsDemo();
  const exhausted = billing.mode === "platform" && billing.spentUsd !== null && billing.grantedUsd !== null && billing.spentUsd >= billing.grantedUsd;
  const canPlatform = billing.platformAvailable || billing.hasKey;
  const gift = billing.giftUsd !== null ? `$${billing.giftUsd.toFixed(2).replace(/\.00$/, "")}` : null;
  const modeLabel = (mode: AiBillingMode): string => (mode === "platform" ? t("run.aiBillingModePlatform") : t("run.aiBillingModeSubscription"));
  const requestSwitch = async (mode: AiBillingMode): Promise<void> => {
    if (billing.mode === mode) return;
    if (billing.mode !== null) {
      const ok = await confirmDialog({
        title: t("run.aiBillingConfirmTitle", { mode: modeLabel(mode) }),
        body: mode === "platform" ? (billing.hasKey || !gift ? t("run.aiBillingConfirmPlatform") : t("run.aiBillingConfirmPlatformNew", { usd: gift })) : t("run.aiBillingConfirmSubscription"),
        confirmLabel: t("run.aiBillingConfirm"),
      });
      if (!ok) return;
    }
    await chooseAiBilling(mode);
  };
  const canAct = isOwner && !disabled && !busy;
  /** 底部那颗键切去的模式：当前 API KEY ⇒ Subscription；当前 Subscription 且平台可用 ⇒ API KEY；否则没有键。 */
  const other: AiBillingMode | null = billing.mode === "platform" ? "subscription" : billing.mode === "subscription" && canPlatform ? "platform" : null;
  /** API KEY 模式下账号表只列 Gemini（它的席位总跑在绑定的 Google 账号上）；`[]` ⇒ 这一模式下不画账号表；`null` ⇒ 不限（Subscription 段照旧）。 */
  const accountPlatforms = cliAccountPlatformsFor(billing.mode, cliAccounts);
  const head = (mode: AiBillingMode, desc: string): ReactNode => (
    <div className="ai-billing-section-text">
      <span className="ai-billing-section-title">{modeLabel(mode)}</span>
      <span className="ai-billing-section-desc">{desc}</span>
    </div>
  );
  return (
    <div className="ai-billing-block">
      {billing.mode !== "subscription" ? (
      <section className="ai-billing-section" aria-label={modeLabel("platform")}>
        {head("platform", t("run.aiBillingPlatformDesc"))}
        {exhausted ? <div className="cli-acct-empty-text ai-billing-warn">{t(demo ? "run.aiBillingExhaustedPlain" : "run.aiBillingExhausted")}</div> : null}
        {!canPlatform ? <div className="cli-acct-empty-text">{t("run.aiBillingCreditsUnavailable")}</div> : null}
        <div className="ai-billing-links">
          <a className="ai-billing-pricing" href={AI_GATEWAY_PRICING_URL} target="_blank" rel="noreferrer">
            {t("run.aiBillingPricingLink")}
          </a>
          {canPlatform && topUpUrl && !demo ? (
            <a className="ai-billing-pricing ai-billing-topup" href={topUpUrl} target="_blank" rel="noreferrer">
              {t("run.aiBillingTopUpLink")}
            </a>
          ) : null}
        </div>
        {cliAccounts && accountPlatforms && accountPlatforms.length > 0 ? (
          <div className="ai-billing-accounts">
            <div className="cli-acct-empty-text">{t("run.aiBillingGeminiAccounts")}</div>
            <CliAccountsBlock accounts={cliAccounts} platforms={accountPlatforms} isOwner={isOwner} disabled={disabled} now={now} />
          </div>
        ) : null}
      </section>
      ) : null}
      {billing.mode !== "platform" ? (
      <section className="ai-billing-section" aria-label={modeLabel("subscription")}>
        {head("subscription", t("run.aiBillingSubscriptionDesc"))}
        {cliAccounts ? (
          <div className="ai-billing-accounts">
            <CliAccountsBlock accounts={cliAccounts} isOwner={isOwner} disabled={disabled} now={now} />
          </div>
        ) : null}
      </section>
      ) : null}
      {isOwner ? (
        billing.mode === null ? (
          <div className="ai-billing-foot">
            <span className="cli-acct-empty-text ai-billing-foot-note">{t("run.aiBillingModeUnset")}</span>
            {canPlatform ? (
              <button type="button" className="cli-acct-menu-btn ai-billing-switch-btn" disabled={!canAct} onClick={() => void requestSwitch("platform")}>
                {t("run.aiBillingUse", { mode: modeLabel("platform") })}
              </button>
            ) : null}
            <button type="button" className="cli-acct-menu-btn ai-billing-switch-btn" disabled={!canAct} onClick={() => void requestSwitch("subscription")}>
              {t("run.aiBillingUse", { mode: modeLabel("subscription") })}
            </button>
          </div>
        ) : other ? (
          <div className="ai-billing-foot">
            <button type="button" className="cli-acct-menu-btn ai-billing-switch-btn" disabled={!canAct} onClick={() => void requestSwitch(other)}>
              {busy ? "…" : t("run.aiBillingSwitchTo", { mode: modeLabel(other) })}
            </button>
          </div>
        ) : (
          <div className="cli-acct-empty-text">{t("run.aiBillingPlatformUnavailable")}</div>
        )
      ) : (
        <div className="cli-acct-empty-text">{t("run.aiBillingOwnerOnly")}</div>
      )}
      {error !== null ? <div className="cli-login-modal-state err">{error || t("run.aiBillingFailed")}</div> : null}
    </div>
  );
}

/** `platforms`：只列这几家的账号、Add 菜单也只列它们（API KEY 模式只列 Gemini，`cliAccountPlatformsFor`）；不给 / null ⇒ 服务端给了的每一家。 */
export function CliAccountsBlock({ accounts, platforms: only = null, isOwner, disabled, now }: { accounts: CliAccountsMeta; platforms?: readonly CliAccountProvider[] | null; isOwner: boolean; disabled: boolean; now: number }) {
  const listed = (provider: CliAccountProvider): boolean => only === null || only.includes(provider);
  // 齿轮菜单与 Add 的平台菜单共用这一个状态（同一时刻只开一个）
  const [menu, setMenu] = useState<AcctMenu | null>(null);
  /** 打开菜单的那颗按钮（齿轮 / Add；收起后焦点还给它；只有它所在的滚动容器滚动才收菜单）与菜单本体。 */
  const gearRef = useRef<HTMLElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  // 登录引导状态（flow / busy / error）住在 shared 的 useCliLoginFlowStore（T132）：居中模态由根壳的
  // CliAccountsHost 渲染——切走 Status tab、或租户实例根本没有主项目时，引导都还在。
  // mode=add 的账号是"草稿行"——登录成功列表才补上它，取消/失败当场从注册表摘掉。
  const flow = useCliLoginFlowStore((s) => s.flow);
  const busy = useCliLoginFlowStore((s) => s.busy);
  const error = useCliLoginFlowStore((s) => s.error);

  const act = (mutation: Parameters<typeof runCliAccountAction>[0]): Promise<unknown> => runCliAccountAction(mutation);

  /** Add = 建草稿账号 + 立刻对它起登录会话 + 打开居中引导（shared beginCliAccountAdd）。 */
  const requestAdd = (provider: CliAccountProvider): Promise<void> => beginCliAccountAdd(provider);

  const requestSwitch = async (provider: CliAccountProvider, target: CliAccountView): Promise<void> => {
    const ok = await confirmDialog({
      title: t("run.cliAccountConfirmTitle", { provider: cliProviderLabel(provider) }),
      body: t("run.claudeAccountConfirmBody", { name: cliAccountDisplayName(target) }),
      confirmLabel: t("run.claudeAccountConfirm"),
      danger: true,
    });
    if (ok) await act({ provider, action: "switch", id: target.id });
  };

  const requestRemove = async (provider: CliAccountProvider, target: CliAccountView): Promise<void> => {
    const ok = await confirmDialog({
      title: t("run.cliAccountRemoveTitle", { provider: cliProviderLabel(provider) }),
      body: t("run.cliAccountRemoveBody", { name: cliAccountDisplayName(target) }),
      confirmLabel: t("run.cliAccountRemove"),
      danger: true,
    });
    if (ok) await act({ provider, action: "remove", id: target.id });
  };

  const requestRename = async (provider: CliAccountProvider, target: CliAccountView): Promise<void> => {
    const label = window.prompt(t("run.cliAccountRenamePrompt"), target.label)?.trim();
    if (label && label !== target.label) await act({ provider, action: "rename", id: target.id, label });
  };

  const startLogin = (provider: CliAccountProvider, target: CliAccountView): void => beginCliAccountSignin(provider, target);

  // 合并列表（shared cliAccountRows：claude → codex → gemini，一家之内按服务端顺序）；add 引导中的草稿行不进列表 ——
  // 登录成功（signedIn 翻真）它才"补充到 account"。
  const rows = cliAccountRows(accounts).filter(({ provider, account }) => listed(provider) && !(flow?.mode === "add" && flow.provider === provider && flow.id === account.id && !cliAccountSignedIn(account)));
  // Add 菜单里的平台：服务端给了的那几家（老服务端没有 gemini ⇒ 不列）；`unavailable` 的置灰并写原因
  const platforms = CLI_ACCOUNT_PROVIDERS.flatMap((provider) => {
    const group = listed(provider) ? cliAccountGroup(accounts, provider) : undefined;
    return group ? [{ provider, unavailable: group.unavailable }] : [];
  });

  // 菜单只对它弹出时的那个账号有效：账号被删 / 块转忙（登录引导起跑、服务在重启）⇒ 收起
  const gearMenu = menu && !isAddMenu(menu) ? menu : null;
  const menuAccount = gearMenu ? cliAccountGroup(accounts, gearMenu.provider)?.accounts.find((a) => a.id === gearMenu.id) ?? null : null;
  const menuShown = !!gearMenu && !!menuAccount && isOwner && !disabled && !busy;
  const addShown = !!menu && isAddMenu(menu) && isOwner && !disabled && !busy;
  useEffect(() => {
    if (menu && !menuShown && !addShown) setMenu(null);
  }, [menu, menuShown, addShown]);
  // 菜单钉在打开那一刻的按钮位置：按钮所在的容器（含整页）滚动、窗口变尺寸 ⇒ 对不上了，收起。
  // 别处的滚动不收：流式回复时聊天列一直在贴底滚，收了菜单就会在人点下去之前消失。
  // 键盘：打开时焦点进第一项，上下键在项间移动；Esc / Tab 收起并把焦点还给打开它的按钮（Tab 随后照常走到下一个元素）。
  // 捕获阶段先拿到键：Esc 只收菜单，不再传给外层弹窗（Modal 也在 window 上听 Esc）。
  useEffect(() => {
    if (!menu) return;
    const close = (): void => setMenu(null);
    const onScroll = (e: Event): void => {
      const gear = gearRef.current;
      if (!gear || !(e.target instanceof Node) || e.target.contains(gear)) close();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape" || e.key === "Tab") {
        close();
        gearRef.current?.focus();
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const items = Array.from(popRef.current?.querySelectorAll<HTMLButtonElement>(".cli-acct-pop-item:not(:disabled)") ?? []);
      if (items.length === 0) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
      items[next]?.focus();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);
  useEffect(() => {
    if (menuShown || addShown) popRef.current?.querySelector<HTMLButtonElement>(".cli-acct-pop-item:not(:disabled)")?.focus();
  }, [menuShown, addShown, gearMenu?.provider, gearMenu?.id]);
  /** 菜单项先收菜单再办事：确认框 / 改名框 / 登录引导都盖在上面，菜单留着只会挡路；确认框上取消就回到列表。 */
  const pick = (run: (provider: CliAccountProvider, target: CliAccountView) => unknown): void => {
    if (!gearMenu || !menuAccount) return;
    setMenu(null);
    void run(gearMenu.provider, menuAccount);
  };
  const pickPlatform = (provider: CliAccountProvider): void => {
    setMenu(null);
    void requestAdd(provider);
  };
  /** 点菜单外：收起；Add 菜单把焦点还给 Add 键。 */
  const dismiss = (): void => {
    const fromAdd = !!menu && isAddMenu(menu);
    setMenu(null);
    if (fromAdd) gearRef.current?.focus();
  };
  const openAt = (el: HTMLElement, next: (rect: AcctMenu["rect"]) => AcctMenu): void => {
    gearRef.current = el;
    const r = el.getBoundingClientRect();
    setMenu(next({ top: r.top, bottom: r.bottom, right: r.right }));
  };
  // 标题 = 昵称 + 邮箱。默认名（Account N）不算昵称；token 登录的账号没有邮箱，不能写成「没登录」；
  // 两样都没有 ⇒ 退回列表行上的名字，标题不留空。
  const menuNickname = menuAccount && !/^Account \d+$/.test(menuAccount.label) ? menuAccount.label : null;
  const menuEmail = menuAccount ? menuAccount.email ?? (cliAccountSignedIn(menuAccount) ? null : t("run.cliAccountNotSignedIn")) : null;
  const menuTitle = menuNickname ?? (menuEmail ? null : menuAccount ? cliAccountDisplayName(menuAccount) : null);

  const addButton = (cta: boolean): ReactNode => {
    const expanded = addShown;
    const props = {
      type: "button" as const,
      disabled: disabled || busy || platforms.length === 0,
      "aria-haspopup": "menu" as const,
      "aria-expanded": expanded,
      onClick: (e: ReactMouseEvent<HTMLButtonElement>) => {
        if (expanded) return setMenu(null);
        openAt(e.currentTarget, (rect) => ({ add: true, rect }));
      },
    };
    return cta ? (
      <button className="cli-acct-cta" {...props}>
        {t("run.cliAccountAdd")}
      </button>
    ) : (
      <button className={`cli-acct-iconbtn${expanded ? " on" : ""}`} aria-label={t("run.cliAccountAdd")} title={t("run.cliAccountAdd")} {...props}>
        <IcoAcctAdd />
      </button>
    );
  };

  // 还在上一个账号上跑的席位：按平台各一行（切号是平台内的事）
  const staleGroups = CLI_ACCOUNT_PROVIDERS.flatMap((provider) => {
    const group = listed(provider) ? cliAccountGroup(accounts, provider) : undefined;
    return group && group.staleSeats > 0 ? [{ provider, n: group.staleSeats }] : [];
  });

  return (
    <>
      <div className="cli-acct-section">
        <div className="cli-acct-head">
          <span className="cli-acct-provider">{t("run.cliAccountsHead")}</span>
          {isOwner && rows.length > 0 && addButton(false)}
        </div>
        {/* 一个账号都没有（任何平台）⇒ 一句话 + Add（2026-08-21 Ethan：进 space 第一眼不该是绿灯，该是"把账号加上"）。
            add 引导进行中草稿行不算"有"。 */}
        {rows.length === 0 && (
          <div className="cli-acct-empty">
            <span className="cli-acct-empty-text">{t("run.cliAccountNoneAny")}</span>
            {isOwner && addButton(true)}
          </div>
        )}
        {rows.map(({ provider, account }) => {
          const signedIn = cliAccountSignedIn(account);
          const pending = account.active && !account.inUse;
          const name = cliAccountRowName(account);
          // provider 也要比：Claude 与 Codex 的默认账号 id 都是 "primary"
          const expanded = menuShown && gearMenu?.provider === provider && gearMenu?.id === account.id;
          // 额度行：Codex 只有周窗。Gemini 没有额度行（老服务端 / 老接入端 / 还没采到）⇒ 没登录只说没登录，登录了不写；
          // 有行（错误行也算）⇒ 与 Claude 同形：凭据被拒说登录过期，上游没给 5h 桶 ⇒ 只画 7d（和 USAGE 卡同一口径）
          const usage =
            provider === "gemini" && !account.quota
              ? signedIn
                ? null
                : t("run.cliAccountNotSignedIn")
              : formatAccountQuota(
                  account.quota,
                  now,
                  { notSignedIn: t("run.cliAccountNotSignedIn"), tokenOnly: account.tokenExpiresAt ? t("run.cliAccountTokenUntil", { date: new Date(account.tokenExpiresAt).toLocaleDateString() }) : t("run.cliAccountToken") },
                  provider === "codex" || account.quota?.weeklyOnly === true || (provider === "gemini" && account.quota?.ok === true && !account.quota.fiveHour),
                );
          return (
            <div key={`${provider}:${account.id}`} className="cli-acct-item">
              <div className={`cli-acct-row${account.inUse ? " active" : ""}`} title={account.dir}>
                <PlatformIcon provider={provider} />
                {/* 状态灯（2026-08-21 Ethan 裁定）：绿灯只属于**登录过**且正在用的账号；
                    加了没登录 ⇒ 红灯引导去登录；登录过的待机账号中性灰。 */}
                <span className={`cli-acct-dot${!signedIn ? " err" : account.inUse ? " on" : pending ? " pending" : ""}`} />
                <div className="cli-acct-main">
                  <div className="cli-acct-name" style={{ fontSize: nameFontSize(name) }}>
                    {name}
                  </div>
                  {usage !== null && <div className="cli-acct-usage">{usage}</div>}
                </div>
                {pending ? (
                  <span className="cli-acct-tag warn">{t("run.claudeAccountPending")}</span>
                ) : null}
                {isOwner && !signedIn && (
                  <button className="cli-acct-linkbtn" disabled={disabled || busy} onClick={() => startLogin(provider, account)}>
                    {t("run.cliAccountSignIn")}
                  </button>
                )}
                {isOwner && (
                  <button
                    className={`cli-acct-iconbtn${expanded ? " on" : ""}`}
                    disabled={disabled || busy}
                    aria-label={t("run.cliAccountSettings")}
                    title={t("run.cliAccountSettings")}
                    aria-haspopup="menu"
                    aria-expanded={expanded}
                    onClick={(e) => {
                      if (expanded) return setMenu(null);
                      openAt(e.currentTarget, (rect) => ({ provider, id: account.id, rect }));
                    }}
                  >
                    <IcoAcctGear />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {rows.some(({ account: a }) => a.active && !a.inUse) && <div className="claude-account-note">{t("run.claudeAccountPendingNote")}</div>}
        {staleGroups.map(({ provider, n }) => (
          <div key={provider} className="claude-account-note">
            {t("run.cliAccountStaleSeatsOf", { provider: cliProviderLabel(provider), n })}
          </div>
        ))}
      </div>
      {!isOwner && <div className="claude-account-note">{t("run.claudeAccountOwnerOnly")}</div>}
      {error !== null && <div className="status-service-error">{error || t("run.cliAccountFailed")}</div>}
      {menuShown &&
        gearMenu &&
        menuAccount &&
        createPortal(
          <>
            <div className="cli-acct-pop-overlay" onMouseDown={() => setMenu(null)} />
            <div ref={popRef} className="cli-acct-pop" role="menu" aria-label={t("run.cliAccountSettings")} style={acctMenuPosition(gearMenu.rect)}>
              <div className="cli-acct-pop-head">
                {menuTitle && <div className="cli-acct-pop-name">{menuTitle}</div>}
                {menuEmail && <div className="cli-acct-pop-email">{menuEmail}</div>}
              </div>
              {!menuAccount.inUse && (
                <button type="button" role="menuitem" className="cli-acct-pop-item" onClick={() => pick(requestSwitch)}>
                  {t("run.claudeAccountSwitch")}
                </button>
              )}
              <button type="button" role="menuitem" className="cli-acct-pop-item" title={menuAccount.loginCommand} onClick={() => pick(startLogin)}>
                {cliAccountSignedIn(menuAccount) ? t("run.cliAccountResignIn") : t("run.cliAccountSignIn")}
              </button>
              <button type="button" role="menuitem" className="cli-acct-pop-item" onClick={() => pick(requestRename)}>
                {t("run.cliAccountEdit")}
              </button>
              <button
                type="button"
                role="menuitem"
                className="cli-acct-pop-item danger"
                disabled={menuAccount.active}
                title={menuAccount.active ? t("run.cliAccountRemoveActive") : undefined}
                onClick={() => pick(requestRemove)}
              >
                {t("run.cliAccountRemove")}
              </button>
            </div>
          </>,
          document.body,
        )}
      {addShown &&
        menu &&
        createPortal(
          <>
            <div className="cli-acct-pop-overlay" onMouseDown={dismiss} />
            <div ref={popRef} className="cli-acct-pop cli-acct-add-pop" role="menu" aria-label={t("run.cliAccountAddMenu")} style={acctMenuPosition(menu.rect)}>
              <div className="cli-acct-pop-head">
                <div className="cli-acct-pop-name">{t("run.cliAccountAddMenu")}</div>
              </div>
              {platforms.map(({ provider, unavailable }) => {
                const off = unavailable !== undefined;
                const reason = off ? unavailable || t("run.cliAccountUnavailable") : null;
                return (
                  <button
                    key={provider}
                    type="button"
                    role="menuitem"
                    className="cli-acct-pop-item cli-acct-add-item"
                    data-provider={provider}
                    disabled={off}
                    title={reason ?? t("run.cliAccountAddFirst", { provider: cliProviderLabel(provider) })}
                    onClick={() => pickPlatform(provider)}
                  >
                    <PlatformIcon provider={provider} decorative />
                    <span className="cli-acct-add-name">{cliProviderLabel(provider)}</span>
                    {reason !== null && <span className="cli-acct-add-reason">{reason}</span>}
                  </button>
                );
              })}
            </div>
          </>,
          document.body,
        )}
    </>
  );
}

/**
 * 平台图标（panels.css `.cli-acct-picon`）。账号行里它就是平台的名字：读屏念平台名、悬停出平台名，旁边不写字。
 * `decorative`：旁边已经写着平台名（Add 的平台菜单）⇒ 读屏跳过它、不出悬停提示。
 */
export function PlatformIcon({ provider, decorative = false }: { provider: CliAccountProvider; decorative?: boolean }) {
  const name = cliProviderLabel(provider);
  const style = { "--picon": `url("${cliProviderIconUrl(provider)}")` } as CSSProperties;
  return decorative ? <span className={`cli-acct-picon ${provider}`} style={style} aria-hidden="true" /> : <span className={`cli-acct-picon ${provider}`} style={style} role="img" aria-label={name} title={name} />;
}

/** 超长显示名缩字号（**不打省略号**——Ethan 直接指令；昵称（邮箱）合并后行更长，阈值随之放宽）。 */
function nameFontSize(name: string): number {
  if (name.length > 46) return 9;
  if (name.length > 36) return 10;
  if (name.length > 26) return 11;
  return 12.5;
}

/** 账号行设置齿轮（Material settings-in-square —— Ethan 2026-08-20 指定 SVG）。 */
function IcoAcctGear({ size = 16 }: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="2" fill="currentColor" />
      <path
        fill="currentColor"
        d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2m-3.25 9c0 .22-.03.42-.06.63l.84.73c.18.16.22.42.1.63l-.59 1.02c-.12.21-.37.3-.59.22l-1.06-.36q-.48.405-1.08.63l-.22 1.09c-.05.23-.25.4-.49.4h-1.18c-.24 0-.44-.17-.49-.4l-.22-1.09q-.6-.225-1.08-.63l-1.06.36a.496.496 0 0 1-.59-.22l-.59-1.02a.5.5 0 0 1 .1-.63l.84-.73c-.05-.21-.08-.41-.08-.63s.03-.42.06-.63l-.84-.73a.5.5 0 0 1-.1-.63l.59-1.02c.12-.21.37-.3.59-.22l1.06.36q.48-.405 1.08-.63l.22-1.09c.06-.24.26-.41.5-.41h1.18c.24 0 .44.17.49.4l.22 1.09q.6.225 1.08.63l1.06-.36c.23-.08.47.02.59.22l.59 1.02c.12.21.08.47-.1.63l-.84.73c.04.22.07.42.07.64"
      />
    </svg>
  );
}

/** 账号 Add（Material playlist-add-circle —— Ethan 2026-08-20 指定 SVG）。 */
function IcoAcctAdd({ size = 16 }: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10s10-4.48 10-10S17.52 2 12 2M7 8c0-.55.45-1 1-1h5c.55 0 1 .45 1 1s-.45 1-1 1H8c-.55 0-1-.45-1-1m3 6c0 .55-.45 1-1 1H8c-.55 0-1-.45-1-1s.45-1 1-1h1c.55 0 1 .45 1 1m-2-2c-.55 0-1-.45-1-1s.45-1 1-1h5c.55 0 1 .45 1 1s-.45 1-1 1zm10 3h-1v1c0 .55-.45 1-1 1s-1-.45-1-1v-1h-1c-.55 0-1-.45-1-1s.45-1 1-1h1v-1c0-.55.45-1 1-1s1 .45 1 1v1h1c.55 0 1 .45 1 1s-.45 1-1 1"
      />
    </svg>
  );
}

/**
 * 席位 root 通道的放行（2026-09-25 决议 38）：这个项目生效中的放行（时间窗 / 未用的一次性）+ 最近的 root 请求。
 * 数据从 `/api/seat-root?projectId=` 拉，每 30 s 一次（放行是分钟级的事，不走 WS）；owner 之外的人服务端回 403、没有这个项目回 404 ⇒ 整块不出；
 * 还没数据时别的失败 ⇒ 说一句读不到（不留菊花）。项目 = `issueTargetProjectId`：席位房读它跟随的项目（房间 id 不是项目 id）。
 * 撤销走 confirmDialog（和账号块同一套），撤了下一次 root 请求会重新弹卡。
 */
const ROOT_APPROVALS_POLL_MS = 30_000;
/** 剩余时长（放行到期倒计时）：≥1h 用 `Xh Ym`，否则 `Ym`，最后一分钟 `<1m`。 */
function remainingLabel(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
function RootApprovalsBlock({ projectId, now }: { projectId: string; now: number }) {
  const [data, setData] = useState<SeatRootOverview | null>(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 还没读到过这个项目的数据时读失败（非 403/404）⇒ 说一句读不到，不留菊花；30 s 的轮询照常，下一次读到就换成数据
  const [loadFailed, setLoadFailed] = useState(false);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const load = async (): Promise<void> => {
    const pid = projectId;
    try {
      const out = await api.getSeatRoot(pid);
      if (projectRef.current !== pid) return;
      setData(out);
      setHidden(false);
      setLoadFailed(false);
    } catch (err) {
      if (projectRef.current !== pid) return;
      // 403 = 不是 Space owner ⇒ 这块对这个人不存在；404 = 没有这个项目 ⇒ 也不出；其它错误：有上一份数据就留着不闪，没有就说读不到
      const status = (err as { status?: number } | null)?.status;
      if (status === 403 || status === 404) setHidden(true);
      else setLoadFailed(true);
    }
  };
  useEffect(() => {
    // 换项目不解开隐藏（同 iOS `RootApprovals`）：新项目读成功才解开
    setData(null);
    setLoadFailed(false);
    void load();
    const timer = setInterval(() => void load(), ROOT_APPROVALS_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);
  if (hidden) return null;
  const revoke = async (g: SeatRootGrantView): Promise<void> => {
    const ok = await confirmDialog({
      title: t("run.rootApprovalRevokeTitle"),
      body: t("run.rootApprovalRevokeBody"),
      confirmLabel: t("run.rootApprovalRevoke"),
      danger: true,
    });
    if (!ok) return;
    setBusy(g.id);
    setError(null);
    try {
      await api.revokeSeatRoot(g.id);
      await load();
    } catch {
      setError(t("run.rootApprovalRevokeFailed"));
    } finally {
      setBusy(null);
    }
  };
  const kindLabel = (kind: SeatRootGrantView["kind"]): string => (kind === "once" ? t("run.rootApprovalOnce") : kind === "1h" ? t("run.rootApproval1h") : t("run.rootApproval1d"));
  const grants = data?.grants ?? [];
  const audit = data?.audit ?? [];
  return (
    <StatusCard title={t("run.rootApprovalsGroup")}>
      {data && data.pending > 0 ? <div className="claude-account-note">{t("run.rootApprovalsPending", { n: data.pending })}</div> : null}
      {!data ? (
        loadFailed ? <div className="claude-account-note">{t("run.rootApprovalsLoadFailed")}</div> : <Loading />
      ) : grants.length === 0 ? (
        <div className="claude-account-note">{t("run.rootApprovalsEmpty")}</div>
      ) : (
        grants.map((g) => (
          <div key={g.id} className="cli-acct-item">
            <div className="cli-acct-row" title={g.command ? `${g.command}${g.cwd ? `\n${g.cwd}` : ""}` : undefined}>
              <span className="cli-acct-dot on" />
              <div className="cli-acct-main">
                <div className="cli-acct-name">{g.kind === "once" && g.command ? g.command : kindLabel(g.kind)}</div>
                <div className="cli-acct-usage">
                  {g.kind === "once" ? `${kindLabel(g.kind)} · ` : ""}
                  {t("run.rootApprovalBy", { name: g.approvedBy })} · {t("run.rootApprovalExpires", { when: remainingLabel(g.expiresAt - now) })}
                </div>
              </div>
              <button className="cli-acct-linkbtn" disabled={busy !== null} onClick={() => void revoke(g)}>
                {busy === g.id ? <span className="spinner" /> : t("run.rootApprovalRevoke")}
              </button>
            </div>
          </div>
        ))
      )}
      {error ? <div className="status-service-error">{error}</div> : null}
      {data ? (
        <div className="cli-acct-item">
          <button className="cli-acct-linkbtn" onClick={() => setAuditOpen((v) => !v)}>
            {auditOpen ? "▾" : "▸"} {t("run.rootApprovalsAudit")}
          </button>
          {auditOpen &&
            (audit.length === 0 ? (
              <div className="claude-account-note">{t("run.rootApprovalsAuditEmpty")}</div>
            ) : (
              audit.slice(0, 20).map((a) => (
                <div key={a.id} className="cli-acct-field" title={a.cwd ?? undefined}>
                  <span className="cli-acct-field-k">{new Date(a.ts).toLocaleString()}</span>
                  <span className="cli-acct-field-v">
                    {a.result}
                    {a.decidedBy ? ` · ${a.decidedBy}` : ""}
                    {a.reason ? ` · “${a.reason}”` : ""}
                    {a.actor ? ` · ${a.actor}` : ""} · <code>{a.command}</code>
                  </span>
                </div>
              ))
            ))}
        </div>
      ) : null}
    </StatusCard>
  );
}

function bgTaskLive(task: BgTask): boolean {
  return !task.status || task.status === "running";
}

/** 只显示活跃任务（2026-07-19 T2，终态服务端即删；过滤兼防旧服务端残留），旧→新稳定排序。 */
function liveBgTasks(tasks: BgTask[]): BgTask[] {
  return tasks.filter(bgTaskLive).sort((a, b) => a.startedAt - b.startedAt);
}

function BgTaskRow({ task, now }: { task: BgTask; now: number }) {
  const name = task.description?.trim() || task.id;
  const tokens = typeof task.tokens === "number" ? ` · ${(task.tokens / 1000).toFixed(1)}k tok` : "";
  return (
    <div className="bg-line" title={name}>
      <span className="dot pulse" style={{ background: "var(--info)" }} />
      <div className="bg-line-main">
        <div className="bg-line-name">{name}</div>
        <div className="bg-line-meta">
          {t("run.bgStarted", { time: clockLabel(task.startedAt) })}
          {tokens}
        </div>
      </div>
      <span className="bg-line-elapsed">{elapsedLabel(task.startedAt, now)}</span>
    </div>
  );
}

function clockLabel(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function ModelRow({ label, model, effort, title }: { label: string; model: string; effort: string; title?: string }) {
  const value = `${model}:${effort}`;
  return (
    <div className="status-line-row" title={title}>
      <span className="status-line-left">
        <span className="status-line-label">{label}</span>
      </span>
      <span className="status-line-right" title={value}>
        {value}
      </span>
    </div>
  );
}

/** effort 原样显示（不做 Max/XHigh 之类的美化映射），空值显示 —。 */
function rawEffort(value: string | null | undefined): string {
  return value && value.trim() ? value : "—";
}

function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (value < 1000) return `${value} tok`;
  if (value < 1_000_000) return `${trimNumber(value / 1000)}k tok`;
  return `${trimNumber(value / 1_000_000)}M tok`;
}

function trimNumber(value: number): string {
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}
