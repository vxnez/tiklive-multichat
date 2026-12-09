/**
 * Points shop: channel rewards and redemption history in
 * `<dataDir>/multichat/rewards.json`.
 *
 * Points are debited through an injected callback so this module stays plain
 * TypeScript like the other stores; the Effect layer wires it to PointsStore,
 * whose `debit` checks the balance and subtracts it under the board lock.
 * Per-viewer cooldowns are derived from the persisted history, so they survive
 * a server restart without extra state.
 */
import { ChannelReward, RewardRedemption } from "@tiklive/contracts";
import type { SaveRewardRequest } from "@tiklive/contracts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import type { DebitResult } from "../points/PointsStore.ts";
import { isObject, readJson, writeJson } from "./store.ts";

const decodeShop = Schema.decodeUnknownSync(
  Schema.Struct({ rewards: Schema.Array(ChannelReward), history: Schema.Array(RewardRedemption) }),
);

export const MAX_REWARDS = 32;
export const MAX_HISTORY = 200;
/** Chat commands that redeem by title/keyword: `!canjear <premio>` / `!redeem <prize>`. */
const REDEEM_COMMANDS = ["!canjear", "!redeem", "!canje"] as const;

const normalizeTitle = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, " ");

export class RewardStore {
  #path: string | undefined;
  #rewards: Array<ChannelReward>;
  #history: Array<RewardRedemption>;
  #write = Promise.resolve();

  private constructor(
    path: string | undefined,
    rewards: Array<ChannelReward>,
    history: Array<RewardRedemption>,
  ) {
    this.#path = path;
    this.#rewards = rewards;
    this.#history = history;
  }

  static async load(dataDir: string | undefined): Promise<RewardStore> {
    if (!dataDir) return new RewardStore(undefined, [], []);
    const path = join(dataDir, "multichat", "rewards.json");
    try {
      const raw = await readJson(path);
      if (raw === undefined) return new RewardStore(path, [], []);
      if (isObject(raw) && typeof raw.version === "number" && raw.version > 1) {
        throw new Error(`Unsupported rewards version ${raw.version}`);
      }
      const state = decodeShop(isObject(raw) ? raw : { rewards: [], history: [] });
      return new RewardStore(path, [...state.rewards], [...state.history]);
    } catch (cause) {
      console.warn("TikLive Multichat: could not read the rewards shop; starting empty.", cause);
      return new RewardStore(path, [], []);
    }
  }

  get rewards(): ReadonlyArray<ChannelReward> {
    return this.#rewards;
  }

  get history(): ReadonlyArray<RewardRedemption> {
    return this.#history;
  }

