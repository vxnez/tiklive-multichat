/**
 * Portable backup: native zip roundtrip, zip-slip defense, export/import cycle
 * with hot store reload. Runs on real temp directories; never touches network.
 */
import { afterAll, describe, expect, it } from "@effect/vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKUP_SCHEMA_VERSION,
  backupFileName,
  createBackupZip,
  decodeZip,
  encodeZip,
  importBackupZip,
  isAllowedBackupPath,
  safeRelativePath,
} from "./backup.ts";
import { MultichatSettingsStore } from "./store.ts";

const encoder = new TextEncoder();

const directories: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "tiklive-backup-"));
  directories.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});

const manifestJson = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: "tiklive",
    createdAt: "2026-12-07T00:00:00.000Z",
    counts: { files: 1, bytes: 1, sections: { root: 1 } },
    ...overrides,
  });

const zipOf = (entries: ReadonlyArray<readonly [string, string]>): Uint8Array =>
  encodeZip([
    { name: "manifest.json", data: encoder.encode(`${manifestJson()}\n`) },
    ...entries.map(([name, data]) => ({ name, data: encoder.encode(data) })),
  ]);

describe("zip codec", () => {
  it("round-trips entries through encodeZip/decodeZip", () => {
    const text = `${"contenido repetido ".repeat(64)}fin`;
    const random = Uint8Array.from(Array.from({ length: 256 }, (_, i) => (i * 1103515245 + 12345) & 0xff));
    const bytes = encodeZip([
      { name: "multichat/settings.json", data: encoder.encode(text) },
      { name: "media/blob", data: random },
    ]);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    const entries = decodeZip(bytes);
    expect(encoder.encode(text)).toEqual(entries.get("multichat/settings.json"));
    expect(random).toEqual(entries.get("media/blob"));
  });

  it("detects corrupted stored data", () => {
    const data = Uint8Array.from(Array.from({ length: 256 }, (_, i) => (i * 197) % 256));
    const bytes = encodeZip([{ name: "media/blob", data }]);
    // Locate the central directory via EOCD and flip the CRC stored there (offset 16).
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThan(0);
    const central = view.getUint32(eocd + 16, true);
    expect(view.getUint32(central, true)).toBe(0x02014b50);
    bytes[central + 16] = (bytes[central + 16] ?? 0) ^ 0xff;
    expect(() => decodeZip(bytes)).toThrow(/Entrada corrupta/);
  });
});

describe("safeRelativePath", () => {
  it("normalizes separators", () => {
    expect(safeRelativePath("multichat\\settings.json")).toBe("multichat/settings.json");
    expect(safeRelativePath("./points//global.json")).toBe("points/global.json");
  });

  it("rejects zip-slip and absolute paths", () => {
    expect(() => safeRelativePath("../escape.txt")).toThrow(/Ruta insegura/);
    expect(() => safeRelativePath("multichat/../../escape.txt")).toThrow(/Ruta insegura/);
    expect(() => safeRelativePath("/etc/passwd")).toThrow(/Ruta absoluta/);
    expect(() => safeRelativePath("C:\\Windows\\evil.dll")).toThrow(/unidad no permitida/);
    expect(() => safeRelativePath("")).toThrow(/vacío/);
  });
});

describe("isAllowedBackupPath", () => {
  it("accepts the known data locations", () => {
    for (const path of [
      "manifest.json",
      "rules.json",
      "multichat/settings.json",
      "multichat/rules.json",
      "multichat/counters.json",
      "multichat/soundboard.json",
      "multichat/wheel.json",
      "multichat/rewards.json",
      "media/index.json",
      "media/pillido.mp3",
      "media/clip.png",
      "points/global.json",
      "custom-overlays/chat/template.html",
      "custom-overlays/poll/style.css",
      "custom-overlays/alerts/script.js",
    ]) {
      expect(isAllowedBackupPath(path)).toBe(true);
    }
  });

  it("rejects anything else", () => {
    for (const path of [
      "multichat/otro.json",
      "multichat/sub/anidado.json",
      "media/malicioso.exe",
      "media/sub/anidada.mp3",
      "points/tabla.sqlite",
      "custom-overlays/inventado/template.html",
      "custom-overlays/chat/malicioso.php",
      "secreto.env",
      "node_modules/paquete.js",
    ]) {
      expect(isAllowedBackupPath(path)).toBe(false);
    }
  });
});

