#!/usr/bin/env node
/**
 * 2026-11-04 自节点 · owner 自救：在容器里给一个账号铸一条一次性密码重置链接（owner 忘了密码、又没有别的 owner 能在管理页发链接时用）。
 *
 *   docker compose exec studio node client/server/dist/node-reset-link.js [login]
 *
 * `login` = 那个账号的登录名（用户名或邮箱，2026-11-04 用户名制）。不给 ⇒ 节点只有一个 owner 时取他；有几个 owner 就把登录名列出来，让人指明。直接写运行中的 Studio 同一个库（WAL；busy 等 5 s），
 * 与管理页发的链接同一张表、同一种 token（auth.ts `mintResetToken`），Studio 不用重启；链接 15 分钟过期、用一次即删，打开后由本人设新密码，
 * 这个账号的全部旧会话票当场作废（auth.ts `resetPassword`）。token 只打在这个终端上，不进任何日志。
 * **不走 `openDb`**（review#1 major）：那条路会跑全部启动迁移，其中按活模型目录抹项目 / 席位模型选择的那一步要 studio.ts 先 `initModelConfig`
 * 才安全 —— 这里只开一条裸连接（库文件必须已存在 = Studio 起过），建表用 db.ts 导出的同一份 DDL，读 users、写一行，别的一概不碰。
 * 这不是网络入口：能跑这条命令的人已经能读写 /data 卷里的库，与首启 setup-token 同一信任级别（docker/README.md Deploy 第 6 步）。
 */
import Database from "better-sqlite3";
import { resolve } from "node:path";
import { mintResetToken, RESET_LINK_CLI_TTL_MS } from "./auth.js";
import { PASSWORD_RESET_UPSERT_SQL, PASSWORD_RESETS_DDL } from "./db.js";

const USAGE = "usage: node client/server/dist/node-reset-link.js [username-or-email]";

interface UserRow {
  id: string;
  email: string;
  role: string;
}

function main(argv: readonly string[]): number {
  if (argv.length > 1 || argv[0] === "-h" || argv[0] === "--help") {
    console.error(USAGE);
    return 64;
  }
  if (process.env["STUDIO_PASSWORD_AUTH"] !== "1") {
    console.error("node-reset-link: this Studio does not use password sign-in (STUDIO_PASSWORD_AUTH is not 1); nothing to reset.");
    return 64;
  }
  const publicUrl = (process.env["STUDIO_PUBLIC_URL"] ?? "").trim().replace(/\/+$/, "");
  if (!publicUrl) {
    console.error("node-reset-link: STUDIO_PUBLIC_URL is not set; the link needs the node's public address.");
    return 64;
  }
  const dataDir = (process.env["STUDIO_DATA_DIR"] ?? "").trim() || "/data";
  const dbPath = resolve(dataDir, "studio.db");
  const emailArg = (argv[0] ?? "").trim().toLowerCase();
  let db: Database.Database;
  try {
    // 裸连接：库必须已存在（Studio 至少起过一次，首启 owner 用 setup-token 建）；不跑任何迁移
    db = new Database(dbPath, { fileMustExist: true, timeout: 5000 });
  } catch (err) {
    console.error(`node-reset-link: cannot open ${dbPath}: ${err instanceof Error ? err.message : String(err)}. Has Studio started on this node yet?`);
    return 66;
  }
  try {
    db.exec(PASSWORD_RESETS_DDL);
    const users = db.prepare("SELECT id, email, role FROM users").all() as UserRow[];
    let target = emailArg ? users.find((u) => u.email.trim().toLowerCase() === emailArg) : undefined;
    if (emailArg && !target) {
      console.error(`node-reset-link: no account with the login name ${emailArg}.`);
      return 66;
    }
    if (!emailArg) {
      const owners = users.filter((u) => u.role === "owner");
      if (owners.length === 0) {
        console.error("node-reset-link: this node has no owner yet. Finish the first-boot setup instead (docker/README.md step 5).");
        return 66;
      }
      if (owners.length > 1) {
        console.error("node-reset-link: this node has several owners; name the account:");
        for (const o of owners) console.error(`  node client/server/dist/node-reset-link.js ${o.email}`);
        return 64;
      }
      target = owners[0]!;
    }
    const upsert = db.prepare(PASSWORD_RESET_UPSERT_SQL);
    const { token, expiresAt } = mintResetToken({ setPasswordReset: (userId, tokenHash, exp) => void upsert.run(userId, tokenHash, exp, Date.now()) }, target!.id, RESET_LINK_CLI_TTL_MS);
    const minutes = Math.round(RESET_LINK_CLI_TTL_MS / 60_000);
    console.log(`One-time password reset link for ${target!.email} (${target!.role}), valid for ${minutes} minutes (until ${new Date(expiresAt).toISOString()}):`);
    console.log("");
    console.log(`  ${publicUrl}/reset?token=${encodeURIComponent(token)}`);
    console.log("");
    console.log("Open it in a browser and set a new password. The link works once. Every existing session of this account is signed out when it is used.");
    return 0;
  } finally {
    db.close();
  }
}

process.exitCode = main(process.argv.slice(2));
