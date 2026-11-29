/**
 * 「对端（或本端绑定的）地址是回环」的唯一判据：`/internal/*` 的第一关（http.ts `isLoopback`）与接入端远程入口上 `local` 的认领
 *（agent-client/server.ts：机器 id `local` 只许回环对端认领，PROTOCOL §3）共用。
 */
export function isLoopbackAddress(addr: string | undefined | null): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}
