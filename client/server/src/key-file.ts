/**
 * 控制面密钥文件：`<dataDir>/<名>.key`，0600，首次生成。两种内容，一条落盘纪律：
 * - HMAC 用的 32 字节（64 hex）：CDP 网关的单元 token（cloak-gateway.ts）、席位会话 token（seat-token.ts）、预览闸 token（preview/web/preview-token.ts）；
 * - Ed25519 私钥（PKCS8 PEM，4-4）：签接入端包（agent-signing.ts）—— 私钥只在控制面，公钥经引导回执钉到工作机。
 * 为什么单独成文件：它们都要「落盘、Studio 重启不失效、坏了就大声失败」—— 各写一遍，迟早一边多一道检查、另一边没有（`loadOrCreateSecretFile` 一份）。
 * 同理，三种 token 的 HMAC 签名与恒时比较也只在这里（`keyedSignature` / `keyedSignatureValid`；落地形态见 `SignatureForm`）。
 */
import { createHmac, createPrivateKey, generateKeyPairSync, randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 一种密钥文件的内容：怎么生成（返回落盘的文本与值）、怎么读（形状不对 ⇒ null，调用方报 malformed）。 */
interface SecretCodec<T> {
  generate(): { text: string; value: T };
  parse(text: string): T | null;
  /** 报错里说的形状。 */
  shape: string;
}

const HMAC_KEY: SecretCodec<Buffer> = {
  generate: () => {
    const key = randomBytes(32);
    return { text: `${key.toString("hex")}\n`, value: key };
  },
  parse: (text) => (/^[0-9a-f]{64}$/.test(text.trim()) ? Buffer.from(text.trim(), "hex") : null),
  shape: "64 hex chars",
};

const ED25519_PRIVATE_KEY: SecretCodec<KeyObject> = {
  generate: () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    return { text: privateKey.export({ type: "pkcs8", format: "pem" }) as string, value: privateKey };
  },
  parse: (text) => {
    try {
      const key = createPrivateKey({ key: text, format: "pem" });
      return key.asymmetricKeyType === "ed25519" ? key : null;
    } catch {
      return null;
    }
  },
  shape: "an Ed25519 private key in PKCS8 PEM",
};

/** HMAC 密钥文件（64 hex）。 */
export function loadOrCreateKeyFile(file: string, label: string): Buffer {
  return loadOrCreateSecretFile(file, label, HMAC_KEY);
}

/** 4-4 · Ed25519 私钥文件（PKCS8 PEM）：签接入端包。 */
export function loadOrCreateSigningKeyFile(file: string, label: string): KeyObject {
  return loadOrCreateSecretFile(file, label, ED25519_PRIVATE_KEY);
}

/**
 * 读密钥文件；没有就生成。形状不对 / 组或他人有任何权限位 ⇒ 抛（原则 8：坏 key 不许静默换新 —— 那会让已经发出去的 token 全体失效又没人知道；
 * 权限宽了也不替人 chmod —— 谁放宽的、放宽期间谁读过，得有人去看）。`label` 只进报错。
 * 生成：先把完整内容写进同目录的 `<file>.tmp-<pid>`（0600），再 `link` 到落点 —— 落点要么不存在、要么是一份写完的文件，并发的读者
 * 看不到半截（从前 `wx` 建完再写，读者可能读到空文件、报 malformed）；两个进程同时起，`link` 输的那个（EEXIST）读赢家那一份。
 */
function loadOrCreateSecretFile<T>(file: string, label: string, codec: SecretCodec<T>): T {
  const existing = readSecretFile(file, label, codec);
  if (existing !== null) return existing;
  const fresh = codec.generate();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, fresh.text, { mode: 0o600, flag: "wx" });
    linkSync(tmp, file);
    return fresh.value;
  } catch (err) {
    if ((err as { code?: string }).code !== "EEXIST") throw err;
    const raced = readSecretFile(file, label, codec);
    if (raced === null) throw err;
    return raced;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readSecretFile<T>(file: string, label: string, codec: SecretCodec<T>): T | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  }
  try {
    const value = codec.parse(readFileSync(fd, "utf8"));
    if (value === null) throw new Error(`${label} ${file} is malformed (expected ${codec.shape})`);
    const mode = fstatSync(fd).mode & 0o777;
    if (mode & 0o077) throw new Error(`${label} ${file} has mode ${mode.toString(8).padStart(4, "0")} — group/other must have no access (chmod 600 after checking who could read it)`);
    return value;
  } finally {
    closeSync(fd);
  }
}

/**
 * 签名落到 token 里的形态：`base64url`（43 字符）= `<版本>.<载荷>.<签名>` 形的 token（席位会话、预览闸）；`hex32` = 十六进制的前 32 位
 * = CDP 网关的单元 token `<ns>.<hex32>`（W1 起就是这个形状，已发给长寿对话席的照旧验得过 —— 换形态等于换 key）。
 */
export type SignatureForm = "base64url" | "hex32";

/** HMAC-SHA256(key, data)：控制面 token 的签名器只此一份（席位会话 token、预览闸 token、CDP 网关的单元 token）。 */
export function keyedSignature(key: Buffer, data: string, form: SignatureForm = "base64url"): string {
  const mac = createHmac("sha256", key).update(data);
  return form === "hex32" ? mac.digest("hex").slice(0, 32) : mac.digest("base64url");
}

/** `sig` 是不是 `data` 在这把 key 下的签名（恒时比较；长度不同直接不是）。 */
export function keyedSignatureValid(key: Buffer, data: string, sig: string, form: SignatureForm = "base64url"): boolean {
  const want = Buffer.from(keyedSignature(key, data, form), "utf8");
  const got = Buffer.from(sig, "utf8");
  return want.length === got.length && timingSafeEqual(want, got);
}
