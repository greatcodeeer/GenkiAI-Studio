/**
 * 5-2 · 租户树里的一个文件 → 控制面临时区里的一份拷贝（用完即删），给**只能在控制面跑**的处理用：会议 / 席位房录音的转写（ffmpeg 切片、上传平台）。
 *
 * 为什么要拷：录音是附件，在工作机的附件分区里（`uploads/<分区>`）；ffmpeg 与平台转写在控制面跑，控制面的盘上没有那个路径（拆分形态下 Studio 的
 * uploadsDir 只是路由用的名字）。从前直接把 Studio 视角的路径交给 `readFile` / ffmpeg —— 拆分形态读不到（或读到控制机盘上同名的东西，威胁模型 S1）。
 * 读只经文件缝（`unitFsFor`：同机形态经本机接入端，同一条路）；大小有界（先 stat，拷的时候再数一遍：文件在拷的过程中长大也截得住）；
 * 落点是本进程 `mkdtemp` 的 0700 目录、文件 0600，`fn` 返回或抛都删；进程被杀留下的由开机的 `sweepStaleControlCopies` 收。
 */
import { createWriteStream } from "node:fs";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isUnitFsAbsent } from "./fs-error.js";
import { unitFsFor } from "./fs.js";

export interface ControlCopyLimit {
  maxBytes: number;
  /** 报错里怎么称呼它（`recording` ⇒ 「recording not found」—— 会议流水线据此判「重来也没用」）。 */
  label: string;
}

const mb = (n: number): string => `${Math.ceil(n / (1024 * 1024))} MB`;

/** 临时目录的名字前缀：建（withControlCopy）与开机清扫（sweepStaleControlCopies）同一个。 */
const COPY_DIR_PREFIX = "genkiai-control-copy-";
/** 早于这个时长的拷贝目录算上一个进程崩掉留下的（一次转写远到不了一小时）。 */
const STALE_COPY_MS = 60 * 60 * 1000;

/**
 * 开机清扫：`withControlCopy` 的 `finally` 在进程被杀 / 崩掉时跑不到，留下的拷贝目录（录音全文）只能在这里收。
 * 只收**本进程属主**的、**普通目录**（lstat：链接不跟）、早于一小时的 —— 同一台机器上别的用户（共享控制机上的其他槽位）的一个不碰。
 * 返回收掉几个；读不了临时区 ⇒ 0（不挡启动）。
 */
export async function sweepStaleControlCopies(now = Date.now()): Promise<number> {
  const uid = process.getuid?.();
  const root = tmpdir();
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  let swept = 0;
  for (const name of names) {
    if (!name.startsWith(COPY_DIR_PREFIX)) continue;
    const dir = join(root, name);
    try {
      const st = await lstat(dir);
      if (!st.isDirectory() || st.uid !== uid || now - st.mtimeMs < STALE_COPY_MS) continue;
      await rm(dir, { recursive: true, force: true });
      swept++;
    } catch {
      /* 竞态消失 / 读不了：下次开机再看 */
    }
  }
  return swept;
}

export async function withControlCopy<T>(studioPath: string, limit: ControlCopyLimit, fn: (localPath: string) => Promise<T>): Promise<T> {
  const src = unitFsFor(studioPath);
  const tooLarge = (size: number): Error => new Error(`the ${limit.label} is too large to process (${mb(size)}; the limit is ${mb(limit.maxBytes)})`);
  let size: number;
  try {
    const st = await src.stat(studioPath);
    if (!st.isFile()) throw new Error(`the ${limit.label} is not a regular file`);
    size = st.size;
  } catch (err) {
    if (isUnitFsAbsent(err)) throw new Error(`${limit.label} not found (${basename(studioPath)})`);
    throw err;
  }
  if (size > limit.maxBytes) throw tooLarge(size);
  const dir = await mkdtemp(join(tmpdir(), COPY_DIR_PREFIX));
  try {
    const local = join(dir, basename(studioPath));
    let seen = 0;
    const bounded = new Transform({
      transform(chunk: Buffer, _enc, done) {
        seen += chunk.length;
        done(seen > limit.maxBytes ? tooLarge(seen) : null, chunk);
      },
    });
    await pipeline(src.readStream(studioPath), bounded, createWriteStream(local, { mode: 0o600, flags: "wx" }));
    return await fn(local);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
