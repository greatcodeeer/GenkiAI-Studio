/**
 * internal-url — `GENKIAI_INTERNAL_ASK_URL` 两种形态的唯一客户端解析器（W3）。
 *
 * 服务端的唯一拼装点是 config.ts `internalAskUrlFor()`，两种形态：
 *   - `http://127.0.0.1:<port>`   local/tcp（现行缺省，行为与从前逐字一致）
 *   - `unix:<absolute sock path>` pool 形态：宿主 `/internal/*` 专用 unix socket，
 *     挂进租户容器后回连不再依赖 loopback 网络（容器 IP 过不了 loopback 判据）。
 *
 * 四个回连客户端（ask-user-server / genkiai-cron / genkiai-web / genkiai-sim）与 mock-cli
 * 全部经由这里取 node:http 的 request options —— 各自解析必然漂开。
 * 注意：unix 形态**不能**用 `new URL(path, base)` 相对解析（`unix:` 是 opaque scheme，
 * 相对解析会把 sock 路径整个吃掉），所以这里直接收 path 字符串。
 */

/** `http.request` 的目标段 options：tcp → {hostname, port}；unix → {socketPath}。 */
export function internalRequestOptions(base, path) {
  if (typeof base !== "string" || base.length === 0) throw new Error("internal ask base URL is empty");
  if (base.startsWith("unix:")) {
    const socketPath = base.slice("unix:".length);
    if (!socketPath.startsWith("/")) throw new Error(`bad unix internal ask URL (need absolute path): ${base}`);
    return { socketPath, path };
  }
  const u = new URL(path, base);
  return { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}` };
}

/**
 * 2-1 · 席位会话 token 的请求头：Studio 起这个席位会话时铸（绑定机器 + 项目 / Assistant + 会话）、经 env `GENKIAI_SEAT_TOKEN` 交下来；
 * 每个 `/internal/*` 回调都带上 —— 没有它 Studio 回 401，拿别的项目的去调 ⇒ 403。不在席位里（人手在终端里敲）⇒ 空对象。
 * 只有这一个拼法：七个回连客户端都经这里（与上面的 URL 解析同一条纪律）。
 */
export function seatTokenHeaders(env = process.env) {
  const token = env.GENKIAI_SEAT_TOKEN;
  return typeof token === "string" && token ? { "x-genkiai-seat-token": token } : {};
}

/**
 * 2026-10-13 · Assistant 席（`GENKIAI_STAFF_SEAT=1`）调 genkiai-web / genkiai-remote：seatKey（`GENKIAI_STAFF_KEY`）放请求头 `x-genkiai-staff-key`，
 * Studio 凭它认本席活轮与本轮发起人（http.ts `admitAssistantProjectCall`）。项目席 / 人手在终端里敲 ⇒ 空对象。
 */
export function staffSeatHeaders(env = process.env) {
  const key = env.GENKIAI_STAFF_KEY;
  return env.GENKIAI_STAFF_SEAT === "1" && typeof key === "string" && key ? { "x-genkiai-staff-key": key } : {};
}

/**
 * `--project <id>`（`--` 之前任意位置）：Assistant 席没有自己的项目，用它点名一个看得见的项目；项目席不用给。
 * 返回 `{ project, argv }`：`argv` 是去掉这一对之后的参数（`--` 之后原样）。缺值 ⇒ `project` 为 ""（调用方报错）。
 */
export function takeProjectFlag(argv) {
  const out = [];
  let project = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (argv[i] === "--project") {
      const v = argv[i + 1];
      project = v === undefined || v.startsWith("-") ? "" : v;
      if (project) i++;
      continue;
    }
    out.push(argv[i]);
  }
  return { project, argv: out };
}

/** 报错文案里的可读目标（别把整个 options 序列化进错误信息）。 */
export function internalTargetLabel(base) {
  return base.startsWith("unix:") ? base : base.replace(/\/+$/, "");
}
