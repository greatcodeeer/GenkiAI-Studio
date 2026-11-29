/**
 * 回环 socket 的属主 uid —— 读 `/proc/net/tcp`（与 `tcp6`）：第 2 列本端地址、第 3 列对端地址（小端 hex，127.0.0.1 = 0100007F；tcp6 里 IPv4 映射的
 * ::ffff:127.0.0.1 = 0000000000000000FFFF00000100007F）、第 8 列 uid。只有 Linux 有这张表；读不到 ⇒ null，调用方各自决定怎么办。一处技术、两个用途，
 * 判的都是**一条具体连接**的另一头（`peerUidFromProcNetTcp`），不是谁在听：
 *  · CDP 网关（cloak-gateway.ts）：连进来的回环对端是谁 —— 只是交给 Studio 的提示，不据它拒；
 *  · 预览闸（preview/channel.ts 注入给 gate.ts）：闸连上 dev server 的回环口之后，**接受这条连接**的 socket 是谁的 —— 不是这个预览的单元 ⇒ 断开、一个字节不转
 *   （5-2 复审：从前看的是 LISTEN 行、还缓存 1 s —— dev server 一死、别的单元立刻绑同一个口，那一秒里的请求照样转过去）。
 */
import { readFile } from "node:fs/promises";

/** 回环地址在表里的两种写法：tcp 的 127.0.0.1、tcp6 里 IPv4 映射的 ::ffff:127.0.0.1（双栈监听接受的 IPv4 连接记在 tcp6）。 */
const LOOPBACK = new Set(["0100007F", "0000000000000000FFFF00000100007F"]);

const hexPort = (p: number): string => p.toString(16).toUpperCase().padStart(4, "0");

/** 表的每一行 → [本端地址, 本端端口, 对端地址, 对端端口, uid]（表头与坏行跳过）。 */
function* rows(table: string): Generator<[string, string, string, string, number]> {
  for (const line of table.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8) continue;
    const [la, lp] = f[1]!.split(":");
    const [ra, rp] = f[2]!.split(":");
    const uid = Number(f[7]);
    if (la === undefined || lp === undefined || ra === undefined || rp === undefined || !Number.isInteger(uid)) continue;
    yield [la, lp, ra, rp, uid];
  }
}

/** 回环上「本端 = 127.0.0.1:<localPort>、对端 = 127.0.0.1:<remotePort>」那个 socket 的 uid（一条连接的一头）。找不到 ⇒ null。 */
export function peerUidFromProcNetTcp(table: string, localPort: number, remotePort: number): number | null {
  for (const [la, lp, ra, rp, uid] of rows(table)) if (LOOPBACK.has(la) && lp === hexPort(localPort) && LOOPBACK.has(ra) && rp === hexPort(remotePort)) return uid;
  return null;
}

/** 同上，在 `file` 与 `<file>6` 两张表里找（读得到的那几张）；一张都读不到 / 哪张都没有这一行 ⇒ null。 */
export async function loopbackSocketUid(file: string, localPort: number, remotePort: number): Promise<number | null> {
  for (const f of [file, `${file}6`]) {
    let table: string;
    try {
      table = await readFile(f, "utf8");
    } catch {
      continue; // 这一张没有（没开 IPv6 / 不是 Linux）
    }
    const uid = peerUidFromProcNetTcp(table, localPort, remotePort);
    if (uid !== null) return uid;
  }
  return null;
}
