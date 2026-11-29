/**
 * `diag.*` 通道（PROTOCOL §4.9，大纲 3-7）：Studio 的 Status 页拉这台机器上的日志尾巴 —— 某个会话的 stderr、本机的用量日志。
 *
 * - 请求里只有**名字**：会话 `ch`（本机会话表里的那一条）或众所周知的日志名；路径全在这里按本机的事实解析，协议里没有路径 ——
 *   被攻破的控制面借不到「读这台机器上任意一个文件」（威胁模型 S23）。判据两端同一份（`diagTailCall`，Studio 发之前也判过）。
 * - 有界：一次最多 `DIAG_TAIL_MAX_BYTES`（2-5 的那个数）；会话的 stderr 尾巴由 proc 通道留着（与 ack 无关，同一个上限）。
 * - 用量日志的位置是这台机器的配置（`usageLogPathOf`），只读普通文件：FIFO / 设备 / 目录一律拒 —— 读一个 FIFO 会永远挂着。
 * - 只记名字和数量（C10）：日志内容不进接入端自己的日志。
 */
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { LinkError, type FrameLink } from "@genkiai-studio/shared/agent-link";
import { diagTailCall, type DiagTail } from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import type { Logger } from "./log.js";

/** 用量日志的标准位置（夜间 cron `df --output=used -B1` 追加，PROVISION.md / genkiai-host-migrate 的缺省）。 */
export const USAGE_LOG_DEFAULT = "/var/log/genkiai-efs-usage.log";

/**
 * 这台机器的用量日志在哪：`GENKIAI_AGENT_USAGE_LOG` > `STUDIO_EFS_USAGE_LOG`（旧形态 Space 的接入端从 studio.env 起，只有这个旧名 ——
 * 与 `STUDIO_UID_ISOLATION` 同一种过渡）> 标准位置。只接受绝对路径；给了相对路径当没给。
 */
export function usageLogPathOf(env: NodeJS.ProcessEnv): string {
  for (const key of ["GENKIAI_AGENT_USAGE_LOG", "STUDIO_EFS_USAGE_LOG"]) {
    const v = (env[key] ?? "").trim();
    if (v.startsWith("/")) return v;
  }
  return USAGE_LOG_DEFAULT;
}

export interface DiagChannelOptions {
  /** proc 通道：会话 stderr 的尾巴与总长；不认识的 ch ⇒ null。 */
  stderrTail: (ch: string) => { tail: Buffer; total: number } | null;
  /** 缺省 process.env（每次请求现读：运维改了位置不必重启接入端）。 */
  env?: NodeJS.ProcessEnv;
  log: Logger;
}

/** 一段字节的最后 `bytes` 个 → 回执形状。 */
function tailOf(buf: Buffer, size: number, bytes: number): DiagTail {
  const out = buf.subarray(Math.max(0, buf.length - bytes));
  return { data: out.toString("base64"), size, truncated: size > out.length };
}

export class DiagChannel implements Channel {
  readonly prefix = "diag";
  readonly capabilities = ["diag.tail"] as const;

  constructor(private readonly opts: DiagChannelOptions) {}

  async request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    if (t !== "diag.tail") throw new LinkError("EBADFRAME", `no handler for ${t}`);
    const check = diagTailCall(frame["what"], frame["ch"], frame["bytes"]);
    if ("code" in check) {
      link.fail(id, check.code, check.message);
      return;
    }
    const { what, ch, bytes } = check.call;
    if (what === "seat-stderr") {
      const got = this.opts.stderrTail(ch!);
      if (!got) {
        link.fail(id, "ENOENT", "no session with this channel on this machine");
        return;
      }
      link.reply(id, { ...tailOf(got.tail, got.total, bytes) });
    } else {
      link.reply(id, { ...(await this.fileTail(usageLogPathOf(this.opts.env ?? process.env), bytes)) });
    }
    this.opts.log.debug("diag tail served", { what, bytes });
  }

  /** 普通文件的最后 `bytes` 个字节（O_NONBLOCK 打开：万一那里是个 FIFO，open 不挂；fstat 不是普通文件就拒）。 */
  private async fileTail(path: string, bytes: number): Promise<DiagTail> {
    const fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
      throw new LinkError(err.code ?? "EIO", err.code === "ENOENT" ? "the usage log is not present on this machine" : "the usage log cannot be opened");
    });
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new LinkError("EINVAL", "the usage log is not a regular file");
      const want = Math.min(bytes, st.size);
      const buf = Buffer.alloc(want);
      const { bytesRead } = await fh.read(buf, 0, want, st.size - want);
      return tailOf(buf.subarray(0, bytesRead), st.size, bytes);
    } finally {
      await fh.close();
    }
  }
}
