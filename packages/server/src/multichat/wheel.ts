/**
 * Prize/punishment wheel: persisted segments in `<dataDir>/multichat/wheel.json`
 * plus server-authoritative spins.
 *
 * The winner is drawn on the server with weighted randomness, and the wire
 * message carries a deterministic landing angle, so every overlay instance
 * stops on the same segment. A segment's action (a unified rule or a spoken
 * line) runs when the spin animation ends, so the effect follows the pointer
 * instead of spoiling the suspense.
 */
import { WheelSegment } from "@tiklive/contracts";
import type { Platform, SaveWheelRequest, WheelSpin } from "@tiklive/contracts";
import { randomBytes, randomInt } from "node:crypto";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import { isObject, readJson, writeJson } from "./store.ts";

const decodeSegments = Schema.decodeUnknownSync(Schema.Struct({ segments: Schema.Array(WheelSegment) }));

export const MAX_WHEEL_SEGMENTS = 24;
const DEFAULT_SPIN_DURATION_MS = 5000;
/** Grace period after the animation before the winning action fires. */
const ACTION_GRACE_MS = 400;
/** Default slice colors the dashboard suggests; saved requests always carry a color. */
export const WHEEL_PALETTE = ["#e5484d", "#3e63dd", "#30a46c", "#f5ae99", "#8e4ec6", "#0091ff"] as const;

export class WheelStore {
  #path: string | undefined;
  #segments: Array<WheelSegment>;
  #write = Promise.resolve();

  private constructor(path: string | undefined, segments: Array<WheelSegment>) {
    this.#path = path;
    this.#segments = segments;
  }

  static async load(dataDir: string | undefined): Promise<WheelStore> {
    if (!dataDir) return new WheelStore(undefined, []);
    const path = join(dataDir, "multichat", "wheel.json");
    try {
      const raw = await readJson(path);
      if (raw === undefined) return new WheelStore(path, []);
      if (isObject(raw) && typeof raw.version === "number" && raw.version > 1) {
        throw new Error(`Unsupported wheel version ${raw.version}`);
      }
      const state = decodeSegments(isObject(raw) ? raw : { segments: [] });
      return new WheelStore(path, [...state.segments]);
    } catch (cause) {
      console.warn("TikLive Multichat: could not read the wheel; starting empty.", cause);
      return new WheelStore(path, []);
    }
  }

  get segments(): ReadonlyArray<WheelSegment> {
    return this.#segments;
  }

  /** Re-reads the file after a backup import replaced it on disk. */
  async reload(): Promise<void> {
    if (this.#path === undefined) return;
    await this.#write.catch(() => undefined);
    const raw = await readJson(this.#path);
    if (raw === undefined || !isObject(raw)) {
      this.#segments = [];
      return;
    }
    if (typeof raw.version === "number" && raw.version > 1) {
      throw new Error(`Unsupported wheel version ${raw.version}`);
    }
    const state = decodeSegments({ segments: [] as WheelSegment[], ...raw });
    this.#segments = [...state.segments];
  }

  async replace(segments: ReadonlyArray<WheelSegment>): Promise<void> {
    if (segments.length > MAX_WHEEL_SEGMENTS) {
      throw new Error(`The wheel holds at most ${MAX_WHEEL_SEGMENTS} segments.`);
    }
    this.#segments = segments.map((segment) => ({ ...segment }));
    const write = this.#write
      .catch(() => undefined)
      .then(() =>
        this.#path ? writeJson(this.#path, { version: 1, segments: this.#segments }) : Promise.resolve(),
      );
    this.#write = write;
    await write;
  }
}

export interface WheelManagerOptions {
  store: WheelStore;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Random source in [0, 1), injectable for tests. */
  random?: () => number;
  /** Sends the `wheel.spin` wire message to every overlay. */
  broadcast: (spin: WheelSpin) => void;
  /** Runs the winning segment's action when the animation ends. */
  onAction?: (segment: WheelSegment, spin: WheelSpin) => void;
}

export class WheelManager {
  #store: WheelStore;
  #now: () => number;
  #setTimer: (fn: () => void, ms: number) => () => void;
  #random: () => number;
  #broadcast: (spin: WheelSpin) => void;
  #onAction: ((segment: WheelSegment, spin: WheelSpin) => void) | undefined;
  #timers = new Set<() => void>();

  constructor(options: WheelManagerOptions) {
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      });
    this.#random = options.random ?? (() => randomInt(0, 1_000_000) / 1_000_000);
    this.#broadcast = options.broadcast;
    this.#onAction = options.onAction;
  }

  get segments(): ReadonlyArray<WheelSegment> {
    return this.#store.segments;
  }

  /** Replaces the whole segment list, assigning ids to new slices. */
  async save(request: SaveWheelRequest): Promise<ReadonlyArray<WheelSegment>> {
    if (request.segments.length === 0) throw new Error("The wheel needs at least one segment.");
    if (request.segments.length > MAX_WHEEL_SEGMENTS) {
      throw new Error(`The wheel holds at most ${MAX_WHEEL_SEGMENTS} segments.`);
    }
    const ids = new Set<string>();
    const segments: Array<WheelSegment> = request.segments.map((segment) => {
      const id = segment.id ?? randomBytes(6).toString("hex");
      if (ids.has(id)) throw new Error(`Duplicate wheel segment id "${id}".`);
      ids.add(id);
      return {
        id,
        label: segment.label,
        weight: segment.weight,
        color: segment.color,
        ...(segment.ruleId !== undefined ? { ruleId: segment.ruleId } : {}),
        ...(segment.tts !== undefined ? { tts: segment.tts } : {}),
      };
    });
    await this.#store.replace(segments);
    return this.#store.segments;
  }

  /** Draws a weighted winner and broadcasts the deterministic spin. */
  spin(platform?: Platform): WheelSpin {
    const segments = this.#store.segments;
    if (segments.length === 0) throw new Error("The wheel has no segments yet.");
    const total = segments.reduce((sum, segment) => sum + segment.weight, 0);
    const target = this.#random() * total;
    let winnerIndex = segments.length - 1;
    let accumulated = 0;
    for (let index = 0; index < segments.length; index += 1) {
      accumulated += segments[index]!.weight;
      if (target < accumulated) {
        winnerIndex = index;
        break;
      }
    }
    const winner = segments[winnerIndex]!;
    const before = segments.slice(0, winnerIndex).reduce((sum, segment) => sum + segment.weight, 0);
    const arcDeg = (winner.weight / total) * 360;
    const startDeg = (before / total) * 360;
    // Land inside the winning arc, away from both borders, so the pointer never
    // looks ambiguous. The same angle drives every overlay instance.
    const angleDeg = startDeg + arcDeg * (0.15 + 0.7 * this.#random());
    const spin: WheelSpin = {
      spinId: randomBytes(6).toString("hex"),
      winnerId: winner.id,
      winnerIndex,
      angleDeg,
      durationMs: DEFAULT_SPIN_DURATION_MS,
      startedAt: this.#now(),
      ...(platform !== undefined ? { platform } : {}),
      // Snapshot the wheel so overlays that connect mid-spin draw the same slices.
      segments: segments.map((segment) => ({ ...segment })),
    };
    this.#broadcast(spin);
    if (this.#onAction !== undefined) {
      const run = this.#onAction;
      const cancel = this.#setTimer(() => {
        this.#timers.delete(cancel);
        run(winner, spin);
      }, spin.durationMs + ACTION_GRACE_MS);
      this.#timers.add(cancel);
    }
    return spin;
  }

  dispose(): void {
    for (const cancel of this.#timers) cancel();
    this.#timers.clear();
  }
}
