/**
 * 远程协助 · HTTP 路由（research/remote-assist-plan-2026-10-12.md §3 / §4.1 / §5）。三组入口，http.ts 各挂一行：
 *
 * 1. **主机面** `/remote-assist/*`（`handleRemoteAssistHost`）：不走登录票、不走同源闸（路径不在 `/api/` 下），relay 对这个前缀免门户身份。
 *    `GET /join/<code>` 配对页（纯文本安装指令，码只看不花）、`POST /enroll`（配对码 → 主机 token）；其余全要 `Authorization: Bearer ra1.…`（含 `POST /leave` 主机自退）：
 *    `POST /jobs/<id>/out?fd=&off=`、`GET /jobs/<id>/files/<name>`、`PUT /jobs/<id>/artifacts/<name>?part=&of=`、`PUT /shots/<id>?part=&of=[&name=]`。
 *    重新接入批准（Ethan 2026-10-13）：enroll 收 `machine{pub}` 与 `boot`（这把密钥被项目永久拒绝过 ⇒ 403 `machine_denied`，码不花）；
 *    jobs / shots 要这台此刻有一条**已接入**的控制连接（只在等批准 / 没连着 ⇒ 409 `host_not_admitted`）；`/leave` 照常。
 * 2. **主人 / 成员面** `/api/projects/:id/remote-assist/*`（`handleRemoteAssistProject`）：进来前已过登录票与项目可见性；成员有 `GET /hosts`（不带输出）与
 *    `POST /code`（创建 = 待接入主机 + 配对码 `{label?, os?, arch?}`、给待接入主机换码 `{hostId}`；Ethan 2026-10-13 组员也能创建），
 *    其余（改备注名 / 删除（`/revoke`）/ 读输出 / 停止 / 截屏 / 取产物 / 收回信任（`/untrust`）/ 永久拒绝表（`GET /blocked`、`POST /unblock`））只给 Space 主人（isSpaceAdmin）
 *    —— Ethan 2026-10-12：看输出与停止只给 owner。一台主机的急停给全体成员，挂在 http.ts 的 `/emergency-stop`（要写聊天系统消息）。
 *    成员的 iPhone 插件房间（`/api/projects/iphone:<userId>/remote-assist/*`，http.ts 只放这位成员本人进来、`isOwner` 恒真）多两条：
 *    `POST /phone {hostId, op}`（手机的检查 / 绑定 / 释放）与 `POST /approval {hostId, key, decision}`（对重新接入请求作答，回与 `GET /hosts` 同形的主机表）；
 *    他的 `GET /hosts` 在主机等他决定时带 `approval {key, text}`。
 *    取产物：只有图片（png / jpeg / gif / webp）、纯文本类与 PDF 走 inline，其余（svg / html / xml …）一律 attachment；非 PDF 的回包都带 CSP `sandbox`
 *    —— 产物内容由主机决定，不许在 Studio 源里当文档执行。
 * 3. **席位面** `/internal/remote/*`（`handleRemoteAssistInternal`）：admitInternal 已验席位 token 与归属（body.projectId），这里再过 turnKey（与 matlab / cron 同一道
 *    `admitInternalCron`）。请求点名的房间先经 `ctx.roomOf` 换成远程协助里实际用的房间 id（Assistant 席点名自己的房 ⇒ 主人的插件房间），之后每个动作只用换出来的那个。席位的请求走接入端回调桥（只转 GET / POST，请求正文 ≤ 8 MiB，回包整帧 base64 ≤ 16 MiB），所以全是 POST JSON，
 *    大文件两头都分片：`file` 每片 ≤ 1 MiB（base64 进 JSON），`get` 每次 ≤ 4 MiB（原始字节回包，`x-genkiai-offset` / `x-genkiai-total-bytes` / `x-genkiai-sha256`）。
 *    `rename {hostId,label}` 让 AI 改备注名（与主人同一道查重；同名重发原样成功，不用 requestId）。
 * 业务拒绝一律 4xx + `{code,message}`（RemoteAssistError），不用 5xx 表达（AUDIT f645a6c5：经 Cloudflare 的 5xx 会被换成品牌页）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { basename } from "node:path";
import { parseIphoneRoom } from "@genkiai-studio/shared/staff";
import { RA_LIMITS, RemoteAssistError, type RemoteAssistManager, type RemoteRunSpec, type RemoteShell } from "./manager.js";
import type { RemoteHostIdentity } from "./host-table.js";

type Body = Record<string, unknown> | null;
type Admission = { ok: true } | { ok: false; status: number; code: string; message: string };

function json(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(raw));
  res.writeHead(status);
  res.end(raw);
}
function text(res: ServerResponse, status: number, body: string): void {
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(body));
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.writeHead(status);
  res.end(body);
}
function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof RemoteAssistError) return json(res, err.status, { code: err.code, message: err.message, ...err.extra });
  throw err;
}
/** 原始字节正文，封顶 `max`（超了 413，不读完）。 */
async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new RemoteAssistError(413, "too_large", `request body is limited to ${max} bytes`);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}
async function readSmallJson(req: IncomingMessage, max = 64 * 1024): Promise<Body> {
  const raw = await readRaw(req, max);
  if (!raw.length) return null;
  try {
    const v = JSON.parse(raw.toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    throw new RemoteAssistError(400, "bad_json", "request body is not JSON");
  }
}
const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** 等锁 / 长轮询的途中这只 Assistant 换了一轮：上一轮的请求不放行。 */
const TURN_CHANGED = { code: "remote_owner_turn", message: "This request was sent in an earlier turn that has ended. Send it again from this turn." };
const int = (v: string | null, dflt: number): number => {
  const n = Number(v);
  return v !== null && v !== "" && Number.isFinite(n) ? Math.floor(n) : dflt;
};
/** 主人取产物时可以 inline 的类型：浏览器只当图片 / 文本 / PDF 显示、不当文档执行的那些。svg / html / xml 不在里面。 */
const INLINE_SAFE: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "text/plain", "text/markdown", "text/csv", "application/json", "application/pdf"]);
/** 产物回包的 CSP：就算被直接打开，也落在不透明源里、不跑脚本（PDF 例外：浏览器自带的阅读器在 sandbox 下打不开）。 */
const ARTIFACT_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";

