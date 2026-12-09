/**
 * Portable backup and restore for the whole channel configuration.
 *
 * The export is a plain `.zip` (STORE/DEFLATE, standard headers) containing every
 * persisted file under the data directory: multichat settings/rules/counters,
 * soundboard, wheel, rewards, points boards, uploaded media and custom overlays,
 * plus a `manifest.json` describing the snapshot. Import validates the manifest,
 * rejects path-traversal ("zip slip") and unknown files, snapshots the current
 * state to `<dataDir>/.backup-pre-import/` and writes atomically, rolling back
 * from the snapshot if anything fails. The zip codec is built on `node:zlib` and
 * a local CRC32 table so no third-party dependency is needed.
 */
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { MEDIA_TYPES } from "@tiklive/contracts";
import { isOverlayName } from "./overlayOverrides.ts";
import {
  decodeBundle,
  encodeBundle,
  NativeUnavailableError,
  nativeBinaryPath,
  nativeErrorFrom,
  nativeTempPath,
  readFileBytes,
  runNative,
} from "../native/nativeEngine.ts";

export const BACKUP_SCHEMA_VERSION = 1;

/** Largest single file accepted on import (same ceiling as a media upload). */
export const MAX_BACKUP_ENTRY_BYTES = 25 * 1024 * 1024;
/** Hard cap on the number of files inside one backup. */
export const MAX_BACKUP_ENTRIES = 5_000;

export interface BackupManifest {
  readonly schemaVersion: number;
  readonly app: "tiklive";
  readonly createdAt: string;
  readonly counts: {
    readonly files: number;
    readonly bytes: number;
    readonly sections: Readonly<Record<string, number>>;
  };
}

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---- CRC32 ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) {
    const tableValue = CRC_TABLE[(c ^ byte) & 0xff];
    c = (tableValue === undefined ? 0 : tableValue) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

// ---- zip writer ----

const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

const dosDateTime = (date: Date): { time: number; date: number } => {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
};

/** Builds a standard zip (deflate when it pays off, store otherwise). */
export const encodeZip = (
  files: ReadonlyArray<ZipEntryInput>,
  when: Date = new Date(),
): Uint8Array<ArrayBuffer> => {
  const { time, date } = dosDateTime(when);
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const raw = file.data;
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const data = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const header = new Uint8Array(30);
    const hv = new DataView(header.buffer);
    hv.setUint32(0, 0x04034b50, true);
    hv.setUint16(4, 20, true);
    hv.setUint16(6, 0x0800, true); // UTF-8 names
    hv.setUint16(8, method, true);
    hv.setUint16(10, time, true);
    hv.setUint16(12, date, true);
    hv.setUint32(14, crc, true);
    hv.setUint32(18, data.length, true);
    hv.setUint32(22, raw.length, true);
    hv.setUint16(26, name.length, true);
    localParts.push(header, name, data);

    const central = new Uint8Array(46);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    centralParts.push(central, name);

    offset += header.length + name.length + data.length;
  }

  const centralBytes = concat(centralParts);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralBytes.length, true);
  ev.setUint32(16, offset, true);
  return concat([...localParts, centralBytes, eocd]);
};

// ---- zip reader ----

