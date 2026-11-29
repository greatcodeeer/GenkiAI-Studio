/**
 * POSIX shell 单参数引用 —— 把任意字符串包成远端 shell 会原样还原成**一个 argv** 的形式。
 *
 * 为什么需要它：`ssh <host> <cmd...>` 里 ssh 会把剩余参数**用空格拼成一条字符串**交给远端
 * login shell 解析。所以「本地用 argv 数组传」并不豁免引号问题 —— 远端照样按空格分词。
 * 路径里一个空格（`/Applications/MATLAB R2026a.app`）就会被拆成两个词，配置里的引号或
 * `;`/`$`/反引号更会被当成 shell 语法。
 *
 * 实现是标准的单引号法：单引号内除 `'` 外一切都是字面量，`'` 本身用 `'\''`（闭合→转义单引号→重开）。
 *
 * 抽到这里而不是留在 `preview/device/xcode-host.ts`：那边原本是唯一实现（注释里已写着"改
 * 语义时必须同步"），review #3 之后 MATLAB MCP 的命令拼装成为第三个消费者，而 `config.ts`
 * 属于底层、不该反向 import `preview/device/` 上层模块。放在无依赖的顶层小文件，三方共用一份。
 */
export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