function streamFile(res: ServerResponse, path: string, type: string, bytes: number, extra: Record<string, string> = {}): void {
  res.writeHead(200, { "content-type": type, "content-length": bytes, "x-content-type-options": "nosniff", "cache-control": "private, no-store", ...extra });
  createReadStream(path).on("error", () => res.destroy()).pipe(res);
}

// ─── 1. 主机面 ─────────────────────────────────────────────────────────

export async function handleRemoteAssistHost(mgr: RemoteAssistManager, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const path = url.pathname;
  const method = req.method ?? "GET";
  try {
    if (path.startsWith("/remote-assist/join/") && method === "GET") {
      const code = decodeURIComponent(path.slice("/remote-assist/join/".length));
      const hit = mgr.peekCode(code);
      if (!hit) return text(res, 404, "This pairing link is not valid any more. Ask the project owner for a new one.\n");
      const issue = mgr.pairPreview(hit.projectId, code, hit.expiresAt);
      return text(
        res,
        200,
        [
          hit.plugin ? `GenkiAI Remote Instance — connect "${hit.projectName}"` : `GenkiAI Remote Instance — join project "${hit.projectName}"`,
          ...(hit.label ? [`This machine will be listed as "${hit.label}".`] : []),
          "",
          "Windows (PowerShell):",
          `  ${issue.commands.windows}`,
          "",
          "Linux (x86_64):",
          `  ${issue.commands.linuxAmd64}`,
          "",
          "Linux (arm64):",
          `  ${issue.commands.linuxArm64}`,
          "",
          "macOS (Apple silicon):",
          `  ${issue.commands.darwinArm64}`,
          "",
          "macOS (Intel):",
          `  ${issue.commands.darwinAmd64}`,
          "",
          `This link expires at ${new Date(hit.expiresAt).toISOString()} and works once.`,
          "The program keeps a console window open while connected; close it to disconnect.",
          "After a restart it starts again by itself: on Windows and macOS when you sign in, on Linux at boot. On Windows, restart.bat in your home folder starts it by hand.",
          "On macOS, allow genkiai-assist under System Settings > Privacy & Security > Screen & System Audio Recording for screenshots, and again after each update.",
          ...(hit.plugin
            ? ["After the machine restarts, its owner allows it to reconnect under Plugins > iPhone in GenkiAI.", "Jobs run as the user who started the program."]
            : ["After the machine restarts, someone in the project allows it to reconnect (a card in the project chat).", "Jobs run as the user who started the program. Only the project owner can see job output and stop jobs."]),
          "",
        ].join("\n"),
      );
    }
    if (path === "/remote-assist/enroll" && method === "POST") {
      const body = await readSmallJson(req);
      const host = (body?.["host"] ?? {}) as Record<string, unknown>;
      const agent = (body?.["agent"] ?? {}) as Record<string, unknown>;
      const r = mgr.enroll(str(body?.["code"]), { name: str(host["hostname"]), os: str(host["os"]), arch: str(host["arch"]), user: str(host["user"]), version: str(agent["version"]) }, { machine: body?.["machine"], boot: body?.["boot"] });
      if (!r.ok) {
        const [status, message] =
          r.code === "host_limit"
            ? [409, `this project already has ${RA_LIMITS.hostsPerProject} hosts`]
            : r.code === "machine_denied"
              ? [403, "this project permanently denied this machine — ask the project owner to unblock it"]
              : r.code === "bad_machine"
                ? [400, "machine.pub must be the base64url Ed25519 public key (32 bytes)"]
                : [404, "unknown or expired pairing code"];
        return json(res, status, { code: r.code, message });
      }
      return json(res, 200, { hostId: r.hostId, token: r.token, label: r.label, project: r.project, limits: { heartbeatMs: RA_LIMITS.heartbeatMs, outChunkBytes: RA_LIMITS.outChunkBytes, artifactPartBytes: RA_LIMITS.artifactPartBytes } });
    }
    const auth = str(req.headers.authorization);
    const identity: RemoteHostIdentity | null = auth.startsWith("Bearer ") ? mgr.identityOf(auth.slice(7).trim()) : null;
    if (!identity) return json(res, 401, { code: "bad_host_token", message: "this host token is not valid (revoked or never issued) — pair again" });
    // 主机自己退出配对（genkiai-assist --leave）：等同主人收回 —— token 作废、名额腾出、在跑的任务记 lost
    if (path === "/remote-assist/leave" && method === "POST") {
      mgr.revoke(identity.projectId, identity.id);
      return json(res, 200, { ok: true });
    }
    const jobM = /^\/remote-assist\/jobs\/([A-Za-z0-9]+)\/(out|files\/([^/]+)|artifacts\/([^/]+))$/.exec(path);
    const shotM = /^\/remote-assist\/shots\/([A-Za-z0-9]+)$/.exec(path);
    // 数据面只给已接入的连接：等批准的那次开机拿同一枚 token 也传不了产物、读不了任务文件
    if (jobM || shotM) mgr.assertAdmitted(identity);
    if (jobM) {
      const jobId = jobM[1]!;
      if (jobM[2] === "out" && method === "POST") {
        const fd = url.searchParams.get("fd") === "2" || url.searchParams.get("fd") === "err" ? "err" : "out";
        const off = int(url.searchParams.get("off"), -1);
        if (off < 0) return json(res, 400, { code: "bad_offset", message: "off must be a byte offset" });
        const body = await readRaw(req, RA_LIMITS.outChunkBytes * 2);
        return json(res, 200, mgr.acceptOut(identity, jobId, fd, off, body));
      }
      if (jobM[3] !== undefined && method === "GET") {
        const name = decodeURIComponent(jobM[3]);
        const file = mgr.fileOf(identity, jobId, name);
        if (!file) return json(res, 404, { code: "no_file", message: "no such file for this job" });
        return streamFile(res, file, "application/octet-stream", statSync(file).size, { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(basename(file))}` });
      }
      if (jobM[4] !== undefined && method === "PUT") {
        const name = decodeURIComponent(jobM[4]);
        const body = await readRaw(req, RA_LIMITS.artifactPartBytes);
        return json(res, 200, mgr.acceptArtifact(identity, jobId, name, int(url.searchParams.get("part"), 0), int(url.searchParams.get("of"), 0), body));
      }
    }
    if (shotM && method === "PUT") {
      const body = await readRaw(req, RA_LIMITS.artifactPartBytes);
      const name = url.searchParams.get("name");
      return json(res, 200, mgr.acceptShot(identity, shotM[1]!, name, int(url.searchParams.get("part"), 0), int(url.searchParams.get("of"), 0), body));
    }
    return json(res, 404, { code: "no_such_route", message: "unknown remote-assist route" });
  } catch (err) {
    return fail(res, err);
  }
}

// ─── 2. 主人 / 成员面 ──────────────────────────────────────────────────

export interface ProjectRouteCtx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** `/api/projects/:id/remote-assist` 之后的部分（`""`、`/hosts`、`/jobs/<id>/log` …）。 */
  sub: string;
  projectId: string;
  user: { id: string; name: string };
  isOwner: boolean;
  readBody: () => Promise<Body>;
  /** 长等待之后（`/phone` 等作业结束、`/jobs/<id>/log` 的长轮询）再认一次人：不再是这间房的主人 ⇒ 抛（调用方的 AuthError），不回结果。缺席 = 不再认。 */
  recheck?: () => void;
}

export async function handleRemoteAssistProject(mgr: RemoteAssistManager, ctx: ProjectRouteCtx): Promise<void> {
  const { req, res, url, sub, projectId } = ctx;
  const method = req.method ?? "GET";
  try {
    // 成员的 iPhone 插件房间（`iphone:<userId>`，http.ts 已只放这位成员本人）才有的两条；项目房没有
    const plugin = parseIphoneRoom(projectId) !== null;
    // 成员拿到的主机表与广播同一份（不带输出）；主人的带 `lastLine`（弹层收到广播后来这里补）。插件房间的主人还看得到等他决定的那份请求（`approval`）
    const hostsReply = (): { hosts: ReturnType<RemoteAssistManager["hostsOf"]>; enabled: boolean; limit: number } => ({
      hosts: mgr.hostsOf(projectId, { withOutput: ctx.isOwner, withApproval: plugin && ctx.isOwner }),
      enabled: mgr.enabled(),
      limit: mgr.limitOf(projectId),
    });
    // 手机的检查 / 绑定 / 释放
    if (sub === "/phone") {
      if (!plugin || method !== "POST") return json(res, 404, { code: "no_such_route", message: "unknown remote-assist route" });
      if (!ctx.isOwner) return json(res, 403, { code: "owner_only", message: "Only the owner of this connection can check the phone" });
      const body = await ctx.readBody();
      const op = body?.["op"];
      if (op !== "check" && op !== "setup" && op !== "release") return json(res, 400, { code: "bad_op", message: "op must be check, setup or release" });
      const result = await mgr.phoneOp(projectId, str(body?.["hostId"]), op);
      ctx.recheck?.();
      return json(res, 200, { result });
    }
    // 对重新接入请求作答（插件房间没有聊天卡）：`key` 是他读主机表时看到的那份请求的，对不上 ⇒ 409 `approval_changed`
    if (sub === "/approval") {
      if (!plugin || method !== "POST") return json(res, 404, { code: "no_such_route", message: "unknown remote-assist route" });
      if (!ctx.isOwner) return json(res, 403, { code: "owner_only", message: "Only the owner of this connection can answer" });
      const body = await ctx.readBody();
      mgr.decideApproval(projectId, str(body?.["hostId"]), body?.["key"], body?.["decision"], ctx.user);
      return json(res, 200, hostsReply());
    }
    if (sub === "/hosts" && method === "GET") return json(res, 200, hostsReply());
    // Ethan 2026-10-13：组员也能 Create（待接入主机 + 配对码）；给待接入主机换码是 Create 的后半段（码 1 h 过期），同一个口、同样给组员
    if (sub === "/code" && method === "POST") {
      const body = await ctx.readBody();
      return json(res, 200, mgr.pair(projectId, `${ctx.user.name} (${ctx.user.id})`, { label: body?.["label"], os: body?.["os"], arch: body?.["arch"], hostId: body?.["hostId"] }));
    }
    if (!ctx.isOwner) return json(res, 403, { code: "owner_only", message: "Only the project owner can rename or delete hosts, read job output, stop jobs, take screenshots, untrust hosts or unblock machines" });
    // 重新接入批准（Ethan 2026-10-13）：收回「Trust this machine」（下次开机又问）、永久拒绝表与解封
    if (sub === "/untrust" && method === "POST") {
      const body = await ctx.readBody();
      return json(res, 200, { ok: true, host: mgr.untrust(projectId, str(body?.["hostId"])) });
    }
    if (sub === "/blocked" && method === "GET") return json(res, 200, { machines: mgr.blockedOf(projectId) });
    if (sub === "/unblock" && method === "POST") {
      const body = await ctx.readBody();
      return json(res, 200, { ok: true, machines: mgr.unblock(projectId, str(body?.["fingerprint"])) });
    }
    if (sub === "/label" && method === "POST") {
      const body = await ctx.readBody();
      return json(res, 200, { ok: true, host: mgr.rename(projectId, str(body?.["hostId"]), body?.["label"] ?? "") });
    }
    if (sub === "/revoke" && method === "POST") {
      const body = await ctx.readBody();
      const hostId = str(body?.["hostId"]);
      if (!mgr.revoke(projectId, hostId)) return json(res, 404, { code: "no_host", message: "that host is not in this project" });
      return json(res, 200, { ok: true, hosts: mgr.hostsOf(projectId, { withOutput: true }) });
    }
    if (sub === "/shot" && method === "POST") {
      const body = await ctx.readBody();
      return json(res, 200, { job: mgr.shot(projectId, str(body?.["hostId"]), { screen: Number(body?.["screen"]) || 0 }) });
    }
    const jobM = /^\/jobs\/([A-Za-z0-9]+)(?:\/(log|signal|artifacts\/([^/]+)))?$/.exec(sub);
    if (jobM) {
      const jobId = jobM[1]!;
      if (jobM[2] === undefined && method === "GET") {
        const job = mgr.jobOf(projectId, jobId);
        return job ? json(res, 200, { job }) : json(res, 404, { code: "no_job", message: "no such job in this project" });
      }
      if (jobM[2] === "log" && method === "GET") {
        const log = await mgr.logOf(projectId, jobId, { out: int(url.searchParams.get("out"), 0), err: int(url.searchParams.get("err"), 0) }, int(url.searchParams.get("wait"), 0));
        // 长轮询可能等了 25 s：等过之后再认一次人（插件房间：他不再是这间房的主人 ⇒ 输出不交出去）
        ctx.recheck?.();
        return json(res, 200, log);
      }
      if (jobM[2] === "signal" && method === "POST") {
        const body = await ctx.readBody();
        return json(res, 200, mgr.signal(projectId, jobId, body?.["kind"] === "kill" ? "kill" : "term"));
      }
      if (jobM[3] !== undefined && method === "GET") {
        const hit = mgr.artifactOf(projectId, jobId, decodeURIComponent(jobM[3]));
        if (!hit) return json(res, 404, { code: "no_artifact", message: "no such artifact" });
        const inline = INLINE_SAFE.has(hit.info.type);
        const pdf = hit.info.type === "application/pdf";
        return streamFile(res, hit.path, hit.info.type, hit.info.bytes, {
          "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(hit.info.name)}`,
          "x-genkiai-sha256": hit.info.sha256,
          ...(pdf ? {} : { "content-security-policy": ARTIFACT_CSP }),
        });
      }
    }
    return json(res, 404, { code: "no_such_route", message: "unknown remote-assist route" });
  } catch (err) {
    return fail(res, err);
  }
}

