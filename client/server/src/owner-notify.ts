import type { PushTab } from "@genkiai-studio/shared/types";
import type { StudioConfig } from "./config.js";
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";
import type { PushNote } from "./push.js";
import { MAIN_PROJECT_ID } from "./projects.js";
import { redactSecrets } from "@genkiai-studio/shared/redact";

const log = createLogger("owner-notify");

/**
 * T125 · 「推给 Studio 创作者」的唯一出口。
 *
 * 背景：主机级事件（服务重启完成 / 普通启动）此前是
 * genkiai-memory 守护进程直接私信到旧频道 bot（`notifyOwnersOfBoot` / `maybeAutoRestartQa`）。Ethan 2026-08-20 裁定：旧频道 bot 退场，
 * 这些通知直接推给 Studio 创作者本人。守护进程经回环 `/internal/owner-notify` 投进来，
 * 收件人**在这里**解析——邮箱字面量绝不进代码。
 *
 * 收件人口径（两级，都走 space 既有 owner 概念）：
 *  ① `cfg.ownerEmails`（`STUDIO_OWNER_EMAILS`/`STUDIO_OWNER_EMAIL` / secrets 同名键）=
 *     门户开通本 space 时指定的创建者及其别名（T203）。配了、且有人已登录过（users 表里有行）
 *     ⇒ 集合内已注册的那几个人。
 *  ② 没配（直连自用主机的老形态）⇒ 退到 `role === "owner"` 的用户。
 * 两级都落空**不猜人**：如实落日志、返回 `no_owner`，绝不回退旧投递面、也绝不广播给全员。
 */

/** T236 · `qa_restart` 随 genkiai-qa-* 退役；`backup_alert` 是备份脚本（backup-projects / backup-watchdog）的失败告警，从前走旧频道 webhook。 */
/** `memory_alert`（2026-09-11）：记忆服务巡检 —— 某租户 / 主站的记忆图读不了、或记忆服务整个连不上（跨边沿一次 + 恢复一次；`MemoryLivenessWatcher`）。
 *  与 `tenant_offline` 同族：09-09～09-11 三台租户实例挂死三天，系统里没有一处开口，最后是 Space 升级重启才撞出来。绝不降 debug。 */
/** `memory_config_missing`（2026-09-26 · T262）：同一个 watcher，但 detail 是「这个租户没配置」这类**静态配置缺口**（不自愈）——
 *  每租户只推一次、配上了再推一次，不按活性告警随 stacks 抖动反复推。绝不降 debug（没有配对行）。 */
/** `domain_link`（2026-09-17 Ethan 拍板直改 · 共享域）：主人在 Assistant 房批准了「把几个项目链进共享域」/「移出」之后的回执 ——
 *  进程内调用（studio.ts 的 linkProjectsForAssistant / unlinkProjectForAssistant）；`/internal/owner-notify` 的 HTTP 入口白名单**不变**。 */
/** `volume_full`（2026-09-26 · 每 Space 独占数据卷）：挂载点 statfs ≥ 95% 跨边沿一次、回落 90% 以下重置（`VolumeFullWatcher`）——
 *  卷写满时项目 / Assistant / 备份保险库全部写不进去，而 run-gate 只拦新 run、日志里没有别的开口。绝不降 debug（没有配对行）。 */
/** `agent_update`（4-4）：工作机的接入端包落后于这份发布而推不上去（推送失败 / 老接入端要人重装），每台机器、每个目标版本、每种失败码只推一次（`AgentUpdater`；重连不重推）——
 *  没有配对行：推不上去时席位照常在旧接入端上跑，日志里只有 agent-update 的 WARN，人不看 Status 页就不知道工作机停在旧版本（E6「明确提示」）。绝不降 debug。 */
/** `library_custom_review`：启动盘点发现公共根里有来历不明的自定义 skill / MCP（没经 owner / Admin 闸建的存量条目，`library/custom-audit.ts`）——
 *  同一批条目只推一次；配对的只有 library 的一行 WARN，主人不看日志就不知道，所以不降 debug。 */
/** `cron_interrupted`：同一发定时任务连着两次被服务重启打断（到点那一发 + 重启后补的那一次重跑），调度器不再跑第三次（`cron/scheduler.ts`）——
 *  每一发只推一次；配对的只有 cron 的一行 WARN 处置行，主人不看日志就不知道这一发丢了，所以不降 debug。 */
