/**
 * Native-accelerated backup behavior, only when crates/tiklive-native was built
 * (CI without the binary skips this file and the fallback suite in backup.test.ts
 * covers the same semantics). These tests cross the codecs: a zip written by the
 * TypeScript encoder must import through Rust, and vice versa.
 */
import { describe, expect, it } from "@effect/vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeBinaryPath } from "../native/nativeEngine.ts";
import {
  BACKUP_SCHEMA_VERSION,
  createBackupZip,
  decodeZip,
  encodeZip,
  importBackupZip,
  type ZipEntryInput,
} from "./backup.ts";

const hasNative = nativeBinaryPath() !== undefined;
const test = hasNative ? it : it.skip;

const encoder = new TextEncoder();

const tempDir = async () => mkdtemp(join(tmpdir(), "tiklive-backup-native-"));

const manifestBytes = (files: number) =>
  encoder.encode(
    JSON.stringify({
      schemaVersion: BACKUP_SCHEMA_VERSION,
      app: "tiklive",
      createdAt: new Date().toISOString(),
      counts: { files, bytes: 2, sections: { points: files } },
    }),
  );

describe("backup via tiklive-native", () => {
  test("imports a TS-encoded zip through the Rust unzipper", async () => {
    const dir = await tempDir();
    try {
      const players = encoder.encode(JSON.stringify([{ nick: "Ana", points: 12 }]));
      const zip = encodeZip(
        [
          { name: "manifest.json", data: manifestBytes(1) },
          { name: "points/players.json", data: players },
        ] satisfies ZipEntryInput[],
        new Date(),
      );
      const result = await importBackupZip(dir, zip, new Date());
      expect(result.manifest.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
      expect(new Uint8Array(await readFile(join(dir, "points", "players.json")))).toEqual(players);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("exports a zip the TypeScript decoder reads back", async () => {
    const dir = await tempDir();
    try {
      const rules = JSON.stringify({ version: 1, rules: [] });
      await writeFile(join(dir, "rules.json"), rules);
      const backup = await createBackupZip(dir, new Date());
      // createBackupZip ran the native packer (binary present); read it with the TS codec.
      const entries = decodeZip(backup.bytes);
      expect(decoderText(entries.get("rules.json"))).toBe(rules);
      expect(entries.has("manifest.json")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects zip-slip names from the Rust side", async () => {
    const dir = await tempDir();
    try {
      const zip = encodeZip(
        [
          { name: "manifest.json", data: manifestBytes(1) },
          { name: "../evil.txt", data: encoder.encode("x") },
        ],
        new Date(),
      );
      await expect(importBackupZip(dir, zip, new Date())).rejects.toThrow(/Ruta insegura|Zip|permite/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const decoderText = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : "");
