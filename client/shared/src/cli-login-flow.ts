/**
 * CLI 账号登录引导的共享状态（T132，2026-08-21）。
 *
 * 此前 Add / Sign in 的居中模态状态（flow / codeDraft / busy / error）住在两端 Status 面板的
 * CLI ACCOUNTS 块里 —— 只有进了 Status tab 才存在，切走即丢；租户实例隐藏主项目后更没有
 * 入口。T132 要「进 Studio 没账号就主动引导、一键直达添加流程」，所以把流程状态提到 shared
 * 单源：两端在**根壳**挂一个 host 渲染模态（`CliAccountsHost`），Status 面板与引导卡片都只调
 * 这里的动作。语义与原 CliAccountsBlock 逐条对应：
 * - add = 建草稿账号 + 立刻对它起登录会话 + 打开模态；登录成功列表才补上它，取消/失败当场摘掉；
 * - signin = 对既有账号起登录会话 + 打开模态；
 * - 刷新/换端之后把还在跑的登录会话接回模态（add 上下文已丢 ⇒ 按 signin 接回，收场不误删）。
 */
import { create } from "zustand";
import { CLI_ACCOUNT_PROVIDERS, cliAccountGroup, cliAccountRows, type AiBillingMeta, type CliAccountMutation, type CliAccountProvider, type CliAccountsMeta, type CliAccountView } from "./types.js";
import { cliAccountSignedIn, metaSessionGuard, sameMetaSession, mutateCliAccounts, useAuthStore } from "./stores.js";
import { accountPromptSuppressed } from "./ai-billing.js";

// ── 「需要引导」判定（T132 R3：单源、缺省为假）────────────────────────────────

/** 引导要求各有 ≥1 个已登录账号的那两家。 */
const SETUP_PROVIDERS: readonly CliAccountProvider[] = ["claude", "codex"];

/**
 * 还欠着设置的 provider 名单（Meng 2026-08-27：判定改**按 provider 分账**——绑完 claude
 * 引导要接着提示绑 codex，直到两边都各有 ≥1 个已登录账号）。某 provider "需要设置" =
 * 它名下**每一个**账号都 `cliAccountSignedIn` 为假（名单为空也算——现实里注册表永远 seed
 * `primary`，「零账号」真正的样子是"有账号但全红"）。meta 未到 / 旧服务端没有 cliAccounts
 * 一律为空：首帧不许闪现。**不按 tenant / hostname / local 之类环境信号加门**。
 * 只看 claude 与 codex：Gemini 是可选的，没有 Gemini 账号不算欠着设置。
 */
export function cliProvidersNeedingSetup(meta: CliAccountsMeta | null | undefined): CliAccountProvider[] {
  if (!meta) return [];
  const out: CliAccountProvider[] = [];
  for (const provider of SETUP_PROVIDERS) {
    if ((cliAccountGroup(meta, provider)?.accounts ?? []).every((a) => !cliAccountSignedIn(a))) out.push(provider);
  }
  return out;
}

/** 进 Studio 是否该弹「先设置 CLI 账号」引导：任一 provider 还欠着设置就弹（见上）。 */
export function cliAccountsNeedSetup(meta: CliAccountsMeta | null | undefined): boolean {
  return cliProvidersNeedingSetup(meta).length > 0;
}

// ── 登录流程 store ───────────────────────────────────────────────────────────

export interface CliLoginFlow {
  provider: CliAccountProvider;
  id: string;
  mode: "add" | "signin";
}

interface CliLoginFlowState {
  flow: CliLoginFlow | null;
  codeDraft: string;
  busy: boolean;
  /** 最近一次账号动作的失败信息：null = 无错；"" = 失败但服务端没给文案（UI 用自己的兜底人话）。 */
  error: string | null;
}

export const useCliLoginFlowStore = create<CliLoginFlowState>(() => ({
  flow: null,
  codeDraft: "",
  busy: false,
  error: null,
}));

useAuthStore.subscribe((next, previous) => {
  if (!sameMetaSession(next, previous)) useCliLoginFlowStore.setState(useCliLoginFlowStore.getInitialState());
});

