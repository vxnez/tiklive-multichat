/**
 * Bounded unified feed: dedupe, ordering, late-event rejection and batching.
 */
import { describe, expect, it, vi } from "@effect/vitest";
import type { UnifiedEvent } from "@tiklive/contracts";
import { MultichatHub } from "./MultichatHub.ts";

const user = {
  platform: "twitch" as const,
  id: "1",
  username: "viewer",
  displayName: "Viewer",
  badges: [],
};

const chat = (id: string, timestamp: number): UnifiedEvent => ({
  id,
  platform: "twitch",
  type: "chat",
  timestamp,
  user,
  message: { text: id, fragments: [{ type: "text", text: id }] },
  source: {},
  metadata: {},
});

describe("MultichatHub", () => {
  it("deduplicates by composite id", () => {
    const hub = new MultichatHub({ now: () => 1_000 });
    expect(hub.add(chat("twitch:1", 900))).toBe(true);
    expect(hub.add(chat("twitch:1", 900))).toBe(false);
    expect(hub.history).toHaveLength(1);
  });

  it("keeps events in timestamp order", () => {
    const hub = new MultichatHub({ now: () => 1_000 });
    hub.add(chat("twitch:2", 950));
    hub.add(chat("twitch:1", 900));
    hub.add(chat("twitch:3", 980));
    expect(hub.history.map((event) => event.id)).toEqual(["twitch:1", "twitch:2", "twitch:3"]);
  });

  it("rejects events older than five minutes", () => {
    const hub = new MultichatHub({ now: () => 10 * 60_000 });
    expect(hub.add(chat("twitch:late", 60_000))).toBe(false);
  });

  it("caps history", () => {
    const hub = new MultichatHub({ maxHistory: 50, now: () => 10_000 });
    for (let index = 0; index < 80; index++) hub.add(chat(`twitch:${index}`, 1000 + index));
    expect(hub.history).toHaveLength(50);
    expect(hub.history[0]?.id).toBe("twitch:30");
  });

  it("batches events and status updates", () => {
    vi.useFakeTimers();
    try {
      const hub = new MultichatHub({ now: () => 1_000 });
      const batches: Array<ReadonlyArray<UnifiedEvent>> = [];
      hub.onEvents((events) => batches.push(events));
      hub.add(chat("twitch:1", 900));
      hub.add(chat("twitch:2", 910));
      expect(batches).toHaveLength(0);
      vi.advanceTimersByTime(60);
      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes optional status fields when patched with undefined", () => {
    const hub = new MultichatHub();
    hub.patchPlatform("twitch", { state: "connected", channel: "streamer", error: "boom" });
    hub.patchPlatform("twitch", { state: "disconnected", error: undefined });
    expect(hub.status.twitch.state).toBe("disconnected");
    expect(hub.status.twitch.channel).toBe("streamer");
    expect("error" in hub.status.twitch).toBe(false);
  });

  it("isolates a failing listener", () => {
    vi.useFakeTimers();
    try {
      const hub = new MultichatHub({ now: () => 1_000 });
      const received: Array<string> = [];
      hub.onEvents(() => {
        throw new Error("broken");
      });
      hub.onEvents((events) => received.push(...events.map((event) => event.id)));
      hub.add(chat("twitch:1", 900));
      vi.advanceTimersByTime(60);
      expect(received).toEqual(["twitch:1"]);
      hub.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers overlay control to listeners until they unsubscribe", () => {
    const hub = new MultichatHub({ now: () => 1_000 });
    const received: Array<string> = [];
    const broken = hub.onOverlayControl(() => {
      throw new Error("broken");
    });
    const listen = hub.onOverlayControl((control) => received.push(`${control.target}:${control.action}`));
    hub.emitOverlayControl({ type: "overlay.control", target: "alerts", action: "skip" });
    expect(received).toEqual(["alerts:skip"]);
    listen();
    hub.emitOverlayControl({ type: "overlay.control", target: "alerts", action: "clear" });
    expect(received).toEqual(["alerts:skip"]);
    broken();
    hub.dispose();
  });
});
