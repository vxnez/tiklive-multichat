/**
 * Persistent soundboard pads: `<dataDir>/multichat/soundboard.json`.
 *
 * Pads reference uploaded media by `mediaId` (MediaStore) or an absolute URL.
 * Writes are atomic and serialized, mirroring MultichatSettingsStore: an
 * unreadable file is replaced by an empty board, never overwritten in place.
 */
import { SoundboardPad } from "@tiklive/contracts";
import type { SaveSoundboardPadRequest } from "@tiklive/contracts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import { isObject, readJson, writeJson } from "./store.ts";

const decodePads = Schema.decodeUnknownSync(Schema.Struct({ pads: Schema.Array(SoundboardPad) }));
const MAX_PADS = 64;

export class SoundboardStore {
  #path: string | undefined;
  #pads: Array<SoundboardPad>;
  #write = Promise.resolve();

  private constructor(path: string | undefined, pads: Array<SoundboardPad>) {
    this.#path = path;
    this.#pads = pads;
  }

  static async load(dataDir: string | undefined): Promise<SoundboardStore> {
    if (!dataDir) return new SoundboardStore(undefined, []);
    const path = join(dataDir, "multichat", "soundboard.json");
    try {
      const raw = await readJson(path);
      if (raw === undefined) return new SoundboardStore(path, []);
      if (isObject(raw) && typeof raw.version === "number" && raw.version > 1) {
        throw new Error(`Unsupported soundboard version ${raw.version}`);
      }
      const state = decodePads(isObject(raw) ? raw : { pads: [] });
      return new SoundboardStore(path, [...state.pads]);
    } catch (cause) {
      console.warn("TikLive Multichat: could not read the soundboard; starting empty.", cause);
      return new SoundboardStore(path, []);
    }
  }

  get pads(): ReadonlyArray<SoundboardPad> {
    return this.#pads;
  }

  /** Re-reads the file after a backup import replaced it on disk. */
  async reload(): Promise<void> {
    if (this.#path === undefined) return;
    await this.#write.catch(() => undefined);
    const raw = await readJson(this.#path);
    if (raw === undefined || !isObject(raw)) {
      this.#pads = [];
      return;
    }
    if (typeof raw.version === "number" && raw.version > 1) {
      throw new Error(`Unsupported soundboard version ${raw.version}`);
    }
    const state = decodePads({ pads: [] as SoundboardPad[], ...raw });
    this.#pads = [...state.pads];
  }

  /** Creates a pad when `id` is absent, replaces the existing one otherwise. */
  async upsert(request: SaveSoundboardPadRequest): Promise<SoundboardPad> {
    const existing = request.id === undefined ? undefined : this.#pads.find((pad) => pad.id === request.id);
    const pad: SoundboardPad = {
      id: request.id ?? existing?.id ?? randomBytes(6).toString("hex"),
      label: request.label,
      ...(request.mediaId !== undefined ? { mediaId: request.mediaId } : {}),
      ...(request.url !== undefined ? { url: request.url } : {}),
      volume: request.volume,
      ...(request.color !== undefined ? { color: request.color } : {}),
      ...(request.category !== undefined ? { category: request.category } : {}),
      ...(request.shortcut !== undefined ? { shortcut: request.shortcut } : {}),
    };
    if (existing) {
      this.#pads = this.#pads.map((candidate) => (candidate.id === existing.id ? pad : candidate));
    } else {
      if (this.#pads.length >= MAX_PADS) throw new Error(`The soundboard holds at most ${MAX_PADS} pads.`);
      this.#pads = [...this.#pads, pad];
    }
    await this.#persist();
    return pad;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.#pads.length;
    this.#pads = this.#pads.filter((pad) => pad.id !== id);
    if (this.#pads.length === before) return false;
    await this.#persist();
    return true;
  }

  #persist(): Promise<void> {
    const write = this.#write
      .catch(() => undefined)
      .then(() => (this.#path ? writeJson(this.#path, { version: 1, pads: this.#pads }) : Promise.resolve()));
    this.#write = write;
    return write;
  }
}