/** `node_update`（2026-11-04 自节点 · 自动更新，`node-auto-update.ts`）：Studio 自己换容器之前推一条（本进程随即被停，没有别的回执），没起成再推一条（每个 sha 一次）——
 *  没有配对行：日志里 `node auto-update starting` 之后进程就没了，owner 不看日志不知道节点刚重启过。绝不降 debug。 */
export type OwnerNoteKind = "service_restart" | "service_boot" | "backup_alert" | "backup_overdue" | "relay_drift" | "tenant_offline" | "memory_alert" | "memory_config_missing" | "domain_link" | "volume_full" | "agent_update" | "library_custom_review" | "cron_interrupted" | "node_update";

/**
 * T181 · **这一类 owner note 在默认通道里有没有配对行** —— 级别的唯一判据：有配对行的才降 debug，其余 info 并带 bodyHead。
 *
 * `relay_drift`（T287）有配对行：推成功后 `relay-drift.ts` 自己打一行 WARN `relay drift notified`（状态 + 三位指纹 + 收件人数），
 * 推送正文只由这些决定。10-04 → 10-05 每次推送 out / err 各一行，26 次 52 行。所以它降 debug，那行 WARN 是唯一的一行。
 *
 * `service_restart` / `service_boot`（T289）**没有配对行**：唯一的发送方是记忆服务的 boot-notice（`src/service/boot-notice.ts`），
 * Studio 自己从不发这两类，`(main) GenkiAI Studio gateway started` 与它们无关。记忆服务在云上专用机，那里的回环
 * `/internal/owner-notify` 到不了 Studio（`src/index.ts`）—— 母舰 Studio 收到这两类，就是本机意外起了一份记忆服务
 * （10-06 00:08:30 JST 主项目预览拉起的 pid 7312），而这一行是 Studio 日志里的全部证据。
 *
 * `backup_alert` 同样**没有任何配对行**（备份脚本经 `/internal/owner-notify` 投进来，Studio 日志里附近一行不打）——
 * 把它降 debug 就是真的把一条运维告警抹掉。所以判据不是"owner note 一律降"，而是**"有配对行的才降"**。
 *
 * 已知、未收：`backup_overdue` / `volume_full` / `tenant_offline` / `memory_alert` / `memory_config_missing` 的 watcher 推成功后
 * 同样各打一行 `… notified` WARN（`backup-overdue.ts`、`volume-watch.ts`、`tenant-offline.ts`、`memory/liveness-watch.ts`），
 * 默认级别下也是一件事两行。它们还不在这个集合里，INFO 行照旧。
 */
const OWNER_NOTE_HAS_PAIRING_LINE: ReadonlySet<OwnerNoteKind> = new Set<OwnerNoteKind>([
  "relay_drift",
]);

/**
 * T259 · 没有配对行的 kind，`owner note pushed` 就是这条告警在 Studio 日志里的**全部**证据 —— 所以它得自带正文头。
 * 09-08 → 09-21 `backup_alert` 每天 08:07 一行 `{kind,recipients,source}`：是同一条告警重复了 14 天、还是 14 个不同故障，
 * 日志答不出（答案只在 Studio 之外的 backup-watchdog.log）。判据与级别同一处：`OWNER_NOTE_HAS_PAIRING_LINE` 之外的都带。
 * 先按行抹凭据（`redactSecrets` 的键值规则吃到行尾，必须在压平换行之前），再压空白，最后才截断 —— 截断在前会把半截 token 留在规则够不着的地方。
 */
export const OWNER_NOTE_BODY_HEAD_CHARS = 160;
export function ownerNoteBodyHead(body: string): string {
  return [...redactSecrets(body).replace(/\s+/g, " ").trim()].slice(0, OWNER_NOTE_BODY_HEAD_CHARS).join("");
}

export interface OwnerNote {
  /** 归因用（日志/冒烟断言）；不进推送文案。 */
  kind: OwnerNoteKind;
  /** 推送正文。文案由调用方（守护进程）拟——它才知道 pid / QA 进程名 / 失败尾巴。 */
  body: string;
  tab?: PushTab;
}

export interface OwnerNoteResult {
  ok: boolean;
  /** 实际被投递的创作者用户数（0 = 没解析出人）。 */
  recipients: number;
  /** 收件人来源，便于线上排障分辨「指定管理员」与「首登 owner」两条路。 */
  source: "designated" | "role" | "none";
  reason?: "no_owner";
}