// ─── 3. 席位面 ─────────────────────────────────────────────────────────

export interface InternalRouteCtx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** `/internal/remote/` 之后的动词。 */
  verb: string;
  /** POST 的 JSON 正文（http.ts 的 readJson，admitInternal 已读过的那一份）；GET ⇒ null。 */
  body: Body;
  /**
   * 请求点名的房间（`body.projectId`）→ 远程协助里实际用的房间 id：项目原样；Assistant 席点名自己的房（`staff:<id>`）⇒ 它主人的 iPhone 插件房间。
   * 认不出（项目不存在、别的写法）⇒ null（404）。只在这一处换，下面每个动作都用换出来的那个。
   */
  roomOf: (named: string) => string | null;
  /** 准入（项目：turnKey 的 admitInternalCron；Assistant 席点名自己的房：http.ts `admitIphoneSeat`）。入参是请求点名的那个房间。 */
  admit: (named: string, turnKey: string | null) => Admission;
  /** 等过之后（`log` 长轮询）再判一次准入：不过 ⇒ 不回输出。缺席 = 不再判。 */
  recheck?: (named: string) => Admission;
  /**
   * 2026-11-24 · 请求方在手机操作锁里的身份（phone-lock.ts）：Assistant 席点名自己的房（= 主人的 iPhone 插件）时 `staff:<id>` 与它的名字。
   * 只有插件房间用锁；项目房间、缺席 ⇒ 不过锁，`phone-*` / `notes` 动词 404。
   */
  party?: { id: string; label: string } | null;
  /**
   * 2026-11-24 · 这一请求此刻所在的轮（Assistant 点名自己的房时 = 它活着的 chat 轮 id；没有 ⇒ null）。等锁 / 长轮询之前记下，等完再比：
   * 换了一轮就不放行 —— 上一轮发出、等到下一轮才轮到的命令不借下一轮的准入。缺席 ⇒ 不比。
   */
  turnOf?: (named: string) => string | null;
}

