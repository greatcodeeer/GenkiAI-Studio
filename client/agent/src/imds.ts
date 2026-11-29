/**
 * 公网地址（hello.host.publicIp / machine.info 的 host.publicIp，预览入口链接的主机 —— 3-4：Studio 不再碰 IMDS，只拿接入端报的这一个拼链接）。
 * 来源按序：`GENKIAI_AGENT_PUBLIC_IP`（运维覆盖 / 冒烟）→ EC2 IMDSv2 `public-ipv4` → 拿不到 ⇒ null（母舰不在 EC2 上：800 ms 内连不上）。
 * `GENKIAI_AGENT_PUBLIC_IP=off|none|0`（不分大小写；Docker 自节点 compose 设 off）⇒ 明确不探 IMDS、恒报 null —— 不显式关的话这三个词
 * 也过下面的 DNS 名判据，会被当成主机名拼进预览链接；容器里探 169.254.169.254 还可能打到宿主云的元数据口。
 * 报之前过 shared 的 `isPreviewPublicHost`（点分 IPv4 或 DNS 名 —— 它要拼进给人点的链接；Studio 拼之前按同一份再判一遍）。
 * 只缓存**拿到的**地址（从前 Studio 那一版的 AUDIT 9939cf59 #3：把 null 也缓存会让一次 800 ms 超时把公网预览关到重启）；失败记时刻，
 * 30 秒内不再打 IMDS（每次重连 hello 都问一次，别每次白等），过了再探。实例生命周期内公网 IP 不变。
 */
import { request } from "node:http";
import { isPreviewPublicHost } from "@genkiai-studio/shared/agent-protocol";
import { createLogger } from "./log.js";

const IMDS_HOST = "169.254.169.254";
const TIMEOUT_MS = 800;
const FAILURE_BACKOFF_MS = 30_000;
/** 显式关闭探测的取值（见文件头）。 */
const PUBLIC_IP_OFF_RE = /^(?:off|none|0)$/i;

function imds(method: "GET" | "PUT", path: string, headers: Record<string, string>): Promise<string | null> {
  return new Promise((resolve) => {
    const req = request({ host: IMDS_HOST, port: 80, method, path, headers, timeout: TIMEOUT_MS }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve(res.statusCode === 200 ? body.trim() : null));
      res.on("error", () => resolve(null)); // 正文读到一半被掐（RST）：没有这一句就是进程级异常
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

let cached: string | null = null;
let inflight: Promise<string | null> | null = null;
let lastFailureAt = 0;
/** 「已关闭」那行 debug 只打一次（每次重连 hello 都会问到这里）。 */
let offLogged = false;

export function publicIpFromImds(): Promise<string | null> {
  const override = (process.env["GENKIAI_AGENT_PUBLIC_IP"] ?? "").trim();
  if (PUBLIC_IP_OFF_RE.test(override)) {
    if (!offLogged) {
      offLogged = true;
      // 级别与 config.ts 同一个开关（GENKIAI_AGENT_LOG_LEVEL）；这里只有 debug 一行，非 debug 级别下 createLogger 自己吞掉
      createLogger("imds", process.env["GENKIAI_AGENT_LOG_LEVEL"]?.trim() === "debug" ? "debug" : "info").debug("public ip probe disabled", { env: "GENKIAI_AGENT_PUBLIC_IP" });
    }
    return Promise.resolve(null);
  }
  if (override) return Promise.resolve(isPreviewPublicHost(override) ? override : null);
  if (cached) return Promise.resolve(cached);
  if (inflight) return inflight;
  if (lastFailureAt && Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) return Promise.resolve(null);
  inflight = (async () => {
    try {
      const token = await imds("PUT", "/latest/api/token", { "X-aws-ec2-metadata-token-ttl-seconds": "60" });
      const ip = token ? await imds("GET", "/latest/meta-data/public-ipv4", { "X-aws-ec2-metadata-token": token }) : null;
      if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && isPreviewPublicHost(ip)) {
        cached = ip;
        lastFailureAt = 0;
        return ip;
      }
      lastFailureAt = Date.now();
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** 冒烟用：清掉缓存与退避（生产不调）。 */
export function resetPublicIpCache(): void {
  cached = null;
  inflight = null;
  lastFailureAt = 0;
  offLogged = false;
}
