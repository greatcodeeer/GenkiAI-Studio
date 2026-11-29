#!/usr/bin/env node
// Cross-compile genkiai-assist (research/remote-assist-plan-2026-10-12.md §2.5).
//
//   node client/assist/build.mjs [--out <dir>] [--targets windows/amd64,linux/amd64,linux/arm64,darwin/arm64,darwin/amd64] [--version <tag>]
//
// Each target: CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=<git sha>" → <out>/genkiai-assist-<os>-<arch>[.exe]
// plus a sibling `.sha256` (`<hex>  <file>`, `sha256sum -c` format). Default out dir: client/relay/assist/ (git-ignored;
// the relay serves it at /dl/<name>). Exit code is non-zero when any target fails; `go` is taken from PATH
// (deploy-relay.mjs puts the detected Go first) with /opt/homebrew/bin and /usr/local/go/bin as fallbacks.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TARGETS = ["windows/amd64", "linux/amd64", "linux/arm64", "darwin/arm64", "darwin/amd64"];
export const DEFAULT_OUT = join(HERE, "..", "relay", "assist");

export function artifactName(goos, goarch) {
  return `genkiai-assist-${goos}-${goarch}${goos === "windows" ? ".exe" : ""}`;
}

function findGo() {
  for (const cand of ["go", "/opt/homebrew/bin/go", "/usr/local/go/bin/go"]) {
    const r = spawnSync(cand, ["version"], { encoding: "utf8" });
    if (r.status === 0) return { bin: cand, version: r.stdout.trim() };
  }
  return null;
}

function gitVersion() {
  const sha = spawnSync("git", ["-C", HERE, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" });
  if (sha.status !== 0) return "dev";
  const dirty = spawnSync("git", ["-C", HERE, "status", "--porcelain", "--", "."], { encoding: "utf8" });
  return sha.stdout.trim() + (dirty.status === 0 && dirty.stdout.trim() ? "-dirty" : "");
}

function parseArgs(argv) {
  const opts = { out: DEFAULT_OUT, targets: DEFAULT_TARGETS, version: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opts.out = resolve(argv[++i]);
    else if (a === "--targets") opts.targets = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--version") opts.version = argv[++i];
    else if (a === "--help" || a === "-h") { console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 9).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
    else throw new Error(`unknown argument ${a}`);
  }
  for (const t of opts.targets) if (!/^[a-z0-9]+\/[a-z0-9]+$/.test(t)) throw new Error(`bad target ${t} (want os/arch)`);
  return opts;
}

export function build(opts) {
  const go = findGo();
  if (!go) throw new Error("go not found on PATH (nor /opt/homebrew/bin, /usr/local/go/bin)");
  const version = opts.version ?? gitVersion();
  mkdirSync(opts.out, { recursive: true });
  const built = [];
  const failed = [];
  for (const t of opts.targets) {
    const [goos, goarch] = t.split("/");
    const name = artifactName(goos, goarch);
    const dest = join(opts.out, name);
    const t0 = Date.now();
    const r = spawnSync(go.bin, ["build", "-trimpath", "-ldflags", `-s -w -X main.version=${version}`, "-o", dest, "."], {
      cwd: HERE,
      encoding: "utf8",
      env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
    });
    if (r.status !== 0) {
      failed.push(t);
      console.error(`[assist] ${t} FAILED (exit ${r.status})\n${(r.stderr || r.stdout || "").trim()}`);
      continue;
    }
    const bytes = readFileSync(dest);
    const hex = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(`${dest}.sha256`, `${hex}  ${name}\n`);
    built.push({ target: t, name, bytes: statSync(dest).size, sha256: hex, ms: Date.now() - t0 });
    console.log(`[assist] ${t} → ${name} (${(bytes.length / 1048576).toFixed(1)} MiB, ${Date.now() - t0} ms)`);
  }
  console.log(`[assist] ${go.version} · version ${version} · out ${opts.out}`);
  return { version, built, failed, go: go.version };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(join(HERE, "go.mod"))) { console.error("[assist] go.mod missing next to build.mjs"); process.exit(2); }
  const res = build(opts);
  if (res.failed.length) { console.error(`[assist] ${res.failed.length} target(s) failed: ${res.failed.join(", ")}`); process.exit(1); }
}
