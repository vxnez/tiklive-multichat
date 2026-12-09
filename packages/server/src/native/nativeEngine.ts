/**
 * Bridge to the optional `tiklive-native` Rust binary (`crates/tiklive-native`).
 *
 * The server works fully without it: this module only resolves whether the accelerated
 * engine exists (once, cached) and runs its JSON/CLI subcommands. Exit-code contract,
 * matching main.rs: `0` ok, `1` infrastructure error (caller may fall back to the
 * TypeScript implementation), `2` data error (the caller must surface it).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
// src/native lives under src/; bundled code lives under dist/. Both resolve to the
// package root, whose parent chain reaches the repo/workspace root.
const PACKAGE_ROOT =
  basename(MODULE_DIR) === "native" ? join(MODULE_DIR, "..", "..") : join(MODULE_DIR, "..");
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");
const NATIVE_EXE = process.platform === "win32" ? "tiklive-native.exe" : "tiklive-native";
// Packaged installs (Tauri `externalBin`) put the native binary next to the standalone
// server executable. In dev, `process.execPath` is bun itself, so this candidate simply
// never exists and the workspace `target/` lookups below win.
const EXEC_DIR = dirname(process.execPath);

/** Thrown when the native binary is absent or could not be launched at all. */
export class NativeUnavailableError extends Error {
  constructor(message = "tiklive-native is not available") {
    super(message);
    this.name = "NativeUnavailableError";
  }
}

let cachedBinary: string | null | undefined;

/** Drop the memoized lookup (tests, or a binary installed at runtime). */
export const resetNativeBinaryCache = (): void => {
  cachedBinary = undefined;
};

/**
 * Path to the native binary, or undefined when disabled/absent. Order:
 * `TIKLIVE_NATIVE_BIN` → `packages/server/bin/` (legacy packaged installs) → sibling of
 * the running executable (Tauri packaged install) → workspace `target/release|debug/`
 * (development builds). `TIKLIVE_NATIVE_DISABLED=1` skips all.
 */
export const nativeBinaryPath = (): string | undefined => {
  if (cachedBinary !== undefined) return cachedBinary ?? undefined;
  const disabled = process.env.TIKLIVE_NATIVE_DISABLED?.trim();
  const explicit = process.env.TIKLIVE_NATIVE_BIN?.trim();
  let found: string | null = null;
  if (disabled !== "1" && disabled !== "true") {
    const candidates = explicit
      ? [explicit]
      : [
          join(PACKAGE_ROOT, "bin", NATIVE_EXE),
          join(EXEC_DIR, NATIVE_EXE),
          join(EXEC_DIR, "bin", NATIVE_EXE),
          join(REPO_ROOT, "target", "release", NATIVE_EXE),
          join(REPO_ROOT, "target", "debug", NATIVE_EXE),
        ];
    for (const candidate of candidates) {
      if (candidate && existsSync(candidate)) {
        found = candidate;
        break;
      }
    }
  }
  cachedBinary = found;
  return found ?? undefined;
};

export interface NativeRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs one subcommand. Resolves with the exit code; rejects with
 * NativeUnavailableError when the binary cannot start at all, and with a plain Error
 * ("...was cancelled") when the abort signal fires, mirroring PiperTts' runner contract.
 */
export const runNative = (
  args: ReadonlyArray<string>,
  options: { readonly stdin?: Uint8Array; readonly signal?: AbortSignal } = {},
): Promise<NativeRunResult> =>
  new Promise((resolve, reject) => {
    const binary = nativeBinaryPath();
    if (!binary) {
      reject(new NativeUnavailableError());
      return;
    }
    const child = spawn(binary, [...args], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let settled = false;
    let stdout = "";
    let stderr = "";

    const abort = () => {
      child.kill();
      settle(() => reject(new Error("The native command was cancelled")));
    };
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", abort);
      finish();
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) {
      abort();
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.on("error", (cause) =>
      settle(() =>
        reject(new NativeUnavailableError(cause instanceof Error ? cause.message : String(cause))),
      ),
    );
    child.on("close", (code) => settle(() => resolve({ code: code ?? -1, stdout, stderr })));

    if (options.stdin) child.stdin?.end(options.stdin);
    else child.stdin?.end();
  });

/** Parse the `{ ok, error }` JSON stdout of a failed native run. */
export const nativeErrorFrom = (result: NativeRunResult, fallback: string): string => {
  try {
    const parsed = JSON.parse(result.stdout) as { error?: string };
    if (typeof parsed.error === "string" && parsed.error) return parsed.error;
  } catch {
    // fall through to the generic message
  }
  return result.stderr.trim() || fallback;
};

export const nativeTempPath = (prefix: string, extension: string): string =>
  join(tmpdir(), `tiklive-${prefix}-${randomUUID()}.${extension}`);

export const readFileBytes = async (path: string): Promise<Uint8Array> =>
  new Uint8Array(await readFile(path));

// ---- TLNB bundle container (mirror of crates/tiklive-native/src/bundle.rs) ----

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const BUNDLE_MAGIC = "TLNB";
const BUNDLE_VERSION = 1;

export interface BundleEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

/** "TLNB" | u32 version | u32 count | per entry: u32 nameLen, name, u64 dataLen, data. */
export const encodeBundle = (entries: ReadonlyArray<BundleEntry>): Uint8Array<ArrayBuffer> => {
  let total = 12;
  for (const entry of entries) total += 4 + entry.name.length * 4 + 8 + entry.data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x544c4e42, false); // "TLNB" big-endian pattern = byte order T,L,N,B
  view.setUint32(4, BUNDLE_VERSION, true);
  view.setUint32(8, entries.length, true);
  let offset = 12;
  for (const entry of entries) {
    const name = textEncoder.encode(entry.name);
    view.setUint32(offset, name.length, true);
    offset += 4;
    out.set(name, offset);
    offset += name.length;
    view.setBigUint64(offset, BigInt(entry.data.length), true);
    offset += 8;
    out.set(entry.data, offset);
    offset += entry.data.length;
  }
  return out.subarray(0, offset) as Uint8Array<ArrayBuffer>;
};

export const decodeBundle = (bytes: Uint8Array): Array<BundleEntry> => {
  if (bytes.length < 12) throw new Error("Paquete TLNB demasiado corto.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(
    ...new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + 4)),
  );
  if (magic !== BUNDLE_MAGIC) throw new Error("Paquete TLNB inválido.");
  const version = view.getUint32(4, true);
  if (version !== BUNDLE_VERSION) throw new Error(`Versión de paquete TLNB no soportada: ${version}.`);
  const count = view.getUint32(8, true);
  const entries: Array<BundleEntry> = [];
  let offset = 12;
  for (let index = 0; index < count; index++) {
    const nameLength = view.getUint32(offset, true);
    offset += 4;
    const name = textDecoder.decode(bytes.subarray(offset, offset + nameLength));
    offset += nameLength;
    const dataLength = Number(view.getBigUint64(offset, true));
    offset += 8;
    const data = bytes.subarray(offset, offset + dataLength);
    if (offset + dataLength > bytes.length) throw new Error("Paquete TLNB truncado.");
    offset += dataLength;
    entries.push({ name, data: new Uint8Array(data) });
  }
  if (offset !== bytes.length) throw new Error("Paquete TLNB truncado.");
  return entries;
};
