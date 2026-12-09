/**
 * Stages the Tauri v2 sidecar binaries expected by `bundle.externalBin` in
 * apps/tauri-desktop/src-tauri/binaries/, named with the Rust target-triple suffix
 * Tauri requires (e.g. `tiklive-server-x86_64-pc-windows-msvc.exe`). At bundle time
 * Tauri strips the suffix and installs both next to the app executable, which is the
 * layout `server.rs`, `nativeEngine.ts` and `PiperTts.ts` resolve at runtime.
 *
 * Steps:
 *   1. cargo build --release -p tiklive-native    -> target/release/tiklive-native[.exe]
 *   2. bun scripts/build-binaries.ts <bun-target> -> dist/bin/tiklive-<os>-<arch>[.exe]
 *      (also builds the client and embeds the overlays into the standalone server)
 *   3. copy both into src-tauri/binaries/ with the triple suffix.
 *
 * Run: bun scripts/stage-tauri-binaries.ts   (then: bun run tauri:build)
 */
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Platform = { readonly triple: string; readonly bunTarget: string; readonly exe: string };

const PLATFORMS: Record<string, Platform> = {
  "win32-x64": { triple: "x86_64-pc-windows-msvc", bunTarget: "bun-windows-x64", exe: ".exe" },
  "darwin-arm64": { triple: "aarch64-apple-darwin", bunTarget: "bun-darwin-arm64", exe: "" },
  "darwin-x64": { triple: "x86_64-apple-darwin", bunTarget: "bun-darwin-x64", exe: "" },
  "linux-x64": { triple: "x86_64-unknown-linux-gnu", bunTarget: "bun-linux-x64", exe: "" },
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const key = `${process.platform}-${process.arch}`;
const platform = PLATFORMS[key];
if (!platform) {
  console.error(
    `stage-tauri-binaries: unsupported platform ${key}. Known: ${Object.keys(PLATFORMS).join(", ")}`,
  );
  process.exit(1);
}

const run = async (cmd: Array<string>): Promise<void> => {
  console.log(`\n$ ${cmd.join(" ")}`);
  const proc = Bun.spawn(cmd, { cwd: root, stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`Command failed (exit ${code}): ${cmd.join(" ")}`);
};

await run(["cargo", "build", "--release", "-p", "tiklive-native"]);
await run([process.execPath, "scripts/build-binaries.ts", platform.bunTarget]);

const outDir = join(root, "apps", "tauri-desktop", "src-tauri", "binaries");
mkdirSync(outDir, { recursive: true });

// build-binaries.ts names its output tiklive-<os>-<arch>[.exe] (derived from the bun target).
const [, os, arch] = platform.bunTarget.split("-");
const artifacts = [
  {
    from: join(root, "target", "release", `tiklive-native${platform.exe}`),
    to: `tiklive-native-${platform.triple}${platform.exe}`,
  },
  {
    from: join(root, "dist", "bin", `tiklive-${os}-${arch}${platform.exe}`),
    to: `tiklive-server-${platform.triple}${platform.exe}`,
  },
];

for (const { from, to } of artifacts) {
  const size = statSync(from).size;
  copyFileSync(from, join(outDir, to));
  console.log(`staged ${to} (${(size / 1024 / 1024).toFixed(1)} MiB)`);
}

console.log(`\nReady: bun run tauri:build`);