  /** Re-reads the file after a backup import replaced it on disk. */
  async reload(): Promise<void> {
    if (this.#path === undefined) return;
    await this.#write.catch(() => undefined);
    const raw = await readJson(this.#path);
    if (raw === undefined || !isObject(raw)) {
      this.#rewards = [];
      this.#history = [];
      return;
    }
    if (typeof raw.version === "number" && raw.version > 1) {
      throw new Error(`Unsupported rewards version ${raw.version}`);
    }
    const state = decodeShop({ rewards: [] as ChannelReward[], history: [] as RewardRedemption[], ...raw });
    this.#rewards = [...state.rewards];
    this.#history = [...state.history];
  }

  /** Creates a reward when `id` is absent, replaces the existing one otherwise. */
  async upsert(request: SaveRewardRequest): Promise<ChannelReward> {
    const existing = request.id === undefined ? undefined : this.#rewards.find((r) => r.id === request.id);
    const title = normalizeTitle(request.title);
    const clash = this.#rewards.some(
      (r) => r.id !== (existing?.id ?? "") && normalizeTitle(r.title) === title,
    );
    if (clash) throw new Error(`A reward named "${request.title}" already exists.`);
    const reward: ChannelReward = {
      id: request.id ?? existing?.id ?? randomBytes(6).toString("hex"),
      title: request.title,
      cost: request.cost,
      ...(request.command !== undefined ? { command: request.command } : {}),
      ...(request.keyword !== undefined ? { keyword: request.keyword } : {}),
      cooldownSec: request.cooldownSec,
      enabled: request.enabled,
      ...(request.soundboardId !== undefined ? { soundboardId: request.soundboardId } : {}),
      ...(request.ttsTemplate !== undefined ? { ttsTemplate: request.ttsTemplate } : {}),
      ...(request.spinWheel !== undefined ? { spinWheel: request.spinWheel } : {}),
    };
    if (existing) {
      this.#rewards = this.#rewards.map((r) => (r.id === existing.id ? reward : r));
    } else {
      if (this.#rewards.length >= MAX_REWARDS)
        throw new Error(`The shop holds at most ${MAX_REWARDS} rewards.`);
      this.#rewards = [...this.#rewards, reward];
    }
    await this.#persist();
    return reward;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.#rewards.length;
    this.#rewards = this.#rewards.filter((r) => r.id !== id);
    if (this.#rewards.length === before) return false;
    await this.#persist();
    return true;
  }

  /** Appends a redemption to the history, keeping the newest MAX_HISTORY entries. */
  async record(redemption: RewardRedemption): Promise<void> {
    this.#history = [...this.#history, redemption].slice(-MAX_HISTORY);
    await this.#persist();
  }

  /** Timestamp of the viewer's last redemption, read from the persisted history. */
  lastRedeemAt(rewardId: string, userId: string): number | undefined {
    for (let index = this.#history.length - 1; index >= 0; index -= 1) {
      const entry = this.#history[index]!;
      if (entry.rewardId === rewardId && entry.userId === userId) return entry.at;
    }
    return undefined;
  }

  #persist(): Promise<void> {
    const write = this.#write
      .catch(() => undefined)
      .then(() =>
        this.#path
          ? writeJson(this.#path, { version: 1, rewards: this.#rewards, history: this.#history })
          : Promise.resolve(),
      );
    this.#write = write;
    return write;
  }
}

export type RedeemOutcome =
  | { readonly ok: true; readonly redemption: RewardRedemption; readonly remaining: number }
  | { readonly ok: false; readonly reason: "disabled" }
  | { readonly ok: false; readonly reason: "cooldown"; readonly retrySec: number }
  | { readonly ok: false; readonly reason: "insufficient"; readonly balance: number }
  | { readonly ok: false; readonly reason: "unknown-user" }
  | { readonly ok: false; readonly reason: "no-points" };

export interface RewardManagerOptions {
  store: RewardStore;
  now?: () => number;
  /** Streamer whose points board gets debited (the connected TikTok username). */
  streamer: () => string;
  /** Atomic balance check + debit. Absent when no PointsStore is wired. */
  debit?: (username: string, userId: string, amount: number) => Promise<DebitResult>;
}

export class RewardManager {
  #store: RewardStore;
  #now: () => number;
  #streamer: () => string;
  #debit: ((username: string, userId: string, amount: number) => Promise<DebitResult>) | undefined;

  constructor(options: RewardManagerOptions) {
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#streamer = options.streamer;
    this.#debit = options.debit;
  }

  get rewards(): ReadonlyArray<ChannelReward> {
    return this.#store.rewards;
  }

  get history(): ReadonlyArray<RewardRedemption> {
    return this.#store.history;
  }

  /** Finds by id first, then by exact title / keyword / command (case-insensitive). */
  find(idOrTitle: string): ChannelReward | undefined {
    const needle = normalizeTitle(idOrTitle);
    const byId = this.#store.rewards.find((r) => r.id === idOrTitle);
    if (byId) return byId;
    return this.#store.rewards.find(
      (r) =>
        normalizeTitle(r.title) === needle ||
        r.keyword?.toLowerCase() === needle ||
        r.command?.toLowerCase() === needle,
    );
  }

  /**
   * Matches a chat message against the shop triggers: `!canjear <title|keyword>`
   * (and `!redeem`), or an exact `!<command>`. Returns undefined when the
   * message targets nothing.
   */
  matchChat(text: string): ChannelReward | undefined {
    const tokens = text.trim().split(/\s+/);
    const head = (tokens[0] ?? "").toLowerCase();
    if (REDEEM_COMMANDS.includes(head as (typeof REDEEM_COMMANDS)[number])) {
      const rest = normalizeTitle(tokens.slice(1).join(" "));
      if (rest === "") return undefined;
      return this.#store.rewards.find(
        (r) =>
          r.enabled &&
          (normalizeTitle(r.title) === rest ||
            r.keyword?.toLowerCase() === rest ||
            r.command?.toLowerCase() === rest),
      );
    }
    if (head.startsWith("!") && head.length > 1) {
      const bare = head.slice(1);
      return this.#store.rewards.find(
        (r) => r.enabled && (r.command?.toLowerCase() === bare || r.keyword?.toLowerCase() === bare),
      );
    }
    return undefined;
  }

  /** Checks enabled + cooldown, debits atomically, and records the redemption. */
  async redeem(
    reward: ChannelReward,
    user: { id: string; nickname: string },
    source: RewardRedemption["source"],
  ): Promise<RedeemOutcome> {
    if (!reward.enabled) return { ok: false, reason: "disabled" };
    const now = this.#now();
    if (reward.cooldownSec > 0) {
      const last = this.#store.lastRedeemAt(reward.id, user.id);
      if (last !== undefined) {
        const elapsedSec = Math.max(0, (now - last) / 1000);
        if (elapsedSec < reward.cooldownSec) {
          return { ok: false, reason: "cooldown", retrySec: Math.ceil(reward.cooldownSec - elapsedSec) };
        }
      }
    }
    if (this.#debit === undefined) return { ok: false, reason: "no-points" };
    const result = await this.#debit(this.#streamer(), user.id, reward.cost);
    if (result._tag === "unknown-user") return { ok: false, reason: "unknown-user" };
    if (result._tag === "insufficient") return { ok: false, reason: "insufficient", balance: result.balance };
    const redemption: RewardRedemption = {
      id: randomBytes(6).toString("hex"),
      rewardId: reward.id,
      rewardTitle: reward.title,
      userId: user.id,
      nickname: user.nickname,
      cost: reward.cost,
      at: now,
      source,
    };
    await this.#store.record(redemption);
    return { ok: true, redemption, remaining: result.viewer.points };
  }
}
