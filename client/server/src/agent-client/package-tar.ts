/**
 * 4-2 · 取包口的正文（`GET /agent/package`，路由挂在 server.ts 的远程入口上）：把控制机发布树里**发到工作机的那几样**打成一个 tar.gz。
 * 工作机零角色（E17 / D23）：首次开机 user-data 只带控制机地址 + 一枚一次性引导密钥，先从这里取包、装好，再换 token —— 全程不碰 AWS 接口。
 *
 * 成员 = install-agent.sh 认的名单（同一份形状，那边按名单 -T 解、清单外的一个字节不落地）：
 *   client/agent/package.json + `dist/manifest.json` 列的每个文件 + 清单自己   —— 与 publish-tenant-source.mjs 的 readAgentPackage 同一条规则：
 *       **只按清单发**。开发树的 dist/ 里还有 tsc 产物、bin/ 里有类型声明，install-agent.sh 的 exact 验包会把清单外的文件当没签过名的拒掉
 *   client/scripts/host/{install-agent.sh,run-agent.sh}                          —— 工作机的装 / 跑脚本：install-agent.sh 把两份都装到 <GENKIAI_LOCAL_ROOT>，
 *       所以机器上永远有它最后一次装的那份发布的装包脚本（4-4 推送跑的就是它）
 *   client/scripts/host/root/*（除 CLASSIC_ONLY_ROOT_HELPERS）                   —— root 助手：按项目 uid 的布局仍由它们建（D7）。从前它们由主机自己从 S3 产物
 *       复制（实例角色），新形态没有角色 ⇒ 随这个包走：首次开机 root 从装好的发布树里 install 到 /usr/local/sbin，之后每次推送
 *       root 助手 genkiai-agent-root-sync 自己再取一次包、只装 root/*（root 不拿 genkiai-svc 写得了的树当 root 代码）。
 *       genkiai-apply-release 是 Studio 自更新的 root 截（渲染 Studio release 的 cron、重跑 migrate）—— 工作机上没有 Studio，不进包。
 *       它最后调的 genkiai-engine-cli-update（更新引擎 CLI）进包：工作机上由接入端在推送装好之后调（agent `update.ts` `updateEngineClis`）
 *   version.json                                                                  —— 发布树才有（build-release.sh 产物）；开发树没有 ⇒ 不带，install-agent 按接入端包的 sha 起版本名
 * 发布树的根：本文件在 `client/server/dist/agent-client/` ⇒ 往上四级（与 local-agent.ts 的 LOCAL_AGENT_ENTRY 同一条推法：发布树与开发树同形）。
 *
 * 打包用系统 `tar`（GNU / bsdtar 都认 `-C <根> -T -`；可执行位随文件走 —— 清单核的正是它）。进程内每棵发布树只打一次（`agentPackageTarFor`：
 * 取包口与 4-4 的推送共用这一份）。
 *
 * 验的那一边：工作机 install-agent.sh 按清单逐项重算接入端包（类型 / 大小 / 可执行位 / sha256），清单外多一个文件也拒。root 助手与两份脚本**不在**
 * 接入端清单里（清单由 client/agent/scripts/bundle.mjs 打包时生成、只覆盖包内 bin/ dist/ package.json）：此刻它们的完整性只靠「同一条 VPC 私网 +
 * 密钥认证的取包 + gzip 校验」，v1 不上 TLS（威胁模型 S2 写明的剩余）；整包签名是 4-4 的，签名对象就是这个 tar —— 那时它们一并被签。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PACKAGE_LAYOUT } from "@genkiai-studio/shared/agent-protocol";

/** 发布树的根（`client/` 的上一级；母舰 / 开发树 = 仓根）。 */
export const RELEASE_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
/**
 * `client/scripts/host/root/` 里**只属于 classic 形态**的助手（不进发到工作机的包；其余全部进包）：genkiai-apply-release = Studio 自更新的 root 截，
 * 工作机上没有 Studio。判据只此一处 —— relay 的 user-data 与 genkiai-agent-root-sync 装的是「包里有的全部」，不另列名单；`check:host-hardening` ⑫ 对账目录。
 */
export const CLASSIC_ONLY_ROOT_HELPERS = ["genkiai-apply-release"] as const;

export interface AgentPackageTar {
  bytes: Buffer;
  sha256: string;
  /** 发布树 version.json 的 version（开发树没有 ⇒ 接入端包的 sha）。 */
  version: string | null;
  /** tar 里的成员（发布树相对路径；诊断 / 冒烟对拍）。 */
  members: string[];
}