export function setCliLoginCodeDraft(v: string): void {
  useCliLoginFlowStore.setState({ codeDraft: v });
}

export function clearCliAccountError(): void {
  useCliLoginFlowStore.setState({ error: null });
}

/** flow 指向的账号视图（从当前 meta 查）；账号没了（别处删掉）⇒ null。 */
export function cliLoginFlowAccount(flow: CliLoginFlow | null, meta: CliAccountsMeta | null | undefined): CliAccountView | null {
  if (!flow || !meta) return null;
  return cliAccountGroup(meta, flow.provider)?.accounts.find((a) => a.id === flow.id) ?? null;
}

/** 有没有还在跑的登录会话（host 据此每 2s 轻轮询 cliAccounts）。 */
export function cliLoginActive(meta: CliAccountsMeta | null | undefined): boolean {
  if (!meta) return false;
  return cliAccountRows(meta).some(({ account: a }) => a.login && a.login.status !== "success" && a.login.status !== "failed");
}

/** 单个注册表动作：busy/error 进 store，应答 meta 由 mutateCliAccounts 落 auth store。 */
export async function runCliAccountAction(mutation: CliAccountMutation): Promise<{ ok: boolean; error?: string; addedId?: string }> {
  const sameSession = metaSessionGuard();
  useCliLoginFlowStore.setState({ busy: true, error: null });
  const out = await mutateCliAccounts(mutation);
  if (!sameSession()) return { ok: false };
  useCliLoginFlowStore.setState({ busy: false, error: out.ok ? null : (out.error ?? "") });
  return out;
}

/** Add = 建草稿账号 + 立刻对它起登录会话 + 打开居中引导。旧服务端应答没有 addedId ⇒
 *  回落旧形态（行直接出现在列表里），不装作开了引导。
 *  **先开模态、再起登录**（review#1(T132) F4）：草稿一落盘就由模态接管——登录请求在传输层失败时，
 *  模态已在屏上显示失败文案、Cancel 能把草稿摘掉；反过来（登录成功才开模态）会留下一条无人
 *  认领的红草稿，而根壳引导卡上什么都看不到、再按 CTA 还会再生一条。 */
export async function beginCliAccountAdd(provider: CliAccountProvider): Promise<void> {
  const sameSession = metaSessionGuard();
  useCliLoginFlowStore.setState({ busy: true, error: null });
  const added = await mutateCliAccounts({ provider, action: "add" });
  if (!sameSession()) return;
  if (!added.ok) {
    useCliLoginFlowStore.setState({ busy: false, error: added.error ?? "" });
    return;
  }
  if (added.addedId) {
    useCliLoginFlowStore.setState({ codeDraft: "", flow: { provider, id: added.addedId, mode: "add" } });
    const login = await mutateCliAccounts({ provider, action: "login", id: added.addedId });
    if (!sameSession()) return;
    if (!login.ok) useCliLoginFlowStore.setState({ error: login.error ?? "" });
  }
  useCliLoginFlowStore.setState({ busy: false });
}

/** Sign in = 对既有账号起登录会话 + 打开居中引导。 */
export function beginCliAccountSignin(provider: CliAccountProvider, account: { id: string }): void {
  useCliLoginFlowStore.setState({ codeDraft: "", flow: { provider, id: account.id, mode: "signin" } });
  void runCliAccountAction({ provider, action: "login", id: account.id });
}

/**
 * 引导卡的 CTA 入口（Meng 2026-08-27）：注册表里已有**未登录**的账号（租户机永远 seed
 * `primary`）就直接对它 Sign in —— 从前这里无条件走 add，租户绑第一个号就凭空多出一条
 * "Account 1 · Not signed in" 僵尸行（而且 seed 的 primary 才是 active，登进新号还得再切）。
 * 只有名单里一个空位都没有（全部已登录）才真正 add 新号。
 */
