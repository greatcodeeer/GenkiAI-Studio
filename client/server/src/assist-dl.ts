/**
 * 2026-10-30 自节点 · 远程协助二进制的自托管下载口 `GET /dl/<名>`（research/self-node-docker-plan-2026-10-30.md §2.2「远程协助二进制」）。
 *
 * 现网由 relay 在基域发（relay `assist.ts`）；自节点没有 relay，Studio 自己从 `cfg.assistDir`（镜像构建期交叉编译的
 * genkiai-assist-<os>-<arch>[.exe] 与 .sha256，`STUDIO_ASSIST_DIR`）发同一组文件。公开、不要登录；名字只认 `ASSIST_BINARIES` 里的那几个与
 * 它们的 `.sha256`（白名单 ⇒ 没有路径拼接可穷举），其余 404；没配 assistDir / 文件不在 ⇒ 404。GET / HEAD；二进制 `application/octet-stream`、
 * 校验和 `text/plain`；`cache-control: public, max-age=300`（镜像换了名字不变，别让浏览器 / curl 缓过一代）。
 * 2026-10-30 自节点 review ·
 *   - 没配 assistDir ⇒ 这里直接答 404（从前回 false，落到后面的 SPA 兜底：`/dl/x` 拿到 200 + index.html）；
 *   - 每个回包带 `access-control-allow-origin: *`（relay `assist.ts` 同：弹层跨源取 `.sha256`）；
 *   - 流用 `pipeline`：对端中途断开 ⇒ 读流被销毁、fd 关掉（从前 `pipe` 不管，断一次漏一个 fd），断开落 debug；
 *   - 读的长度钉在 stat 那一刻（`end: size - 1`，同 relay），文件被就地追加也不多发；坏的 `%` 编码 ⇒ 404 不抛。
 * 路由由 http.ts 在登录闸之前挂（`handleAssistDownload`），返回 true = 这一发已答。
 */
import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pipeline } from "node:stream";
import type { StudioConfig } from "./config.js";
import { createLogger } from "./log.js";
import { ASSIST_BINARIES } from "./remote-assist/manager.js";

const log = createLogger("assist-dl");

/** 本模块只读的那一样（http.ts 的 HttpDeps 是它的超集；冒烟传最小对象）。 */
export interface AssistDownloadDeps {
  cfg: Pick<StudioConfig, "assistDir">;
}

const BINARY_NAMES: ReadonlySet<string> = new Set(Object.values(ASSIST_BINARIES));
/** 可下载的名字：五个二进制 + 各自的 `.sha256`。 */
export const ASSIST_DOWNLOAD_NAMES: ReadonlySet<string> = new Set([...BINARY_NAMES, ...[...BINARY_NAMES].map((n) => `${n}.sha256`)]);

const CORS = { "access-control-allow-origin": "*" } as const;

function notFound(res: ServerResponse): true {
  // 404 不让边缘缓存（还没装二进制时的 404 不该粘住）；跨源也读得到状态码
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...CORS }).end("not found");
  return true;
}

export async function handleAssistDownload(deps: AssistDownloadDeps, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  if (!path.startsWith("/dl/")) return false;
  const dir = deps.cfg.assistDir;
  if (!dir) return notFound(res); // 没配 ⇒ 这里就答 404，不落到 SPA 兜底
  let name: string;
  try {
    name = decodeURIComponent(path.slice("/dl/".length));
  } catch {
    return notFound(res); // 坏的 % 编码
  }
  if (!ASSIST_DOWNLOAD_NAMES.has(name)) return notFound(res);
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store", ...CORS }).end();
    return true;
  }
  const file = resolve(dir, name);
  let size: number;
  try {
    const st = statSync(file);
    if (!st.isFile()) throw new Error("not a file");
    size = st.size;
  } catch (err) {
    log.warn("assist binary missing", { name, err: err instanceof Error ? err.message : String(err) });
    return notFound(res);
  }
  const headers = {
    "content-type": name.endsWith(".sha256") ? "text/plain; charset=utf-8" : "application/octet-stream",
    "content-length": String(size),
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    ...CORS,
  };
  if (req.method === "HEAD" || size === 0) {
    res.writeHead(200, headers).end();
    return true;
  }
  res.writeHead(200, headers);
  // 对端先走 ⇒ pipeline 销毁读流（关 fd）并以 ERR_STREAM_PREMATURE_CLOSE 回调；读错 ⇒ 同样销毁 res
  pipeline(createReadStream(file, { start: 0, end: size - 1 }), res, (err) => {
    if (!err) return;
    if ((err as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE") log.debug("assist download aborted by client", { name });
    else log.warn("assist binary stream failed", { name, err: err.message });
  });
  return true;
}