/** Extracts every file of a standard zip into a map of sanitized relative path → bytes. */
export const decodeZip = (bytes: Uint8Array): Map<string, Uint8Array> => {
  if (bytes.length < 22) throw new Error("El archivo es demasiado pequeño para ser un .zip.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 66_000);
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("El archivo no es un .zip válido (falta el fin de archivo).");
  const count = view.getUint16(eocd + 10, true);
  if (count > MAX_BACKUP_ENTRIES) throw new Error(`El respaldo contiene demasiados archivos (${count}).`);
  const entries = new Map<string, Uint8Array>();
  let ptr = view.getUint32(eocd + 16, true);
  for (let n = 0; n < count; n++) {
    if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error("El respaldo está dañado (cabecera central inválida).");
    }
    const method = view.getUint16(ptr + 10, true);
    const crc = view.getUint32(ptr + 16, true);
    const compressedSize = view.getUint32(ptr + 20, true);
    const uncompressedSize = view.getUint32(ptr + 24, true);
    const nameLength = view.getUint16(ptr + 28, true);
    const extraLength = view.getUint16(ptr + 30, true);
    const commentLength = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    const rawName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLength));
    ptr += 46 + nameLength + extraLength + commentLength;
    if (rawName.endsWith("/")) continue; // directory entry
    if (uncompressedSize > MAX_BACKUP_ENTRY_BYTES) {
      throw new Error(`El archivo ${rawName} supera el tamaño máximo permitido.`);
    }
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error("El respaldo está dañado (cabecera local inválida).");
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    if (start + compressedSize > bytes.length) throw new Error("El respaldo está truncado.");
    const stored = bytes.subarray(start, start + compressedSize);
    let data: Uint8Array;
    if (method === 0) data = new Uint8Array(stored);
    else if (method === 8) data = new Uint8Array(inflateRawSync(stored));
    else throw new Error(`Método de compresión no compatible en ${rawName}.`);
    if (data.length !== uncompressedSize || crc32(data) !== crc) {
      throw new Error(`Entrada corrupta en el respaldo: ${rawName}`);
    }
    entries.set(safeRelativePath(rawName), data);
  }
  return entries;
};

// ---- path safety ----

/**
 * Normalizes a zip entry name and rejects anything that could escape the data
 * directory (zip slip): absolute paths, drive letters, `..` segments.
 */
export const safeRelativePath = (name: string): string => {
  const normalized = name.replace(/\\/g, "/");
  if (normalized.length === 0) throw new Error("Nombre de archivo vacío en el respaldo.");
  if (normalized.startsWith("/")) throw new Error(`Ruta absoluta no permitida: ${name}`);
  if (/^[a-zA-Z]:/.test(normalized)) throw new Error(`Ruta con unidad no permitida: ${name}`);
  const parts = normalized.split("/").filter((part) => part.length > 0 && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) {
    throw new Error(`Ruta insegura en el respaldo: ${name}`);
  }
  return parts.join("/");
};

const MULTICHAT_FILES = new Set([
  "settings.json",
  "rules.json",
  "counters.json",
  "soundboard.json",
  "wheel.json",
  "rewards.json",
]);

const MEDIA_EXTENSIONS = new Set<string>([
  ".json",
  ...Object.values(MEDIA_TYPES).map((type) => type.ext),
  ".html",
  ".css",
  ".js",
]);

const overlayFileNames = new Set(["template.html", "style.css", "script.js"]);

const extensionOf = (path: string): string => {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot).toLowerCase();
};

/** Only known configuration, data and media locations may be backed up. */
export const isAllowedBackupPath = (path: string): boolean => {
  if (path === "manifest.json" || path === "rules.json") return MEDIA_EXTENSIONS.has(extensionOf(path));
  if (path.startsWith("multichat/")) {
    const rest = path.slice("multichat/".length);
    return !rest.includes("/") && MULTICHAT_FILES.has(rest);
  }
  if (path.startsWith("media/")) {
    const rest = path.slice("media/".length);
    return !rest.includes("/") && MEDIA_EXTENSIONS.has(extensionOf(rest));
  }
  if (path.startsWith("points/")) {
    const rest = path.slice("points/".length);
    return !rest.includes("/") && extensionOf(rest) === ".json";
  }
  if (path.startsWith("custom-overlays/")) {
    const rest = path.slice("custom-overlays/".length);
    const slash = rest.indexOf("/");
    if (slash < 0) return false;
    const overlay = rest.slice(0, slash);
    const file = rest.slice(slash + 1);
    return isOverlayName(overlay) && !file.includes("/") && overlayFileNames.has(file);
  }
  return false;
};

// ---- collect / export ----

const readIfExists = async (path: string): Promise<Uint8Array | undefined> => {
  try {
    return new Uint8Array(await readFile(path));
  } catch {
    return undefined;
  }
};