export interface OwnerNotifyDeps {
  cfg: Pick<StudioConfig, "ownerEmails">;
  db: Pick<StudioDb, "getUserByEmail" | "listUsers">;
  /** 推送落在主项目上下文里（点开=主项目）。回 null = 这台没有主项目（租户 Space / 自节点）⇒ 推送不带项目 id，点开只进 App、不导航。 */
  mainProjectId?: () => string | null;
  notifyUsers: (userIds: readonly string[], projectId: string, note: PushNote) => void;
}

/** 创作者用户 id（纯函数面，冒烟直接驱动）。`quiet`：轮询路径用（额度提醒的待推档每 60s 问一次），它有自己按档限频的「没有接收端」WARN，这里再喊就是每分钟一条。 */
export function resolveOwnerUserIds(
  cfg: Pick<StudioConfig, "ownerEmails">,
  db: Pick<StudioDb, "getUserByEmail" | "listUsers">,
  opts?: { quiet?: boolean },
): { ids: string[]; source: "designated" | "role" | "none" } {
  const designated = [...new Set(cfg.ownerEmails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (designated.length) {
    // T203 · 集合内**已注册**的账号都算指定管理员（主邮箱与别名是两个独立 user 行，都收）。
    const users = designated.map((e) => db.getUserByEmail(e)).filter((u) => !!u);
    if (users.length) return { ids: users.map((u) => u!.id), source: "designated" };
    // 指定了创建者但一个都还没登录过本 space ⇒ 没有设备可推，如实说，不偷偷广播给别人。
    if (!opts?.quiet) log.warn("designated owners have no accounts in this space yet", { emails: designated });
    return { ids: [], source: "none" };
  }
  const owners = db.listUsers().filter((u) => u.role === "owner");
  return owners.length ? { ids: owners.map((u) => u.id), source: "role" } : { ids: [], source: "none" };
}

/**
 * T158 · 「这个人是不是本 Space 的管理者」—— Model configuration 面（`/api/space/models*`；2026-09-24 前是 Space Config 面）的唯一身份判据。
 * 刻意复用上面那套两级解析，**不发明第三套**：配了 `ownerEmails` 就只有集合内的人，没配才退到 role owner。
 * 于是 Zion 上多一个日常管理员（也是 owner）拿不到别人 Space 的配置面，而单机自用形态照常。
 */
export function isSpaceAdmin(
  user: { id: string },
  cfg: Pick<StudioConfig, "ownerEmails">,
  db: Pick<StudioDb, "getUserByEmail" | "listUsers">,
): boolean {
  return resolveOwnerUserIds(cfg, db).ids.includes(user.id);
}

export function createOwnerNotifier(deps: OwnerNotifyDeps): (note: OwnerNote) => OwnerNoteResult {
  return (note) => {
    const { ids, source } = resolveOwnerUserIds(deps.cfg, deps.db);
    if (ids.length === 0) {
      log.warn("owner note dropped — no creator resolved", { kind: note.kind });
      return { ok: false, recipients: 0, source: "none", reason: "no_owner" };
    }
    // 2026-11-04 review#1 · 没有主项目（租户 Space / 自节点：registry 不端出 genkiai-main）⇒ 空串：两端点开只进 App、不导航
    //（push.ts 载荷 projectId 空 ⇒ iOS routeDeepLink 不导航、web payloadOf 不带 projectId）。从前退到常量 id，点开时导航被拒。
    // 只有没给 mainProjectId 的老调用方（冒烟桩）还退常量。
    const projectId = deps.mainProjectId ? (deps.mainProjectId() ?? "") : MAIN_PROJECT_ID;
    deps.notifyUsers(ids, projectId, { body: note.body, ...(note.tab ? { tab: note.tab } : {}) });
    // T181 · **这是 owner note 唯一的一行**（此前 `http.ts` 的路由层还会再打一条
    // `owner note`，字段是本行的真子集 + 一个 `rid`——实测 18/18 同秒成对，一次调用打两行）。
    // 留本行而不是留 http 那行：`ownerNotify` 还有 `main.ts` 的 `backup_overdue` 调用方，
    // 它压根不经过 http，只有这里覆盖得全。级别按"有没有配对行"定（见上）。
    const paired = OWNER_NOTE_HAS_PAIRING_LINE.has(note.kind);
    (paired ? log.debug : log.info)("owner note pushed", { kind: note.kind, recipients: ids.length, source, ...(paired ? {} : { bodyHead: ownerNoteBodyHead(note.body) }) });
    return { ok: true, recipients: ids.length, source };
  };
}