export async function handleRemoteAssistInternal(mgr: RemoteAssistManager, ctx: InternalRouteCtx): Promise<void> {
  const { req, res, url, verb, body } = ctx;
  const method = req.method ?? "GET";
  try {
    const named = str(body?.["projectId"]);
    const projectId = named ? ctx.roomOf(named) : null;
    if (!projectId) return json(res, 404, { code: "no_project", message: "Project does not exist" });
    const turnKey = str(body?.["turnKey"]) || null;
    const admission = ctx.admit(named, turnKey);
    if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });
    if (verb === "hosts" && method === "POST") return json(res, 200, { hosts: mgr.hostsOf(projectId, { withOutput: true }), enabled: mgr.enabled(), limit: mgr.limitOf(projectId) });
    // 2026-11-24 · 主人 iPhone 插件的手机锁与推送记录：只有 Assistant 席点名自己的房（插件房间）才有
    const party = parseIphoneRoom(projectId) !== null ? (ctx.party ?? null) : null;
    if (verb === "phone-hook-add" || verb === "phone-hook-list" || verb === "phone-hook-remove") {
      if (!party || method !== "POST") return json(res, 404, { code: "no_such_endpoint", message: "notification hooks are only for your owner's iPhone plugin (inside an Assistant, without --project)" });
      const hooks = mgr.phoneHooks;
      if (!hooks || !mgr.phoneNotes) return json(res, 503, { code: "hooks_unavailable", message: "notification hooks are not running on this Studio" });
      const staffId = party.id.slice("staff:".length);
      if (verb === "phone-hook-list") return json(res, 200, { hooks: hooks.list(staffId) });
      if (verb === "phone-hook-remove") {
        const removed = hooks.remove(staffId, str(body?.["id"]));
        return removed ? json(res, 200, { removed: true, hooks: hooks.list(staffId) }) : json(res, 404, { code: "no_hook", message: "this assistant has no hook with that id (see `genkiai-remote phone hook list`)" });
      }
      const owner = parseIphoneRoom(projectId);
      if (!owner) return json(res, 404, { code: "no_project", message: "Project does not exist" });
      try {
        const hook = hooks.add(staffId, projectId, owner, { apps: body?.["apps"], title: body?.["title"], prompt: body?.["prompt"], requestId: body?.["requestId"] }, mgr.phoneNotes.latestSeq(projectId));
        return json(res, 200, { hook, notes: mgr.phoneNotes.view(projectId) });
      } catch (err) {
        const e = err as { status?: number; code?: string; message?: string };
        if (typeof e.status === "number" && typeof e.code === "string") return json(res, e.status, { code: e.code, message: e.message });
        throw err;
      }
    }
    if (verb === "phone-status" || verb === "phone-release" || verb === "notes") {
      if (!party || method !== "POST") return json(res, 404, { code: "no_such_endpoint", message: "the phone lock and the notification records are only for your owner's iPhone plugin (inside an Assistant, without --project)" });
      if (verb === "phone-status") return json(res, 200, { lock: mgr.phoneLocks.view(projectId, party.id), notes: mgr.phoneNotes?.view(projectId) ?? null });
      if (verb === "phone-release") return json(res, 200, { was: mgr.phoneLocks.release(projectId, party.id, "seat"), lock: mgr.phoneLocks.view(projectId, party.id) });
      if (!mgr.phoneNotes) return json(res, 503, { code: "notes_unavailable", message: "notification records are not running on this Studio" });
      const since = body?.["since"] === undefined || body?.["since"] === null ? null : Number.isInteger(body["since"]) && (body["since"] as number) >= 0 ? (body["since"] as number) : -1;
      if (since === -1) return json(res, 400, { code: "bad_since", message: "since must be a whole number (the `next` of the last read)" });
      const turnBefore = ctx.turnOf?.(named) ?? null;
      const r = await mgr.phoneNotes.notesOf(projectId, { since, app: str(body?.["app"]) || null, limit: Number(body?.["limit"]) || undefined, waitMs: Number(body?.["wait"]) || 0, refresh: body?.["refresh"] === true });
      // 长轮询等过：这一轮可能已经结束 / 换了一轮 / 这只 Assistant 被共享了 ⇒ 记录不交出去
      const again = ctx.recheck?.(named);
      if (again && !again.ok) return json(res, again.status, { code: again.code, message: again.message });
      if (ctx.turnOf && ctx.turnOf(named) !== turnBefore) return json(res, 403, TURN_CHANGED);
      return json(res, 200, r);
    }
    if (verb === "file" && method === "POST") {
      const data = str(body?.["data"]);
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return json(res, 400, { code: "bad_data", message: "data must be base64" });
      const sha = str(body?.["sha256"]);
      return json(
        res,
        200,
        mgr.acceptInboxChunk(projectId, { name: str(body?.["name"]), fileId: str(body?.["fileId"]) || null, off: Number.isInteger(body?.["off"]) ? (body!["off"] as number) : -1, data: Buffer.from(data, "base64"), final: body?.["final"] === true, sha256: sha || null, requestId: str(body?.["requestId"]) || null }),
      );
    }
    if (verb === "run" && method === "POST") {
      const files = Array.isArray(body?.["files"]) ? (body!["files"] as unknown[]).map((f) => ({ name: str((f as Record<string, unknown>)?.["name"]), fileId: str((f as Record<string, unknown>)?.["fileId"]) })) : [];
      const shell = str(body?.["shell"]);
      const spec: RemoteRunSpec = {
        title: str(body?.["title"]) || undefined,
        shell: shell ? (shell as RemoteShell) : null, // 不在 SHELLS 里的由 manager 回 400 bad_shell
        script: str(body?.["script"]),
        cwd: str(body?.["cwd"]) || null,
        env: body?.["env"] && typeof body["env"] === "object" ? (body["env"] as Record<string, string>) : {},
        timeoutMs: Number(body?.["timeoutMs"]) || undefined,
        files,
        artifacts: Array.isArray(body?.["artifacts"]) ? (body!["artifacts"] as unknown[]).map(String) : [],
        requestId: str(body?.["requestId"]) || null,
      };
      if (party) {
        // 先验形状（脚本大小、文件与产物个数）再排队：等锁的请求不在内存里攒大正文
        if (!spec.script.trim()) return json(res, 400, { code: "bad_script", message: "script is empty" });
        if (Buffer.byteLength(spec.script) > RA_LIMITS.scriptBytes) return json(res, 413, { code: "script_too_large", message: `script is limited to ${RA_LIMITS.scriptBytes} bytes` });
        if ((spec.files ?? []).length > RA_LIMITS.filesPerJob) return json(res, 400, { code: "too_many_files", message: `at most ${RA_LIMITS.filesPerJob} files per job` });
        if ((spec.artifacts ?? []).length > RA_LIMITS.artifactsPerJob) return json(res, 400, { code: "too_many_artifacts", message: `at most ${RA_LIMITS.artifactsPerJob} artifact patterns` });
        // 插件房间：先拿手机锁（排队至多等 `lockWait` 毫秒，单次请求封顶 25 s；没轮到 ⇒ 409 phone_wait，CLI 接着问、位置不丢）。
        // 同一个 requestId 的重发（第一次已建任务）直接回那个任务，不再排队
        const replay = spec.requestId ? mgr.jobForRequest(projectId, "run", spec.requestId) : null;
        if (replay) return json(res, 200, { job: replay });
        const turnBefore = ctx.turnOf?.(named) ?? null;
        const gate = await mgr.phoneLocks.enter(projectId, party, Number(body?.["lockWait"]) || 0, spec.requestId ?? null);
        if (!gate.ok) return json(res, 409, { code: gate.code, message: gate.message, retry: gate.retry, position: gate.position, lock: gate.lock });
        const again = ctx.recheck?.(named);
        const turnChanged = !!ctx.turnOf && ctx.turnOf(named) !== turnBefore;
        if ((again && !again.ok) || turnChanged) {
          // 等锁期间这一轮没了 / 换了一轮 / 被共享了：刚拿到的锁当场还回去，命令不跑（不借下一轮的准入）
          mgr.phoneLocks.release(projectId, party.id, "turn_gone");
          return again && !again.ok ? json(res, again.status, { code: again.code, message: again.message }) : json(res, 403, TURN_CHANGED);
        }
        const job = mgr.run(projectId, str(body?.["hostId"]), spec);
        mgr.phoneLocks.noteJob(projectId, party.id, job.id);
        return json(res, 200, { job, phoneLock: { waitedMs: gate.waitedMs } });
      }
      return json(res, 200, { job: mgr.run(projectId, str(body?.["hostId"]), spec) });
    }
    if (verb === "rename" && method === "POST") return json(res, 200, { host: mgr.rename(projectId, str(body?.["hostId"]), body?.["label"] ?? "", "seat") });
    if (verb === "shot" && method === "POST") return json(res, 200, { job: mgr.shot(projectId, str(body?.["hostId"]), { screen: Number(body?.["screen"]) || 0, requestId: str(body?.["requestId"]) || null }) });
    if (verb === "signal" && method === "POST") return json(res, 200, mgr.signal(projectId, str(body?.["jobId"]), body?.["kind"] === "kill" ? "kill" : "term", str(body?.["requestId"]) || null));
    if (verb === "log" && method === "POST") {
      const log = await mgr.logOf(projectId, str(body?.["jobId"]), { out: Number(body?.["out"]) || 0, err: Number(body?.["err"]) || 0 }, Number(body?.["wait"]) || 0);
      // 长轮询可能等了 25 s：这期间轮结束了 / 主人不再是发起人 / 这只 Assistant 被共享了 ⇒ 输出不交出去
      const again = ctx.recheck?.(named);
      if (again && !again.ok) return json(res, again.status, { code: again.code, message: again.message });
      return json(res, 200, log);
    }
    if (verb === "get" && method === "POST") {
      const off = body?.["off"] === undefined ? 0 : Number.isInteger(body["off"]) ? (body["off"] as number) : -1;
      const hit = mgr.artifactChunk(projectId, str(body?.["jobId"]), str(body?.["name"]), off, Number(body?.["len"]) || 0);
      if (!hit) return json(res, 404, { code: "no_artifact", message: "no such artifact" });
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": hit.data.length,
        "cache-control": "private, no-store",
        "x-genkiai-sha256": hit.info.sha256,
        "x-genkiai-total-bytes": String(hit.info.bytes),
        "x-genkiai-offset": String(hit.off),
      });
      return void res.end(hit.data);
    }
    return json(res, 404, { code: "no_such_endpoint", message: `unknown remote verb: ${verb}` });
  } catch (err) {
    return fail(res, err);
  }
}
