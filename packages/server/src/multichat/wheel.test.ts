/**
 * Unit tests for the prize wheel: segment persistence, weighted draws,
 * deterministic angles and deferred winner actions.
 */
import { describe, expect, it } from "@effect/vitest";
import type { SaveWheelRequest, WheelSegment, WheelSpin } from "@tiklive/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WheelManager, WheelStore } from "./wheel.ts";

function makeTimers() {
  const scheduled: Array<{ fn: () => void; at: number; cancelled: boolean }> = [];
  let current = 0;
  return {
    now: () => current,
    setTimer: (fn: () => void, ms: number) => {
      const entry = { fn, at: current + Math.max(0, ms), cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    runDue: () => {
      const due = scheduled.filter((entry) => !entry.cancelled && entry.at <= current);
      for (const entry of due) {
        entry.cancelled = true;
        entry.fn();
      }
    },
    advance: (ms: number) => {
      current += ms;
    },
    pending: () => scheduled.filter((entry) => !entry.cancelled).length,
  };
}

const segment = (
  label: string,
  weight: number,
  color = "#3e63dd",
): Omit<WheelSegment, "id"> & { id?: string } => ({
  label,
  weight,
  color,
});

const managerWith = async (
  input: Array<ReturnType<typeof segment>>,
  randomValues: Array<number> = [0.5, 0.5],
) => {
  const timers = makeTimers();
  const broadcasts: Array<WheelSpin> = [];
  const actions: Array<{ segment: WheelSegment; spin: WheelSpin }> = [];
  let draw = 0;
  const manager = new WheelManager({
    store: await WheelStore.load(undefined),
    now: timers.now,
    setTimer: timers.setTimer,
    random: () => randomValues[Math.min(draw++, randomValues.length - 1)] ?? 0.5,
    broadcast: (spin) => broadcasts.push(spin),
    onAction: (won, spin) => actions.push({ segment: won, spin }),
  });
  const pendingSave: SaveWheelRequest = { segments: input.map((item) => ({ ...item })) };
  return { manager, timers, broadcasts, actions, pendingSave };
};

describe("WheelStore", () => {
  it("round-trips segments through disk and survives a reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tiklive-wheel-"));
    try {
      const store = await WheelStore.load(dir);
      const segments: Array<WheelSegment> = [
        { id: "aa", label: "Pelo nuevo", weight: 2, color: "#e5484d" },
        { id: "bb", label: "Castigo", weight: 1, color: "#30a46c", tts: "oh no" },
      ];
      await store.replace(segments);
      const reloaded = await WheelStore.load(dir);
      expect(reloaded.segments).toEqual(segments);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses more than 24 segments", async () => {
    const store = await WheelStore.load(undefined);
    const many = Array.from({ length: 25 }, (_, index) => ({
      id: `s${index}`,
      label: `s${index}`,
      weight: 1,
      color: "#3e63dd",
    }));
    await expect(Promise.resolve(store.replace(many))).rejects.toThrowError(/at most/);
  });
});

describe("WheelManager.save", () => {
  it("assigns ids to new segments and rejects explicit duplicates", async () => {
    const { manager, pendingSave } = await managerWith([segment("A", 1), segment("B", 2)]);
    const saved = await manager.save(pendingSave);
    expect(saved.map((item) => item.label)).toEqual(["A", "B"]);
    expect(saved[0]!.id).toMatch(/^[a-f0-9]{12}$/);
    expect(saved[0]!.id).not.toBe(saved[1]!.id);
    await expect(
      Promise.resolve(
        manager.save({
          segments: [
            { ...segment("A", 1), id: "dup" },
            { ...segment("B", 1), id: "dup" },
          ] as SaveWheelRequest["segments"],
        }),
      ),
    ).rejects.toThrowError(/Duplicate/);
    await expect(Promise.resolve(manager.save({ segments: [] }))).rejects.toThrowError(/at least one/);
  });
});

describe("WheelManager.spin", () => {
  it("draws the weighted winner deterministically and reports its arc", async () => {
    const { manager, broadcasts, pendingSave } = await managerWith(
      [segment("rojo", 1, "#e5484d"), segment("verde", 3, "#30a46c"), segment("azul", 6, "#0091ff")],
      [0.5, 0.5],
    );
    await manager.save(pendingSave);
    const spin = manager.spin("tiktok");
    // total weight 10, target 5 -> falls in "azul" (cumulative 10).
    expect(spin.winnerId).toBeDefined();
    expect(spin.segments.length).toBe(3);
    expect(spin.platform).toBe("tiktok");
    expect(broadcasts[0]).toEqual(spin);
    // Azul spans 40%..100% of the circle: start 144°, arc 216°.
    expect(spin.angleDeg).toBeGreaterThanOrEqual(144 + 216 * 0.15 - 0.001);
    expect(spin.angleDeg).toBeLessThan(144 + 216 * 0.85 + 0.001);
    expect(spin.durationMs).toBeGreaterThan(0);
  });

  it("picks the first segment for a low draw and the last for a high one", async () => {
    const low = await managerWith([segment("A", 1), segment("B", 3), segment("C", 6)], [0.01, 0.5]);
    await low.manager.save(low.pendingSave);
    expect(low.manager.spin().winnerIndex).toBe(0);
    const high = await managerWith([segment("A", 1), segment("B", 3), segment("C", 6)], [0.99, 0.5]);
    await high.manager.save(high.pendingSave);
    expect(high.manager.spin().winnerIndex).toBe(2);
  });

  it("runs the winner action after the spin animation and cancels on dispose", async () => {
    const { manager, timers, actions, pendingSave } = await managerWith(
      [segment("A", 1), segment("B", 1)],
      [0.1, 0.5],
    );
    await manager.save(pendingSave);
    const spin = manager.spin();
    expect(actions.length).toBe(0);
    expect(timers.pending()).toBe(1);
    timers.advance(spin.durationMs + 400);
    timers.runDue();
    expect(actions.length).toBe(1);
    expect(actions[0]!.segment.label).toBe(spin.segments[actions[0]!.spin.winnerIndex]!.label);
    // A finished action does not linger in the timer set.
    manager.dispose();
    expect(timers.pending()).toBe(0);
  });

  it("disposes pending spins before firing", async () => {
    const { manager, timers, actions, pendingSave } = await managerWith([segment("A", 1)], [0.1, 0.5]);
    await manager.save(pendingSave);
    manager.spin();
    manager.dispose();
    timers.advance(10_000);
    timers.runDue();
    expect(actions.length).toBe(0);
  });

  it("throws when the wheel is empty", async () => {
    const { manager } = await managerWith([]);
    expect(() => manager.spin()).toThrowError(/no segments/);
  });
});
