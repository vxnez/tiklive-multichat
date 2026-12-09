/**
 * Unit tests for the points shop: catalog validation, chat triggers and the
 * atomic redemption flow (cooldown, balance, history).
 */
import { describe, expect, it } from "@effect/vitest";
import type { SaveRewardRequest } from "@tiklive/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DebitResult } from "../points/PointsStore.ts";
import { RewardManager, RewardStore } from "./rewards.ts";

type Debited = Extract<DebitResult, { _tag: "debited" }>["viewer"];

const debited = (points: number): DebitResult => ({ _tag: "debited", viewer: { points } as Debited });

const rewardRequest = (over: Partial<SaveRewardRequest> = {}): SaveRewardRequest => ({
  title: "Elegir canción",
  cost: 100,
  cooldownSec: 0,
  enabled: true,
  ...over,
});

async function makeManager(
  options: {
    debit?: (username: string, userId: string, amount: number) => Promise<DebitResult>;
    now?: () => number;
    rewards?: Array<Partial<SaveRewardRequest>>;
  } = {},
) {
  const store = await RewardStore.load(undefined);
  for (const reward of options.rewards ?? []) await store.upsert(rewardRequest(reward));
  const manager = new RewardManager({
    store,
    streamer: () => "streamer",
    ...(options.debit ? { debit: options.debit } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { store, manager };
}

describe("RewardStore", () => {
  it("normalizes title clashes and keeps ids stable on update", async () => {
    const { store } = await makeManager({ rewards: [{ title: "Elegir canción" }] });
    const original = store.rewards[0]!;
    await expect(
      Promise.resolve(store.upsert(rewardRequest({ title: "  elegir   canción " }))),
    ).rejects.toThrowError(/already exists/);
    const updated = await store.upsert(
      rewardRequest({ id: original.id, title: "Elegir canción", cost: 250 }),
    );
    expect(updated.id).toBe(original.id);
    expect(store.rewards.length).toBe(1);
    expect(store.rewards[0]!.cost).toBe(250);
  });

  it("persists rewards and history across reloads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tiklive-rewards-"));
    try {
      const store = await RewardStore.load(dir);
      await store.upsert(rewardRequest());
      await store.record({
        id: "r1",
        rewardId: store.rewards[0]!.id,
        rewardTitle: "Elegir canción",
        userId: "u1",
        nickname: "Ana",
        cost: 100,
        at: 1,
        source: "chat",
      });
      const reloaded = await RewardStore.load(dir);
      expect(reloaded.rewards.map((r) => r.title)).toEqual(["Elegir canción"]);
      expect(reloaded.history.length).toBe(1);
      expect(reloaded.history[0]!.nickname).toBe("Ana");
      expect(reloaded.lastRedeemAt(store.rewards[0]!.id, "u1")).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("RewardManager.matchChat", () => {
  it("matches !canjear by title, keyword and command, case insensitive", async () => {
    const { manager } = await makeManager({
      rewards: [
        { title: "Elegir canción", command: "cancion" },
        { title: "Bailar", keyword: "baile" },
      ],
    });
    expect(manager.matchChat("!canjear Elegir Canción")?.title).toBe("Elegir canción");
    expect(manager.matchChat("!CANJEAR   bailar")?.title).toBe("Bailar");
    expect(manager.matchChat("!redeem baile")?.title).toBe("Bailar");
    expect(manager.matchChat("!cancion")?.title).toBe("Elegir canción");
    expect(manager.matchChat("!CANCION extra texto")?.title).toBe("Elegir canción");
    expect(manager.matchChat("!baile")?.title).toBe("Bailar");
  });

  it("ignores unknown targets, bare commands and disabled rewards", async () => {
    const { manager } = await makeManager({
      rewards: [{ title: "Seca", command: "seca", enabled: false }, { title: "Viva" }],
    });
    expect(manager.matchChat("!canjear")).toBeUndefined();
    expect(manager.matchChat("!canjear fantasma")).toBeUndefined();
    expect(manager.matchChat("quiero !canjear viva")).toBeUndefined();
    expect(manager.matchChat("!seca")).toBeUndefined();
    expect(manager.matchChat("!canjear seca")).toBeUndefined();
    expect(manager.matchChat("!otra")).toBeUndefined();
    expect(manager.matchChat("hola")).toBeUndefined();
  });
});

describe("RewardManager.redeem", () => {
  it("debits, records history and reports the remaining balance", async () => {
    const debits: Array<[string, string, number]> = [];
    const { manager, store } = await makeManager({
      rewards: [{}],
      debit: async (username, userId, amount) => {
        debits.push([username, userId, amount]);
        return debited(540);
      },
    });
    const reward = store.rewards[0]!;
    const outcome = await manager.redeem(reward, { id: "u9", nickname: "Nico" }, "chat");
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.remaining).toBe(540);
      expect(outcome.redemption.rewardId).toBe(reward.id);
      expect(outcome.redemption.source).toBe("chat");
    }
    expect(debits).toEqual([["streamer", "u9", 100]]);
    expect(store.history.length).toBe(1);
  });

  it("refuses disabled rewards and surfaces insufficient balances", async () => {
    const { manager, store } = await makeManager({
      rewards: [{}],
      debit: async () => ({ _tag: "insufficient", balance: 20 }),
    });
    const disabled = await store.upsert(rewardRequest({ title: "Apagada", enabled: false }));
    const off = await manager.redeem(disabled, { id: "u1", nickname: "A" }, "manual");
    expect(off).toEqual({ ok: false, reason: "disabled" });
    const poor = await manager.redeem(store.rewards[0]!, { id: "u1", nickname: "A" }, "chat");
    expect(poor).toEqual({ ok: false, reason: "insufficient", balance: 20 });
    expect(store.history.length).toBe(0);
  });

  it("maps unknown viewers and a missing points board", async () => {
    const { manager, store } = await makeManager({
      rewards: [{}],
      debit: async () => ({ _tag: "unknown-user" }),
    });
    const ghost = await manager.redeem(store.rewards[0]!, { id: "x", nickname: "X" }, "chat");
    expect(ghost.ok).toBe(false);
    if (!ghost.ok) expect(ghost.reason).toBe("unknown-user");
    const noBoard = await makeManager({ rewards: [{ title: "X" }] });
    const off = await noBoard.manager.redeem(noBoard.store.rewards[0]!, { id: "x", nickname: "X" }, "chat");
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.reason).toBe("no-points");
  });

  it("enforces per-viewer cooldowns derived from history", async () => {
    let clock = 1_000_000;
    const { manager, store } = await makeManager({
      now: () => clock,
      debit: async () => debited(0),
      rewards: [{ title: "Un bañito", cooldownSec: 60 }],
    });
    const reward = store.rewards[0]!;
    const first = await manager.redeem(reward, { id: "u1", nickname: "A" }, "chat");
    expect(first.ok).toBe(true);
    // A different viewer is unaffected.
    const other = await manager.redeem(reward, { id: "u2", nickname: "B" }, "chat");
    expect(other.ok).toBe(true);
    clock += 30_000;
    const early = await manager.redeem(reward, { id: "u1", nickname: "A" }, "chat");
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.reason === "cooldown" && early.retrySec <= 30).toBe(true);
    clock += 31_000;
    const late = await manager.redeem(reward, { id: "u1", nickname: "A" }, "chat");
    expect(late.ok).toBe(true);
  });

  it("finds rewards by id, title, keyword or command", async () => {
    const { manager, store } = await makeManager({
      rewards: [{ title: "Bailar", keyword: "baile", command: "baila" }],
    });
    const reward = store.rewards[0]!;
    expect(manager.find(reward.id)?.id).toBe(reward.id);
    expect(manager.find("bailar")?.id).toBe(reward.id);
    expect(manager.find("BAILE")?.id).toBe(reward.id);
    expect(manager.find("baila")?.id).toBe(reward.id);
    expect(manager.find("nada")).toBeUndefined();
  });
});
