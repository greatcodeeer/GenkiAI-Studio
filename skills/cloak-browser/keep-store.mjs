// T97 · 显式生命周期声明的持久存储（open --ttl 写、cloak-reaper 读）。
//
// 为什么不能放 /tmp lease 里：TTL 要防的威胁恰恰是「lease 丢了（重启清 /tmp、本地状态被
// 别的进程顶掉）之后 reaper 把明天还要用的浏览器收走」——保留意愿必须活得比 lease 久。
// 存放点：~/.cloak/keep.json（seed → keepUntil epoch ms 的一张小映射表）。
// `CLOAK_KEEP_FILE` 覆盖是**冒烟专用**（姿态同 STUDIO_USAGE_STATE_DIR）：不设则生产路径。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function keepPath() {
  return process.env.CLOAK_KEEP_FILE?.trim() || join(homedir(), ".cloak", "keep.json");
}

export async function readKeepMap() {
  try {
    const parsed = JSON.parse(await readFile(keepPath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeKeepMap(map) {
  const path = keepPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(map, null, 2));
}

/** open --ttl N：过期点 = 调用时刻 + N 秒，一次算定（不随 reaper tick 顺延）。 */
export async function writeKeepUntil(seed, keepUntilMs) {
  const map = await readKeepMap();
  map[seed] = keepUntilMs;
  await writeKeepMap(map);
  return keepUntilMs;
}

/** 显式 close = 完整拆除：保留意愿一并撤销。 */
export async function clearKeep(seed) {
  const map = await readKeepMap();
  if (!(seed in map)) return;
  delete map[seed];
  await writeKeepMap(map);
}

/** 判定核（reaper 每 tick 逐 seed 问它）：keepUntil 是数字且 now 尚未到点 ⇒ 保护。
 *  无条目 / 非数字 / 已过点 ⇒ 不保护（与无 TTL 的现状逐字一致）。纯函数，冒烟直接驱动。 */
export function isKept(map, seed, now = Date.now()) {
  const until = map?.[seed];
  return typeof until === "number" && now < until;
}

/** 顺手清掉过期条目（reaper 周期调用），保持文件不长草。 */
export async function pruneKeepMap(now = Date.now()) {
  const map = await readKeepMap();
  let changed = false;
  for (const [seed, until] of Object.entries(map)) {
    if (typeof until !== "number" || now >= until) {
      delete map[seed];
      changed = true;
    }
  }
  if (changed) await writeKeepMap(map);
  return map;
}
