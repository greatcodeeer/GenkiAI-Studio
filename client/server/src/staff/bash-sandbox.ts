/**
 * 席位本机 Bash 的形态判定。
 *
 * **2026-09-09 Ethan 拍板：员工席位的沙箱整体解除**（原话「一并解除员工的沙箱限制」，范围含三个租户 Space、
 * 也含语音 `delegate` 那条只读查询流）。此前无工具链主机时，席位的 Bash 跑在 Claude Code 的 OS 沙箱里
 * （darwin Seatbelt / linux bubblewrap+socat+AppArmor），沙箱段还带着 denyRead 名单（平台 data、studio.db、
 * 其他席位目录、uploads 全区、`~/.ssh` / `~/.aws` / `~/.claude` 等凭据目录）与一串命令前缀 deny
 * （sudo / su / doas / pm2 / systemctl / service / chmod / chown / kill 族）。现在这些全部不生成 ——
 * 席位的 Bash 以**席位用户身份裸跑**，围栏只剩 OS 权限本身。
 *
 * 于是这里不再需要探测主机有没有 bwrap / Seatbelt（`bashSandboxAvailable` 与 `STUDIO_STAFF_BASH_SANDBOX`
 * 一并退役）：**配了工具链主机 ⇒ `toolchain`；否则 ⇒ `full`。**
 *
 * **2026-09-23 Ethan「给 assistant 的权限是不是太低了」：两态的 ACL 相同（Bash 整类 allow）。** 此前 toolchain 态只放 ssh 前缀 +
 * 浏览器 CLI、本机 Bash 整个没有 —— 主站配着 walle，会计席连 sqlite3 都跑不了、只能让主人代跑再贴输出，比无主机的租户 Space 还窄。
 * 现在形态只影响提示词：toolchain 态告诉席位 Xcode 构建 / 模拟器这类重活用 `ssh <host>` 去工具链主机跑，本机 shell 照样全量。
 */

/** 席位 shell 两态：有工具链主机（本机 Bash 全量 + 重活走 ssh <host>）/ 全量无沙箱 Bash。ACL 两态相同，差别只在提示词。 */
export type StaffShellMode = "toolchain" | "full";

/** 席位 shell 形态：有工具链主机 ⇒ toolchain（只改提示词口径与 ssh 留痕）；没有 ⇒ full。 */
export function staffShellMode(toolchainHost: string | null): StaffShellMode {
  return toolchainHost ? "toolchain" : "full";
}
