/**
 * 成员的插件（Mail、iPhone）在服务端共用的几样：谁还算成员、iPhone 插件房间活不活、一位成员的 `PluginsInfo` 怎么拼、开机迁移。
 *
 * 插件属于成员，不属于某一只 Assistant：
 * - **Mail**：成员自己的邮箱（`staff/mail.ts`），经 `POST /api/plugins/mail` 开；开了地址就定下，`DELETE` 一律 409 `mailbox_fixed`（离开 Space 时由服务端释放）。
 * - **iPhone**：成员自己的一条远程连接，房间 id `iphone:<userId>`（shared `iphoneRoomOf`），存储与路由都把它当项目 id 用（`remote-assist/`）。
 *   人这一侧只有这位成员本人碰得到；席位这一侧，他每一只从没共享过的 Assistant 在他亲手发消息起的轮里都能用（http.ts `admitIphoneSeat`）。
 *
 * 客户端拿到的是每个人自己的那一份 `PluginsInfo`（`auth.ok.plugins` 与 `plugins` 帧，ws-hub `broadcastPlugins`），只从 `pluginsFor` 这一处拼。
 */
import type { IphonePluginHost, MailboxInfo, PluginsInfo, RemoteHostInfo } from "@genkiai-studio/shared/types";
import { iphoneRoomOf, parseIphoneRoom } from "@genkiai-studio/shared/staff";
import type { StudioDb } from "./db.js";
import { isDemoUser } from "./demo-user.js";
import { createLogger } from "./log.js";
import { isRetiredRemoteRoom } from "./remote-assist/host-table.js";

const log = createLogger("plugins");

type MemberDb = Pick<StudioDb, "getUserById" | "teamsOfUser">;

/** 这个人还是不是这台 Studio 的成员：Space 所有者，或至少在一个 team 里（被移出最后一个 team、被删掉 = 离开了）。邮箱的释放与 iPhone 连接的收回同一个判据。 */
export function isStudioMember(db: MemberDb, userId: string): boolean {
  const user = db.getUserById(userId);
  return !!user && (user.role === "owner" || db.teamsOfUser(userId).length > 0);
}

/** iPhone 插件房间（`iphone:<userId>`）此刻活着吗：这个人还在、还是成员、不是演示账号。不是这种房间 id ⇒ false。 */
export function iphoneRoomAlive(db: MemberDb, room: string): boolean {
  const userId = parseIphoneRoom(room);
  if (!userId) return false;
  return !isDemoUser(db.getUserById(userId)) && isStudioMember(db, userId);
}

/** 插件房间的主机表（至多一台）→ 插件列表上那台主机的状态与名字。在等主人决定的排在在线 / 离线之前：那是要他动手的事。 */
export function iphonePluginHostOf(hosts: readonly RemoteHostInfo[]): { host: IphonePluginHost; hostLabel?: string } {
  const h = hosts[0];
  if (!h) return { host: "none" };
  const hostLabel = h.label || h.name;
  const host: IphonePluginHost = h.pending ? "pending" : h.awaiting ? "awaiting" : h.online ? "online" : "offline";
  return { host, ...(hostLabel ? { hostLabel } : {}) };
}

export interface PluginsDeps {
  db: MemberDb;
  /** 这个人的邮箱状态；这台 Studio 没有邮件传输 ⇒ null（不列 Mail）。 */
  mailboxOf: (userId: string) => MailboxInfo | null;
  /** 一间插件房间的主机表；这台 Studio 没有远程协助 ⇒ null（不列 iPhone）。 */
  iphoneHostsOf: (room: string) => readonly RemoteHostInfo[] | null;
}

/**
 * 一位成员自己的插件整份。只拼他自己的：邮箱按他的 userId 取，主机按他的房间 id 取，别人的不经这里。
 * 演示账号、已经不在的人、不是成员的人 ⇒ `{}`：不是成员开不了邮箱（`MailService.activate` 拒），他的 iPhone 房间也不活。
 */
export function pluginsFor(deps: PluginsDeps, userId: string): PluginsInfo {
  const user = deps.db.getUserById(userId);
  if (!user || isDemoUser(user) || !isStudioMember(deps.db, userId)) return {};
  const out: PluginsInfo = {};
  const mail = deps.mailboxOf(userId);
  if (mail) out.mail = mail;
  const room = iphoneRoomOf(userId);
  const hosts = iphoneRoomAlive(deps.db, room) ? deps.iphoneHostsOf(room) : null;
  if (hosts) out.iphone = { room, ...iphonePluginHostOf(hosts) };
  return out;
}

