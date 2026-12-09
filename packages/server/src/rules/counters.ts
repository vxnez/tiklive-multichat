/**
 * Persistent named counters, the store behind `{count:clave}` and the `counter` rule step.
 *
 * One JSON document (`<dataDir>/counters.json`) next to the rules file. Writes are atomic
 * (temp + rename) and debounced, so a burst of events is one write. Without a data directory
 * the store stays in memory, which is what the pure tests and the `layer` default use.
 * Counters never go below 0.
 */
import type { CounterOp } from "@tiklive/contracts";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CounterDriver } from "./evaluate.ts";

/** Coalesces rapid changes into one disk write. */
const PERSIST_DEBOUNCE_MS = 250;

export type CounterValues = Readonly<Record<string, number>>;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Applies one counter operation to a current value. `reset` is handled by the caller (key removed). */
const fold = (op: CounterOp, current: number, value: number): number => {
  switch (op) {
    case "increment":
      return current + Math.max(0, Math.round(value));
    case "decrement":
      return Math.max(0, current - Math.max(0, Math.round(value)));
    case "set":
      return Math.max(0, Math.round(value));
    case "reset":
      return 0;
  }
};

export class CounterStore {
  readonly #path: string | undefined;
  readonly #values = new Map<string, number>();
  /** Chain of pending disk writes; awaited by `flush`. */
  #write: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #dirty = false;

  private constructor(path: string | undefined, values: Readonly<Record<string, number>>) {
    this.#path = path;
    for (const [key, value] of Object.entries(values)) if (isCount(value)) this.#values.set(key, value);
  }

  /** In-memory store, never touches the disk. Used by tests and the non-persistent default layer. */
  static memory(initial: CounterValues = {}): CounterStore {
    return new CounterStore(undefined, initial);
  }

  /** Reads `<dataDir>/multichat/counters.json` and waits. Used where the load can be awaited. */
  static async load(dataDir: string | undefined): Promise<CounterStore> {
    if (!dataDir) return CounterStore.memory();
    const store = new CounterStore(join(dataDir, "multichat", "counters.json"), {});
    await store.#readInto();
    return store;
  }

  /**
   * The one store for a data directory, shared by the rule engines. The file loads in the
   * background; keys already changed locally keep their local value (no early-write races).
   */
  static shared(dataDir: string | undefined): CounterStore {
    const key = dataDir ?? "";
    let store = CounterStore.#registry.get(key);
    if (!store) {
      store = dataDir
        ? new CounterStore(join(dataDir, "multichat", "counters.json"), {})
        : CounterStore.memory();
      CounterStore.#registry.set(key, store);
      if (dataDir) void store.#readInto();
    }
    return store;
  }

  static readonly #registry = new Map<string, CounterStore>();

  /** Current value of a counter. Unknown keys read as 0. */
  get(key: string): number {
    return this.#values.get(key) ?? 0;
  }

  /** A snapshot of every counter, sorted by key for stable output. */
  all(): CounterValues {
    return Object.fromEntries([...this.#values.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  /** Applies one operation and returns the new value. Schedules the disk write. */
  apply(op: CounterOp, key: string, value = 1): number {
    let next: number;
    if (op === "reset") {
      this.#values.delete(key);
      next = 0;
    } else {
      next = Math.max(0, Math.round(fold(op, this.#values.get(key) ?? 0, value)));
      this.#values.set(key, next);
    }
    this.#schedulePersist();
    return next;
  }

  /** The `evaluate`-level driver over this store. */
  get driver(): CounterDriver {
    return {
      get: (key) => this.get(key),
      apply: (op, key, value) => this.apply(op, key, value),
    };
  }

  /** Waits for any pending disk write. Used by tests and on shutdown. */
  async flush(): Promise<void> {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#dirty = true;
    await this.#enqueueWrite();
  }

  /**
   * Re-reads the file after a backup import replaced it on disk. Unlike `#readInto` this
   * replaces the whole map, and drops pending writes so stale values cannot overwrite the import.
   */
  async reload(): Promise<void> {
    const path = this.#path;
    if (path === undefined) return;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#dirty = false;
    await this.#write.catch(() => undefined);
    const next = new Map<string, number>();
    try {
      const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw)) if (isCount(value)) next.set(key, value);
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("TikLive: could not reload counters.", cause);
      }
    }
    this.#values.clear();
    for (const [key, value] of next) this.#values.set(key, value);
  }

  /** Pulls the file into memory, without clobbering keys that changed before it arrived. */
  #readInto(): Promise<void> {
    const path = this.#path;
    if (path === undefined) return Promise.resolve();
    return readFile(path, "utf8")
      .then((text) => JSON.parse(text) as unknown)
      .then((raw) => {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
        for (const [key, value] of Object.entries(raw)) {
          if (isCount(value) && !this.#values.has(key)) this.#values.set(key, value);
        }
      })
      .catch((cause: unknown) => {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn("TikLive: could not read counters; starting empty.", cause);
        }
      });
  }

  #schedulePersist(): void {
    if (this.#path === undefined || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#dirty = true;
      void this.#enqueueWrite();
    }, PERSIST_DEBOUNCE_MS);
    // Don't keep the process alive for a pending counter write.
    (this.#timer as { unref?: () => void }).unref?.();
  }

  #enqueueWrite(): Promise<void> {
    this.#write = this.#write.then(() => (this.#dirty && this.#path ? this.#writeNow() : undefined));
    return this.#write;
  }

  async #writeNow(): Promise<void> {
    if (this.#path === undefined) return;
    const snapshot = JSON.stringify(this.all(), null, 2);
    try {
      await mkdir(dirname(this.#path), { recursive: true });
      const temp = `${this.#path}.${process.pid}.tmp`;
      await writeFile(temp, `${snapshot}\n`, "utf8");
      await rename(temp, this.#path);
      this.#dirty = false;
    } catch (cause) {
      // Keep the store dirty; the next apply or flush retries. Events must not stop for this.
      console.warn("TikLive: could not write counters.", cause);
    }
  }
}

/**
 * A scratch driver over a throwaway copy of the current values: the simulate/Test paths render
 * counters and `{count:clave}` as a real firing would, without persisting anything.
 */
export const scratchDriver = (
  seed: CounterValues,
): { readonly driver: CounterDriver; readonly values: Map<string, number> } => {
  const values = new Map(Object.entries(seed));
  const driver: CounterDriver = {
    get: (key) => values.get(key) ?? 0,
    apply: (op, key, value = 1) => {
      if (op === "reset") {
        values.delete(key);
        return 0;
      }
      const next = Math.max(0, Math.round(fold(op, values.get(key) ?? 0, value)));
      values.set(key, next);
      return next;
    },
  };
  return { driver, values };
};
