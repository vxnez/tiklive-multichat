/**
 * File-backed multichat settings and unified rules.
 *
 * Writes are atomic (temp + rename). Unknown future schema versions are never
 * overwritten. Invalid files are copied aside before falling back to defaults.
 */
import {
  DEFAULT_MULTICHAT_SETTINGS,
  DEFAULT_UNIFIED_RULES,
  EVENT_CATALOG,
  MultichatSettings,
  UnifiedRuleSet,
  type Platform,
} from "@tiklive/contracts";
import * as Schema from "effect/Schema";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const decodeSettings = Schema.decodeUnknownSync(MultichatSettings);
const decodeRules = Schema.decodeUnknownSync(UnifiedRuleSet);

/**
 * Older unified rules could leave `platforms` empty because only Twitch was
 * evaluated. Now that TikTok is evaluated too, pin single-event rules to the
 * platform that owns the event. `subscribe` predates the split and ran on
 * Twitch, so it migrates to Twitch unless the user edits it.
 */
function migrateRules(set: UnifiedRuleSet): { set: UnifiedRuleSet; changed: boolean } {
  let changed = false;
  const rules = set.rules.map((rule) => {
    if (rule.platforms.length > 0 || rule.trigger.types.length !== 1) return rule;
    const definition = EVENT_CATALOG.events.find((event) => event.id === rule.trigger.types[0]);
    if (!definition || definition.compatibility === "shared") return rule;
    changed = true;
    const platform: Platform =
      definition.compatibility === "both-specific"
        ? "twitch"
        : definition.compatibility === "tiktok"
          ? "tiktok"
          : definition.compatibility;
    return {
      ...rule,
      platforms: [platform],
    };
  });
  return { set: changed ? { ...set, rules } : set, changed };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export { isObject };

function mergeSettings(raw: unknown): unknown {
  if (!isObject(raw)) return DEFAULT_MULTICHAT_SETTINGS;
  const defaults = DEFAULT_MULTICHAT_SETTINGS;
  const merge = (key: keyof MultichatSettings, fallback: object) =>
    isObject(raw[key]) ? { ...fallback, ...(raw[key] as object) } : fallback;
  const ttsRaw = isObject(raw.tts) ? raw.tts : undefined;
  const policyRaw = ttsRaw !== undefined && isObject(ttsRaw.policy) ? ttsRaw.policy : undefined;
  return {
    version: 1,
    alertLanguage: raw.alertLanguage === "en" ? "en" : defaults.alertLanguage,
    ttsOnlySpanish: typeof raw.ttsOnlySpanish === "boolean" ? raw.ttsOnlySpanish : defaults.ttsOnlySpanish,
    updateChannel: raw.updateChannel === "canary" ? "canary" : defaults.updateChannel,
    tiktok: merge("tiktok", defaults.tiktok),
    twitch: merge("twitch", defaults.twitch),
    kick: merge("kick", defaults.kick),
    youtube: merge("youtube", defaults.youtube),
    chat: merge("chat", defaults.chat),
    obs: merge("obs", defaults.obs),
    // The policy is merged field by field: partial older files keep the other defaults.
    tts:
      ttsRaw === undefined
        ? defaults.tts
        : {
            ...defaults.tts,
            ...ttsRaw,
            ...(policyRaw === undefined ? {} : { policy: { ...defaults.tts.policy, ...policyRaw } }),
          },
  };
}

export async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
}

async function backupInvalid(path: string, now: number): Promise<void> {
  try {
    await copyFile(path, `${path}.invalid-${now}`);
  } catch {
    // If the backup fails, we still keep the original in place until a successful save.
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temp, path);
}

export class MultichatSettingsStore {
  #path: string | undefined;
  #value: MultichatSettings;
  #listeners = new Set<(settings: MultichatSettings) => void>();

  private constructor(path: string | undefined, value: MultichatSettings) {
    this.#path = path;
    this.#value = value;
  }