/**
 * 成员离开之后（被移出最后一个 team、所在 team 被删、账号被删；与释放邮箱同一个时机）：收回他 iPhone 插件房间里的主机、配对码与永久拒绝表，删掉数据目录。
 * 只收此刻已不是成员的人。房间不活之后这些行本来就在每个入口被拒；收回让连着的主机当场得到 `bye revoked` + 4401、删掉本机的配对。回收了几台。不抛。
 */
export function revokeDepartedIphoneRooms(deps: { db: MemberDb; remote: { revokeRoom(projectId: string): number } | null | undefined }, userIds: readonly string[], reason: string): number {
  if (!deps.remote) return 0;
  let hosts = 0;
  for (const userId of new Set(userIds)) {
    if (isStudioMember(deps.db, userId)) continue;
    try {
      const n = deps.remote.revokeRoom(iphoneRoomOf(userId));
      hosts += n;
      if (n) log.info("iphone plugin connection revoked (member left)", { userId, reason, hosts: n });
    } catch (err) {
      log.warn("iphone plugin connection could not be revoked after the member left", { userId, reason, err: err instanceof Error ? err.message : String(err) });
    }
  }
  return hosts;
}

export interface PluginsMigrationDeps {
  staff: { retireRoleAssistants(): number };
  remote: { purgeRooms(match: (projectId: string) => boolean): { rooms: string[]; hosts: number; codes: number; blocked: number } };
  db: Pick<StudioDb, "kvByPrefix" | "kvDel" | "kvGet" | "kvSet" | "backfillStaffEverShared">;
}

/** 「共享过」已经补记过的记号（补记只跑一次：之后的共享在写名单时当场记）。 */
const EVER_SHARED_BACKFILL_KV = "staff.ever-shared.backfilled";
/** 从前「主人删过 Mail / iPhone Assistant，不再自动建」的记号。那两种 Assistant 没有了，记号也就没用了。 */
const DISMISSED_KV_PREFIXES = ["staff.mail-aide.dismissed.", "staff.iphone-aide.dismissed."] as const;

/**
 * 开机迁移（studio.ts 在 Hub 收连接之前调一次）：把「Mail / iPhone 是两种自动建的 Assistant」留下的东西清掉。
 * 1. 还带着 role 的 Assistant 连同聊天记录删掉（`StaffManager.retireRoleAssistants`）。成员的邮箱按成员存，不动。
 * 2. 属于 `staff:` 房间的远程主机、配对码、永久拒绝表与数据目录收掉：那些连接从前挂在 iPhone Assistant 的房间上，现在的连接在 `iphone:<userId>`。
 *    主机程序下次连上来得到 4401，自己删掉本机的配对。这一步没做成（主机表读不出 / 锁超时）也不要紧：这种房间的行在 manager 的每个入口都被拒
 *    （`isRetiredRemoteRoom`），下次开机再删。
 * 3. 两种 dismissed 记号删掉。
 * 4. 给已有的 Assistant 补记「共享过」（`Staff.everShared`，共享过的用不了主人的 iPhone 插件）：此刻共享着的，以及私人的、
 *    但房间里有主人以外的人写过消息的。一条 SQL 做完，做完记一个 kv 记号，只跑一次。
 * 幂等：每一步做完就找不到要做的东西了，停在哪一步都可以下次开机接着做。一步出错只记日志，不拦开机，也不拦后面的步骤。
 */
export function migrateToPlugins(deps: PluginsMigrationDeps): { assistants: number; hosts: number; codes: number; blocked: number; kvKeys: number; everShared: number } {
  const done = { assistants: 0, hosts: 0, codes: 0, blocked: 0, kvKeys: 0, everShared: 0 };
  const step = (name: string, run: () => void): void => {
    try {
      run();
    } catch (err) {
      log.error("plugins migration step failed; it runs again at the next start", { step: name, err: err instanceof Error ? err.message : String(err) });
    }
  };
  step("role assistants", () => {
    done.assistants = deps.staff.retireRoleAssistants();
  });
  step("staff room connections", () => {
    const purged = deps.remote.purgeRooms(isRetiredRemoteRoom);
    done.hosts = purged.hosts;
    done.codes = purged.codes;
    done.blocked = purged.blocked;
  });
  step("dismissed marks", () => {
    for (const prefix of DISMISSED_KV_PREFIXES) {
      for (const row of deps.db.kvByPrefix(prefix)) {
        deps.db.kvDel(row.key);
        done.kvKeys += 1;
      }
    }
  });
  step("ever shared", () => {
    if (deps.db.kvGet(EVER_SHARED_BACKFILL_KV)) return;
    done.everShared = deps.db.backfillStaffEverShared();
    deps.db.kvSet(EVER_SHARED_BACKFILL_KV, String(Date.now()));
  });
  const changed = Object.values(done).some((n) => n > 0);
  log[changed ? "info" : "debug"]("plugins migration", done);
  return done;
}
