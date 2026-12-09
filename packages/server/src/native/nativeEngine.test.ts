/**
 * The native bridge must stay honest about absence: binary lookup respects the
 * environment switches, and the TLNB bundle codec round-trips the container the
 * Rust side writes (crates/tiklive-native/src/bundle.rs).
 */
import { describe, expect, it } from "@effect/vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeBundle,
  encodeBundle,
  NativeUnavailableError,
  nativeBinaryPath,
  resetNativeBinaryCache,
  runNative,
} from "./nativeEngine.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const withEnv = async <T>(
  updates: Record<string, string | undefined>,
  run: () => T | Promise<T>,
): Promise<T> => {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(updates)) previous.set(key, process.env[key]);
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetNativeBinaryCache();
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetNativeBinaryCache();
  }
};

describe("nativeEngine bundle codec", () => {
  it("round-trips entries byte-for-byte", () => {
    const entries = [
      { name: "manifest.json", data: encoder.encode(JSON.stringify({ schemaVersion: 1 })) },
      { name: "points/players.json", data: encoder.encode("[]") },
      { name: "media/añejo.mp3", data: new Uint8Array([0, 255, 128, 1]) },
      { name: "empty.bin", data: new Uint8Array(0) },
    ];
    const decoded = decodeBundle(encodeBundle(entries));
    expect(decoded.map((entry) => entry.name)).toEqual(entries.map((entry) => entry.name));
    expect(decoded[2]!.data).toEqual(entries[2]!.data);
    expect(decoder.decode(decoded[0]!.data)).toContain("schemaVersion");
  });

  it("rejects a corrupt container", () => {
    expect(() => decodeBundle(encoder.encode("nope, not TLNB at all here"))).toThrow(/TLNB/);
    const good = encodeBundle([{ name: "a", data: new Uint8Array(4) }]);
    expect(() => decodeBundle(good.subarray(0, good.length - 2))).toThrow(/truncado/);
  });
});

describe("nativeEngine binary lookup", () => {
  it("is disabled on demand and honors an explicit path", async () => {
    await withEnv({ TIKLIVE_NATIVE_DISABLED: "1" }, () => {
      expect(nativeBinaryPath()).toBeUndefined();
    });
    await withEnv(
      { TIKLIVE_NATIVE_DISABLED: undefined, TIKLIVE_NATIVE_BIN: join(tmpdir(), "definitely-missing-xyz") },
      () => {
        expect(nativeBinaryPath()).toBeUndefined();
      },
    );
  });

  it("rejects with NativeUnavailableError when nothing can run", async () => {
    await withEnv({ TIKLIVE_NATIVE_DISABLED: "1" }, async () => {
      const outcome = await runNative(["tts", "--help"]).catch((error) => error);
      expect(outcome).toBeInstanceOf(NativeUnavailableError);
    });
  });

  it("treats an unlaunchable binary as unavailable (fallback contract)", async () => {
    const root = await mkdtemp(join(tmpdir(), "tiklive-native-lookup-"));
    const fake = join(root, "tiklive-native-fake");
    await writeFile(fake, "not a program");
    await withEnv({ TIKLIVE_NATIVE_DISABLED: undefined, TIKLIVE_NATIVE_BIN: fake }, async () => {
      expect(nativeBinaryPath()).toBe(fake);
      // Whatever the OS says about the bogus file, the bridge surfaces it as
      // NativeUnavailableError (spawn error) or a failed run — both fall back.
      const outcome = await runNative(["zip-export", "--bundle", fake, "--output", fake]).catch(
        (error) => error,
      );
      const unusable =
        outcome instanceof NativeUnavailableError || (typeof outcome === "object" && "code" in outcome);
      expect(unusable).toBe(true);
    });
  });
});