const isTempFile = (name: string): boolean => name.endsWith(".tmp") || name.startsWith(".tmp");

const sectionOf = (path: string): string => {
  const slash = path.indexOf("/");
  return slash < 0 ? "root" : path.slice(0, slash);
};

/** Every file that belongs in a backup, as zip entries with relative paths. */
export const collectBackupEntries = async (dataDir: string): Promise<ZipEntryInput[]> => {
  const entries: ZipEntryInput[] = [];
  for (const file of MULTICHAT_FILES) {
    const bytes = await readIfExists(join(dataDir, "multichat", file));
    if (bytes) entries.push({ name: `multichat/${file}`, data: bytes });
  }
  const classicRules = await readIfExists(join(dataDir, "rules.json"));
  if (classicRules) entries.push({ name: "rules.json", data: classicRules });

  const mediaBytes = await readIfExists(join(dataDir, "media", "index.json"));
  if (mediaBytes) entries.push({ name: "media/index.json", data: mediaBytes });
  try {
    const mediaDir = join(dataDir, "media");
    for (const name of await readdir(mediaDir)) {
      if (isTempFile(name) || name === "index.json" || !isAllowedBackupPath(`media/${name}`)) continue;
      const bytes = await readIfExists(join(mediaDir, name));
      if (bytes) entries.push({ name: `media/${name}`, data: bytes });
    }
  } catch {
    // no media directory
  }

  try {
    const pointsDir = join(dataDir, "points");
    for (const name of await readdir(pointsDir)) {
      if (isTempFile(name) || extensionOf(name) !== ".json") continue;
      const bytes = await readIfExists(join(pointsDir, name));
      if (bytes) entries.push({ name: `points/${name}`, data: bytes });
    }
  } catch {
    // no points directory
  }

  try {
    const overlaysDir = join(dataDir, "custom-overlays");
    for (const overlay of await readdir(overlaysDir)) {
      if (!isOverlayName(overlay)) continue;
      for (const file of overlayFileNames) {
        const bytes = await readIfExists(join(overlaysDir, overlay, file));
        if (bytes) entries.push({ name: `custom-overlays/${overlay}/${file}`, data: bytes });
      }
    }
  } catch {
    // no custom overlays
  }
  return entries;
};

export const backupFileName = (when: Date = new Date()): string => {
  const year = when.getUTCFullYear();
  const month = String(when.getUTCMonth() + 1).padStart(2, "0");
  const day = String(when.getUTCDate()).padStart(2, "0");
  return `tiklive-backup-${year}-${month}-${day}.zip`;
};

export interface BackupExportResult {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly manifest: BackupManifest;
}

// ---- optional Rust acceleration (crates/tiklive-native; TS codecs are the fallback) ----

/** Packs with the native `zip-export` subcommand; `undefined` means "use the TS codec". */
const packZipNative = async (payload: ZipEntryInput[]): Promise<Uint8Array | undefined> => {
  if (!nativeBinaryPath()) return undefined;
  const bundlePath = nativeTempPath("zip-bundle", "tlnb");
  const zipPath = nativeTempPath("backup", "zip");
  try {
    await writeFile(bundlePath, encodeBundle(payload));
    const result = await runNative(["zip-export", "--bundle", bundlePath, "--output", zipPath]);
    // Any native exit code other than 0 falls back: our entry names are already sanitized,
    // so a refusal here would be a parity bug, and the TS codec keeps backups working.
    if (result.code !== 0) return undefined;
    return await readFileBytes(zipPath);
  } catch (cause) {
    if (cause instanceof NativeUnavailableError) return undefined;
    throw cause;
  } finally {
    await rm(bundlePath, { force: true }).catch(() => undefined);
    await rm(zipPath, { force: true }).catch(() => undefined);
  }
};

const packZip = async (payload: ZipEntryInput[], when: Date): Promise<Uint8Array> =>
  (await packZipNative(payload)) ?? encodeZip(payload, when);

