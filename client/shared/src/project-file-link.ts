/**
 * 席位回复里指向项目文件的 Markdown 链接 → 项目内相对路径（2026-10-13 Ethan：Codex 写的「查看反编译结果」点了打不开）。
 *
 * Codex 习惯把产物写成 `[字](/mnt/genkiai-tenant/projects/<名>/out/x.c)` 这样的本机绝对路径（有时带 `:行号` / `#L行号`）。
 * 浏览器把它补成 Studio 自己的网址，iOS 交给系统打开，两端都打不开。客户端用这个函数换成项目内相对路径，
 * 再走 `/api/projects/:id/file?path=`（服务端仍按 realpath 包含校验，绝对路径照旧拒）。
 *
 * 返回 null = 不是项目文件：http(s) / mailto / 别的 scheme、项目根之外的绝对路径、带 `..` 的路径、空路径。
 *
 * 2026-10-15 Ethan（saturn LuciferAI「检查证据」点开报 not in the project）：拆分形态的 Space 里，席位在工作机上 cwd =
 * `/mnt/genkiai-tenant/projects/<名>`，写的链接是这个绝对路径；而客户端拿到的 `project.path` 是控制机侧 `r.path`
 * （`/opt/.../work-machine/projects/<名>`）—— 两者只有尾部 `projects/<名>` 相同，整段前缀对不上。因此剥离项目根时
 * 先试整段前缀（母舰 / 独立：两者相同），对不上再按**项目目录边界**对齐（见 `relativeToProjectRoot`）。
 */
/**
 * 把项目内的**绝对**路径换成项目根下的相对路径。先按整段前缀匹配（母舰 / 独立：席位 cwd == 客户端的 `project.path`）；
 * 对不上再按**项目目录边界**对齐 —— 取 `project.path` 末尾最长的一段连续目录名，在链接里找到同样的连续段（最后一处），
 * 截其之后为相对路径。这样拆分形态的 Space（两路径只共享尾部 `projects/<名>`）里席位写的绝对链接也能落到相对路径。
 * 找不到（项目之外）⇒ null。相对部分里的 `..` 由调用方的分段循环再挡一次，服务端 `/file` 还有 realpath 包含兜底。
 */
function relativeToProjectRoot(absPath: string, projectPath: string): string | null {
  const linkSegs = absPath.split("/").filter((s) => s !== "");
  const rootSegs = projectPath.replace(/\/+$/, "").split("/").filter((s) => s !== "");
  if (!rootSegs.length) return null;
  // 1) 整段前缀精确匹配（母舰 / 独立：席位 cwd == 客户端的 project.path）——席位路径里重复出现项目名时，
  //    精确前缀保证不丢中间目录（`/work/app/vendor/work/app/a.ts` ⇒ `vendor/work/app/a.ts`，不是 `a.ts`）。
  if (linkSegs.length >= rootSegs.length && rootSegs.every((seg, j) => linkSegs[j] === seg)) {
    return linkSegs.slice(rootSegs.length).join("/");
  }
  // 2) 拆分形态回退：按 project.path 末尾的连续目录名在链接里对齐，取**最浅**（最靠前）那处——不论后缀长短，先比位置，
  //    同一位置才取更长的后缀（audit @ a1cb56f7 #4：更深处更长的一段 `work-machine/projects/<名>` 不能压过更早的 `projects/<名>` 边界，
  //    否则丢掉中间目录）；至少要 `父/名` 两段（拆分形态是 `projects/<名>`），不拿单段项目名去配，免得误配到别的项目路径里恰好
  //    同名的一段。找不到 ⇒ null。
  let best: { start: number; k: number } | null = null;
  for (let k = Math.min(rootSegs.length, linkSegs.length); k >= 2; k--) {
    const tail = rootSegs.slice(rootSegs.length - k);
    for (let start = 0; start + tail.length <= linkSegs.length; start++) {
      if (!tail.every((seg, j) => linkSegs[start + j] === seg)) continue;
      if (!best || start < best.start) best = { start, k };
      break;
    }
  }
  return best ? linkSegs.slice(best.start + best.k).join("/") : null;
}

export function projectFileOfLink(href: string, projectPath: string): string | null {
  let p = href.trim();
  if (!p || /^(https?|mailto):/i.test(p)) return null;
  p = p.replace(/^file:\/\/(localhost)?/i, "").replace(/#.*$/, "");
  try {
    p = decodeURIComponent(p);
  } catch {
    // 不是合法的百分号编码 ⇒ 按原文
  }
  // `x.c:12` / `src/a.ts:12:3` 的行号去掉（冒号前要有 `.` 或 `/`，`tel:123` 这类不算），剩下还像 scheme 的不是文件
  p = p.replace(/^(.*[./][^:]*):\d+(?::\d+)?$/, "$1");
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return null;
  if (p.startsWith("/")) {
    const rel = relativeToProjectRoot(p, projectPath);
    if (rel === null) return null;
    p = rel;
  }
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}

/**
 * `file://…` 与「文件名:行号」（`a.ts:7`）两种写法。两端 Markdown 解析器自带的 URL 过滤会提前丢掉它们
 * （react-markdown `defaultUrlTransform` 把 `a.ts` 当成未知 scheme 回 ""，markdown-it `validateLink` 拒 `file:`），
 * 链接到不了 `projectFileOfLink`。解析器先用这个判断放行这两种写法，其余照旧走自带的过滤。
 */
export function isFileLinkForm(href: string): boolean {
  const p = href.trim();
  return /^file:\/\//i.test(p) || /^[^:/?#]*\.[^:/?#]*:\d+(?::\d+)?$/.test(p);
}