/** tar 的成员名单（纯函数，读盘不打包）：清单驱动的接入端包 + 两份脚本 + root 助手 + 有就带的 version.json。缺件 ⇒ 抛（不打残包）。 */
export function agentPackageMembers(root: string = RELEASE_ROOT): string[] {
  const manifestPath = resolve(root, "client/agent", AGENT_PACKAGE_LAYOUT.manifest);
  if (!existsSync(manifestPath)) throw new Error(`agent package manifest missing: ${manifestPath} (the release was built without the prebuilt agent, 2-7)`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { files?: Array<{ path: string }> };
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error(`agent package manifest lists no files: ${manifestPath}`);
  const agent = [...manifest.files.map((f) => f.path), AGENT_PACKAGE_LAYOUT.manifest].map((p) => `client/agent/${p}`);
  const helpersDir = resolve(root, "client/scripts/host/root");
  const helpers = existsSync(helpersDir)
    ? readdirSync(helpersDir).filter((n) => !n.startsWith(".") && !(CLASSIC_ONLY_ROOT_HELPERS as readonly string[]).includes(n) && statSync(resolve(helpersDir, n)).isFile()).sort().map((n) => `client/scripts/host/root/${n}`)
    : [];
  if (helpers.length === 0) throw new Error(`no root helpers under ${helpersDir}`);
  const scripts = ["client/scripts/host/install-agent.sh", "client/scripts/host/run-agent.sh"];
  const version = existsSync(resolve(root, "version.json")) ? ["version.json"] : [];
  const members = [...new Set([...agent, ...scripts, ...helpers, ...version])];
  const missing = members.filter((m) => !existsSync(resolve(root, m)));
  if (missing.length) throw new Error(`agent package members missing in the release tree ${root}: ${missing.join(", ")}`);
  return members;
}

function versionOf(root: string): string | null {
  try {
    const v = JSON.parse(readFileSync(resolve(root, "version.json"), "utf8")) as { version?: unknown };
    if (typeof v.version === "string" && v.version) return v.version;
  } catch {
    /* 开发树：没有 version.json */
  }
  try {
    const a = JSON.parse(readFileSync(resolve(root, "client/agent", AGENT_PACKAGE_LAYOUT.version), "utf8")) as { sha?: unknown };
    return typeof a.sha === "string" && a.sha ? `agent-${a.sha}` : null;
  } catch {
    return null;
  }
}

/**
 * 进程内每棵发布树只打一次、留在内存（几 MiB；发布树在本进程生命期内不变：换发布目录 = 重启槽位）；打失败 ⇒ 忘掉、下次再打。
 * 取包口（server.ts `GET /agent/package`）与推送（agent-update.ts）同一份 —— 同一份发布不打两遍。
 */
const memo = new Map<string, Promise<AgentPackageTar>>();
export function agentPackageTarFor(root: string = RELEASE_ROOT): Promise<AgentPackageTar> {
  const key = resolve(root);
  let tar = memo.get(key);
  if (!tar) {
    tar = buildAgentPackageTar(key);
    memo.set(key, tar);
    tar.catch(() => memo.delete(key));
  }
  return tar;
}

/** 打包（系统 tar，成员经 stdin `-T -`）。root 缺件 ⇒ 拒。每次都打；进程内只打一次走 `agentPackageTarFor`。 */
export function buildAgentPackageTar(root: string = RELEASE_ROOT): Promise<AgentPackageTar> {
  const members = agentPackageMembers(root);
  return new Promise((res, rej) => {
    const child = execFile(
      "tar",
      ["-czf", "-", "-C", root, "-T", "-"],
      // COPYFILE_DISABLE：macOS 的 bsdtar 不把 AppleDouble（._*）塞进包
      { encoding: "buffer", maxBuffer: 64 << 20, env: { ...process.env, COPYFILE_DISABLE: "1" } },
      (err, stdout, stderr) => {
        if (err) return rej(new Error(`tar failed: ${String(stderr ?? "").trim().slice(0, 300) || err.message}`));
        const bytes = stdout as unknown as Buffer;
        res({ bytes, sha256: createHash("sha256").update(bytes).digest("hex"), version: versionOf(root), members });
      },
    );
    child.stdin?.end(members.join("\n") + "\n");
  });
}