/** Unpacks with the native `zip-import` subcommand, applying the very same limits. */
const unpackZipNative = async (bytes: Uint8Array): Promise<Map<string, Uint8Array> | undefined> => {
  if (!nativeBinaryPath()) return undefined;
  const zipPath = nativeTempPath("backup", "zip");
  const bundlePath = nativeTempPath("zip-bundle", "tlnb");
  try {
    await writeFile(zipPath, bytes);
    const result = await runNative([
      "zip-import",
      "--input",
      zipPath,
      "--bundle",
      bundlePath,
      "--max-entries",
      String(MAX_BACKUP_ENTRIES),
      "--max-bytes",
      String(MAX_BACKUP_ENTRY_BYTES),
    ]);
    if (result.code === 0) {
      const entries = new Map<string, Uint8Array>();
      for (const entry of decodeBundle(await readFileBytes(bundlePath))) {
        // Double safety: validate names on this side too, then the existing
        // isAllowedBackupPath/manifest checks apply exactly as with the TS codec.
        entries.set(safeRelativePath(entry.name), entry.data);
      }
      return entries;
    }
    if (result.code === 2) throw new Error(nativeErrorFrom(result, "El respaldo no es un .zip válido."));
    return undefined; // infrastructure problem → TS codec
  } catch (cause) {
    if (cause instanceof NativeUnavailableError) return undefined;
    throw cause;
  } finally {
    await rm(zipPath, { force: true }).catch(() => undefined);
    await rm(bundlePath, { force: true }).catch(() => undefined);
  }
};

const decodeZipAuto = async (bytes: Uint8Array): Promise<Map<string, Uint8Array>> =>
  (await unpackZipNative(bytes)) ?? decodeZip(bytes);

/** Builds the portable `.zip` with a `manifest.json` and every backed-up file. */
export const createBackupZip = async (
  dataDir: string,
  when: Date = new Date(),
): Promise<BackupExportResult> => {
  const entries = await collectBackupEntries(dataDir);
  const sections: Record<string, number> = {};
  let bytes = 0;
  for (const entry of entries) {
    const section = sectionOf(entry.name);
    sections[section] = (sections[section] ?? 0) + 1;
    bytes += entry.data.length;
  }
  const manifest: BackupManifest = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: "tiklive",
    createdAt: when.toISOString(),
    counts: { files: entries.length, bytes, sections },
  };
  const payload: ZipEntryInput[] = [
    { name: "manifest.json", data: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
    ...entries,
  ];
  return { fileName: backupFileName(when), bytes: await packZip(payload, when), manifest };
};

// ---- import ----

const parseManifest = (bytes: Uint8Array | undefined): BackupManifest => {
  if (!bytes) throw new Error("El respaldo no contiene manifest.json.");
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error("El manifest.json del respaldo no es JSON válido.");
  }
  if (typeof raw !== "object" || raw === null) throw new Error("El manifest.json del respaldo es inválido.");
  const manifest = raw as Partial<BackupManifest>;
  if (typeof manifest.schemaVersion !== "number" || manifest.schemaVersion < 1) {
    throw new Error("El respaldo tiene una versión de esquema no válida.");
  }
  if (manifest.schemaVersion > BACKUP_SCHEMA_VERSION) {
    throw new Error(`El respaldo usa una versión más nueva (${manifest.schemaVersion}). Actualiza tiklive.`);
  }
  if (manifest.app !== "tiklive") throw new Error("El archivo no es un respaldo de tiklive.");
  const counts = manifest.counts;
  return {
    schemaVersion: manifest.schemaVersion,
    app: "tiklive",
    createdAt: typeof manifest.createdAt === "string" ? manifest.createdAt : "",
    counts:
      counts !== undefined && typeof counts === "object" && counts !== null
        ? counts
        : { files: 0, bytes: 0, sections: {} },
  };
};

const writeAtomic = async (path: string, data: Uint8Array): Promise<void> => {
  await mkdir(join(path, ".."), { recursive: true });
  const temp = `${path}.${Date.now().toString(36)}.tmp`;
  await writeFile(temp, data);
  await rename(temp, path);
};

