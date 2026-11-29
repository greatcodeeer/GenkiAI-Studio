import net from "node:net";

/**
 * 2026-09-26 · 同端口重复实例的启动闸（chat 席两连「CLI 无法完成此回复」的根因，incident x13be-1 / x13be-2）。
 *
 * 冒烟起的隔离实例随机挑端口，上百个脚本里有多种区间（9700+120、9700+200、9780+100…）盖住了本机生产端口 9800。抽中时：
 *  · （事故当时）启动清扫 `reapOrphanEngines` 在 listen **之前**按 `GENKIAI_STUDIO_PORT` 标签全机扫引擎 —— 生产实例**活着的**引擎
 *    （含正在答话的 chat 席 CLI 与跑冒烟的那条 Bash 本身）被当成「上一进程的遗孤」SIGTERM，死者行只能记 unattributed。
 *    1-3 起那套按端口标签的 ps 扫描已删（会话归接入端，对账按 `proc.list` + `seat_sessions`，agent-client/reconcile.ts）；可重复实例
 *    照样会连上同一个 `agent.sock`、把活实例的会话当成不认识的收掉 —— 这道闸仍是第一道；
 *  · macOS 上 `127.0.0.1:<port>` 还能与生产的 `*:<port>` 并存绑定（SO_REUSEADDR 下特定地址压过通配），冒烟活着那几秒把
 *    本机回环上发往生产的流量劫走（Linux 上同形态直接 EADDRINUSE —— 但清扫已经先杀完了）。
 * 生产与租户重启都走 `pm2 restart genkiai-memory`（先停旧、再起新），正常启动时端口必空；连得上 ⇒ 另有活实例在用这个端口，
 * 本进程是重复的 —— 必须在任何外溢副作用（存活标记、开库迁移、清扫、cron、listen）之前拒绝启动。
 *
 * 通配地址（0.0.0.0 / :: / 空）按回环探；探测超时按「没人」算（不比改动前更严）。
 */
export async function portHeldByLiveListener(port: number, host: string, timeoutMs = 1000): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return false;
  const target = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: target });
    const done = (held: boolean): void => {
      sock.destroy();
      resolve(held);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}
