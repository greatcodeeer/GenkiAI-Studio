/**
 * remark-gfm 的安全包装（2026-09-12 直改㉛ · iPad Safari 进 Space「加载一会就黑屏」的根因）。
 *
 * 病灶：`remark-gfm` → `mdast-util-gfm-autolink-literal@2` 的邮箱自动链接是**运行时**构造的
 * `new RegExp("(?<=^|\\s|\\p{P}|\\p{S})…", "gu")`（lookbehind），每渲染一段 markdown 就构造一次；
 * Safari **16.4 之前**没有 RegExp lookbehind ⇒ `SyntaxError: Invalid regular expression: invalid group
 * specifier name`。react-markdown 在 render 里同步跑 unified ⇒ 这一抛发生在**第一条消息渲染**那一刻
 * （项目房 / 席位房快照到达时）——此前 web 没有 ErrorBoundary ⇒ React 卸整棵树 ⇒ `#root` 空 ⇒ 黑屏。
 * 9.7 寸 iPad 能装到的最高系统是 iPadOS 15.8 / 16.7 / 17.7，落在 16.4 之前的那批必炸，本机现代 WebKit 复现不出来。
 *
 * 治法（零新依赖）：进程启动时探一次 lookbehind；不支持的引擎上包一层 remark-gfm——照常注册全部 gfm 扩展，
 * 然后把 autolink-literal 那一个 fromMarkdown 扩展的 `transforms`（唯一含 lookbehind 的路径）清空。
 * 表格 / 删除线 / 任务列表 / 脚注原样；`https://` / `www.` / 邮箱字面量仍由 micromark 语法扩展在分词层识别
 * （那一层不含 lookbehind，enter / exit 处理器保留）。支持 lookbehind 的引擎上行为与直接用 remark-gfm 逐字节相同。
 * 判据按属性名（`enter.literalAutolink`）而不是函数名——压缩后函数名会变。
 */
import remarkGfm, { type Options as GfmOptions } from "remark-gfm";

/** 当前引擎支不支持 RegExp lookbehind（Safari < 16.4 为 false）。 */
export function supportsRegExpLookbehind(): boolean {
  try {
    new RegExp("(?<=a)b");
    return true;
  } catch {
    return false;
  }
}

type FromMarkdownExt = { enter?: Record<string, unknown>; transforms?: unknown[] };
type UnifiedData = { fromMarkdownExtensions?: Array<FromMarkdownExt | FromMarkdownExt[]> };

/**
 * 把 gfm autolink-literal 扩展的 `transforms` 清空；返回清掉的扩展个数（守卫用）。
 * 只认「enter 里有 literalAutolink 且 transforms 非空」的扩展，别的扩展一律不碰。
 */
export function stripAutolinkTransforms(data: UnifiedData): number {
  let stripped = 0;
  const strip = (ext: FromMarkdownExt | undefined) => {
    if (!ext || typeof ext !== "object") return;
    if (!ext.enter || !("literalAutolink" in ext.enter)) return;
    if (!Array.isArray(ext.transforms) || ext.transforms.length === 0) return;
    ext.transforms = [];
    stripped += 1;
  };
  for (const item of data.fromMarkdownExtensions ?? []) {
    if (Array.isArray(item)) item.forEach(strip);
    else strip(item);
  }
  return stripped;
}

/** 按「引擎支不支持 lookbehind」造一个 remark 插件：支持 ⇒ 就是 remark-gfm；不支持 ⇒ remark-gfm 去掉 autolink transform。 */
export function makeRemarkGfmSafe(lookbehindOk: boolean) {
  return function remarkGfmSafe(this: unknown, options?: GfmOptions | null): void {
    (remarkGfm as unknown as (this: unknown, o?: GfmOptions | null) => void).call(this, options);
    if (lookbehindOk) return;
    stripAutolinkTransforms((this as { data: () => UnifiedData }).data());
  };
}

export const REGEXP_LOOKBEHIND_OK = supportsRegExpLookbehind();
/** 消息流 / Library markdown 查看器共用的 remark 插件。 */
export const remarkGfmSafe = makeRemarkGfmSafe(REGEXP_LOOKBEHIND_OK);