const keepLatestSnapshots = async (snapshotDir: string, keep: number): Promise<void> => {
  try {
    const names = (await readdir(snapshotDir)).filter((name) => name.endsWith(".zip"));
    const stale = names.slice().sort();
    while (stale.length > keep) {
      const oldest = stale.shift();
      if (oldest) await rm(join(snapshotDir, oldest), { force: true }).catch(() => {});
    }
  } catch {
    // snapshot directory may not exist yet on error paths
  }
};

export interface BackupImportResult {
  readonly manifest: BackupManifest;
  readonly restored: ReadonlyArray<string>;
  readonly snapshot: string;
}

/**
 * Validates and restores a backup `.zip` into `dataDir`. Rejects unsafe or unknown
 * paths, snapshots the previous state under `<dataDir>/.backup-pre-import/` and
 * rolls back from that snapshot if any write fails.
 */
export const importBackupZip = async (
  dataDir: string,
  bytes: Uint8Array,
  when: Date = new Date(),
): Promise<BackupImportResult> => {
  const entries = await decodeZipAuto(bytes);
  const manifest = parseManifest(entries.get("manifest.json"));

  const files: Array<{ path: string; data: Uint8Array }> = [];
  for (const [path, data] of entries) {
    if (path === "manifest.json") continue;
    if (!isAllowedBackupPath(path)) throw new Error(`Ruta no permitida en el respaldo: ${path}`);
    if (data.length > MAX_BACKUP_ENTRY_BYTES) throw new Error(`Archivo demasiado grande: ${path}`);
    files.push({ path, data });
  }
  if (files.length === 0) throw new Error("El respaldo no contiene ningún archivo restaurable.");

  // Safety snapshot of whatever these files currently are.
  const snapshotDir = join(dataDir, ".backup-pre-import");
  const stamp = when.toISOString().replace(/[:.]/g, "-");
  const snapshotPath = join(snapshotDir, `tiklive-pre-import-${stamp}.zip`);
  const snapshotEntries: ZipEntryInput[] = [];
  for (const file of files) {
    const existing = await readIfExists(join(dataDir, file.path));
    if (existing) snapshotEntries.push({ name: file.path, data: existing });
  }
  await mkdir(snapshotDir, { recursive: true });
  await writeFile(
    snapshotPath,
    await packZip(
      [
        {
          name: "manifest.json",
          data: encoder.encode(
            `${JSON.stringify(
              {
                schemaVersion: BACKUP_SCHEMA_VERSION,
                app: "tiklive",
                createdAt: when.toISOString(),
                counts: {
                  files: snapshotEntries.length,
                  bytes: snapshotEntries.reduce((total, entry) => total + entry.data.length, 0),
                  sections: { snapshot: snapshotEntries.length },
                },
              } satisfies BackupManifest,
              null,
              2,
            )}\n`,
          ),
        },
        ...snapshotEntries,
      ],
      when,
    ),
  );
  await keepLatestSnapshots(snapshotDir, 3);

  const written: Array<{ path: string; existed: boolean }> = [];
  const snapshotMap = new Map<string, Uint8Array>(snapshotEntries.map((entry) => [entry.name, entry.data]));
  try {
    for (const file of files) {
      await writeAtomic(join(dataDir, file.path), file.data);
      written.push({ path: file.path, existed: snapshotMap.has(file.path) });
    }
  } catch (error) {
    // Roll back whatever was already replaced using the in-memory safety snapshot.
    for (const item of written) {
      const original = snapshotMap.get(item.path);
      if (original) await writeAtomic(join(dataDir, item.path), original).catch(() => {});
      else await rm(join(dataDir, item.path), { force: true }).catch(() => {});
    }
    throw new Error(
      `Falló la restauración (${error instanceof Error ? error.message : String(error)}). ` +
        `El estado anterior quedó en ${snapshotPath}`,
    );
  }

  const restored = files.map((file) => file.path);
  return { manifest, restored, snapshot: snapshotPath };
};