  static async load(dataDir: string | undefined): Promise<MultichatSettingsStore> {
    if (!dataDir) return new MultichatSettingsStore(undefined, DEFAULT_MULTICHAT_SETTINGS);
    const path = join(dataDir, "multichat", "settings.json");
    try {
      const raw = await readJson(path);
      if (raw === undefined) return new MultichatSettingsStore(path, DEFAULT_MULTICHAT_SETTINGS);
      if (isObject(raw) && typeof raw.version === "number" && raw.version > 1) {
        throw new Error(`Unsupported multichat settings version ${raw.version}`);
      }
      const parsed = decodeSettings(mergeSettings(raw));
      return new MultichatSettingsStore(path, parsed);
    } catch (cause) {
      if (isObject(await readJson(path).catch(() => undefined))) await backupInvalid(path, Date.now());
      console.warn("TikLive Multichat: could not read settings; using defaults.", cause);
      return new MultichatSettingsStore(path, DEFAULT_MULTICHAT_SETTINGS);
    }
  }

  get value(): MultichatSettings {
    return this.#value;
  }

  async save(settings: MultichatSettings): Promise<MultichatSettings> {
    this.#value = settings;
    if (this.#path) await writeJson(this.#path, settings);
    for (const listener of this.#listeners) listener(settings);
    return settings;
  }

  async update(patch: Partial<MultichatSettings>): Promise<MultichatSettings> {
    return this.save({ ...this.#value, ...patch });
  }

  /** Re-reads the settings file into memory (used by backup import). Keeps current value when the file is gone. */
  async reload(): Promise<MultichatSettings> {
    if (this.#path === undefined) return this.#value;
    const raw = await readJson(this.#path);
    if (raw === undefined) return this.#value;
    this.#value = decodeSettings(mergeSettings(raw));
    return this.#value;
  }

  onSave(listener: (settings: MultichatSettings) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

export class UnifiedRulesStore {
  #path: string | undefined;
  #value: UnifiedRuleSet;
  #write = Promise.resolve();

  private constructor(path: string | undefined, value: UnifiedRuleSet) {
    this.#path = path;
    this.#value = value;
  }

  static async load(dataDir: string | undefined): Promise<UnifiedRulesStore> {
    if (!dataDir) return new UnifiedRulesStore(undefined, DEFAULT_UNIFIED_RULES);
    const path = join(dataDir, "multichat", "rules.json");
    try {
      const raw = await readJson(path);
      if (raw === undefined) return new UnifiedRulesStore(path, DEFAULT_UNIFIED_RULES);
      if (isObject(raw) && typeof raw.version === "number" && raw.version > 1) {
        throw new Error(`Unsupported rules version ${raw.version}`);
      }
      const parsed = decodeRules(raw);
      const migrated = migrateRules(parsed);
      if (migrated.changed) {
        const next: UnifiedRuleSet = { ...migrated.set, revision: parsed.revision + 1 };
        try {
          await writeJson(path, next);
        } catch (cause) {
          console.warn("TikLive Multichat: could not persist migrated unified rules.", cause);
        }
        return new UnifiedRulesStore(path, next);
      }
      return new UnifiedRulesStore(path, parsed);
    } catch (cause) {
      if (isObject(await readJson(path).catch(() => undefined))) await backupInvalid(path, Date.now());
      console.warn("TikLive Multichat: could not read unified rules; using an empty set.", cause);
      return new UnifiedRulesStore(path, DEFAULT_UNIFIED_RULES);
    }
  }

  get value(): UnifiedRuleSet {
    return this.#value;
  }

  async replace(revision: number, rules: UnifiedRuleSet["rules"]): Promise<UnifiedRuleSet> {
    if (revision !== this.#value.revision) {
      throw new Error(`Rules changed elsewhere (current revision ${this.#value.revision}).`);
    }
    const next: UnifiedRuleSet = { revision: this.#value.revision + 1, rules };
    const write = this.#write
      .catch(() => undefined)
      .then(() => (this.#path ? writeJson(this.#path, next) : Promise.resolve()));
    this.#write = write;
    await write;
    this.#value = next;
    return next;
  }

  /** Re-reads the unified rules file into memory (used by backup import). */
  async reload(): Promise<UnifiedRuleSet> {
    if (this.#path === undefined) return this.#value;
    const raw = await readJson(this.#path);
    if (raw === undefined) return this.#value;
    const parsed = decodeRules(raw);
    this.#value = migrateRules(parsed).set;
    return this.#value;
  }
}