export async function beginCliAccountSetup(provider: CliAccountProvider): Promise<void> {
  const meta = useAuthStore.getState().meta?.cliAccounts;
  const empty = (cliAccountGroup(meta, provider)?.accounts ?? []).find((a) => !cliAccountSignedIn(a));
  if (empty) {
    beginCliAccountSignin(provider, empty);
    return;
  }
  await beginCliAccountAdd(provider);
}

/** 授权码回贴（claude 与 gemini）。 */
export function submitCliLoginCode(code: string): void {
  const { flow } = useCliLoginFlowStore.getState();
  if (!flow) return;
  useCliLoginFlowStore.setState({ codeDraft: "" });
  void runCliAccountAction({ provider: flow.provider, action: "login_code", id: flow.id, code });
}

/** 引导收场：杀登录会话；add 草稿没登录成就从注册表摘掉（列表只收登录成功的账号）。 */
export async function closeCliLoginFlow(): Promise<void> {
  const { flow } = useCliLoginFlowStore.getState();
  if (!flow) return;
  const account = cliLoginFlowAccount(flow, useAuthStore.getState().meta?.cliAccounts);
  const sameSession = metaSessionGuard();
  const done = !!account && cliAccountSignedIn(account);
  useCliLoginFlowStore.setState({ flow: null });
  await runCliAccountAction({ provider: flow.provider, action: "login_cancel", id: flow.id });
  if (sameSession() && flow.mode === "add" && account && !done && !account.active) {
    await runCliAccountAction({ provider: flow.provider, action: "remove", id: flow.id });
  }
}

/**
 * meta 变化时对齐 flow（host 的 effect 调）：flow 指向的账号没了 ⇒ 收模态；没有 flow 但服务端
 * 有还在跑的登录会话（刷新/换端回来）⇒ 按 signin 接回。
 */
export function reconcileCliLoginFlow(meta: CliAccountsMeta | null | undefined): void {
  const { flow } = useCliLoginFlowStore.getState();
  if (flow) {
    if (meta && !cliLoginFlowAccount(flow, meta)) useCliLoginFlowStore.setState({ flow: null });
    return;
  }
  if (!meta) return;
  for (const provider of CLI_ACCOUNT_PROVIDERS) {
    const live = cliAccountGroup(meta, provider)?.accounts.find((a) => a.login && a.login.status !== "success" && a.login.status !== "failed");
    if (live) {
      useCliLoginFlowStore.setState({ flow: { provider, id: live.id, mode: "signin" } });
      return;
    }
  }
}

// ── 无账号引导卡的会话内关闭态 ────────────────────────────────────────────────

interface AccountSetupPromptState {
  /** 本次会话内用户点过「稍后」。刷新 / 冷启动归零（web 由 host 从 sessionStorage 回填）。 */
  dismissed: boolean;
}

export const useAccountSetupPromptStore = create<AccountSetupPromptState>(() => ({ dismissed: false }));

export function dismissAccountSetupPrompt(): void {
  useAccountSetupPromptStore.setState({ dismissed: true });
}

export function resetAccountSetupPrompt(): void {
  useAccountSetupPromptStore.setState({ dismissed: false });
}

/**
 * 引导卡此刻该不该显示（两端共用的完整判定）：owner 视角 + 需要设置 + 本会话没关过 +
 * 没有正在进行的登录模态（模态自己就是引导的下一步）。
 * 2026-10-25 · `billing`（meta.aiBilling）：平台额度模式下不弹（没有账号也能跑）；前置选择（平台额度 / 订阅）还没做时也不弹 ——
 * 先选，选了订阅它才接着弹。旧服务端没有这一格 ⇒ 与从前逐字相同。
 */
export function accountSetupPromptVisible(args: {
  meta: CliAccountsMeta | null | undefined;
  isOwner: boolean;
  dismissed: boolean;
  flow: CliLoginFlow | null;
  billing?: AiBillingMeta | null;
}): boolean {
  return args.isOwner && !args.dismissed && !args.flow && !accountPromptSuppressed(args.billing) && cliAccountsNeedSetup(args.meta);
}