describe("createBackupZip", () => {
  it("collects the allowed files, skips temporaries and reports a manifest", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "multichat"), { recursive: true });
    mkdirSync(join(dir, "media"), { recursive: true });
    mkdirSync(join(dir, "points"), { recursive: true });
    mkdirSync(join(dir, "custom-overlays", "chat"), { recursive: true });
    writeFileSync(join(dir, "rules.json"), JSON.stringify({ version: 1, rules: [] }));
    writeFileSync(join(dir, "multichat", "settings.json"), JSON.stringify({ version: 1 }));
    writeFileSync(join(dir, "multichat", "counters.json"), JSON.stringify({ version: 1, values: {} }));
    writeFileSync(join(dir, "multichat", "settings.json.tmp"), "temporal");
    writeFileSync(join(dir, "multichat", "sorprendente.json"), "no va");
    writeFileSync(join(dir, "media", "index.json"), JSON.stringify({ version: 1, items: [] }));
    writeFileSync(join(dir, "media", "audio.mp3"), "ID3-bytes");
    writeFileSync(join(dir, "points", "global.json"), JSON.stringify({ version: 1, entries: {} }));
    writeFileSync(join(dir, "custom-overlays", "chat", "template.html"), "<html></html>");

    const result = await createBackupZip(dir, new Date(Date.UTC(2026, 11, 7)));
    expect(result.fileName).toBe("tiklive-backup-2026-12-07.zip");
    expect(backupFileName(new Date(Date.UTC(2026, 11, 7)))).toBe(result.fileName);
    expect(result.manifest.schemaVersion).toBe(1);
    expect(result.manifest.counts.files).toBe(7);

    const entries = decodeZip(result.bytes);
    expect([...entries.keys()].sort()).toEqual(
      [
        "custom-overlays/chat/template.html",
        "manifest.json",
        "media/audio.mp3",
        "media/index.json",
        "multichat/counters.json",
        "multichat/settings.json",
        "points/global.json",
        "rules.json",
      ].sort(),
    );
    expect(new TextDecoder().decode(entries.get("media/audio.mp3") ?? new Uint8Array())).toBe("ID3-bytes");
    const manifest = JSON.parse(new TextDecoder().decode(entries.get("manifest.json") ?? new Uint8Array()));
    expect(manifest.app).toBe("tiklive");
    expect(manifest.counts.sections.multichat).toBe(2);
  }, 15_000);
});

describe("importBackupZip", () => {
  it("restores files, snapshots the previous state and feeds a hot reload", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "multichat"), { recursive: true });
    writeFileSync(
      join(dir, "multichat", "settings.json"),
      JSON.stringify({
        version: 1,
        twitch: { enabled: true, clientId: "", channel: "original", autoConnect: false },
      }),
    );
    const store = await MultichatSettingsStore.load(dir);
    expect(store.value.twitch.channel).toBe("original");

    const zip = zipOf([
      [
        "multichat/settings.json",
        JSON.stringify({
          version: 1,
          twitch: { enabled: true, clientId: "", channel: "restaurado", autoConnect: true },
        }),
      ],
      ["rules.json", JSON.stringify({ version: 1, rules: [] })],
    ]);
    const result = await importBackupZip(dir, zip, new Date(Date.UTC(2026, 11, 7)));
    expect(result.restored).toEqual(["multichat/settings.json", "rules.json"]);
    expect(result.manifest.app).toBe("tiklive");
    expect(JSON.parse(readFileSync(join(dir, "multichat", "settings.json"), "utf8")).twitch.channel).toBe(
      "restaurado",
    );

    // Safety snapshot of the previous state lives under .backup-pre-import.
    expect(existsSync(result.snapshot)).toBe(true);
    expect(result.snapshot).toContain(
      join(".backup-pre-import", "tiklive-pre-import-2026-12-07T00-00-00-000Z.zip"),
    );
    const snapshotEntries = decodeZip(new Uint8Array(readFileSync(result.snapshot)));
    expect(
      new TextDecoder().decode(snapshotEntries.get("multichat/settings.json") ?? new Uint8Array()),
    ).toContain("original");

    // The live store reloads the restored content without a restart.
    await store.reload();
    expect(store.value.twitch.channel).toBe("restaurado");
    expect(store.value.twitch.autoConnect).toBe(true);

    // A second import keeps at most three snapshots.
    await importBackupZip(dir, zip);
    await importBackupZip(dir, zip);
    await importBackupZip(dir, zip);
    const snapshots = readdirSync(join(dir, ".backup-pre-import")).filter((name) => name.endsWith(".zip"));
    expect(snapshots.length).toBeLessThanOrEqual(3);
  }, 15_000);

  it("rejects zip-slip entries before writing anything", async () => {
    const dir = tempDir();
    const outside = join(dir, "..", `tiklive-escape-${Date.now().toString(36)}.txt`);
    const bytes = encodeZip([
      { name: "manifest.json", data: encoder.encode(manifestJson()) },
      { name: "../" + outside.split(/[\\/]/).pop(), data: encoder.encode("pwned") },
    ]);
    await expect(importBackupZip(dir, bytes)).rejects.toThrow(/Ruta insegura|Zip|permite/);
    expect(existsSync(outside)).toBe(false);
  }, 15_000);

  it("rejects disallowed destinations, bad manifests and empty backups", async () => {
    const dir = tempDir();
    await expect(
      importBackupZip(
        dir,
        encodeZip([
          { name: "manifest.json", data: encoder.encode(manifestJson()) },
          { name: "multichat/sorprendente.json", data: encoder.encode("{}") },
        ]),
      ),
    ).rejects.toThrow(/Ruta no permitida/);
    await expect(
      importBackupZip(dir, encodeZip([{ name: "rules.json", data: encoder.encode("{}") }])),
    ).rejects.toThrow(/manifest\.json/);
    await expect(
      importBackupZip(
        dir,
        encodeZip([{ name: "manifest.json", data: encoder.encode(manifestJson({ app: "otro" })) }]),
      ),
    ).rejects.toThrow(/no es un respaldo de tiklive/);
    await expect(
      importBackupZip(
        dir,
        encodeZip([{ name: "manifest.json", data: encoder.encode(manifestJson({ schemaVersion: 99 })) }]),
      ),
    ).rejects.toThrow(/más nueva/);
    await expect(importBackupZip(dir, zipOf([]))).rejects.toThrow(/ningún archivo restaurable/);
    expect(readdirSync(dir)).toEqual([]);
  }, 15_000);
});
