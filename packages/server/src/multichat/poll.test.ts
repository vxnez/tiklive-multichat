/**
 * Unit tests for the live chat poll manager: vote matching, vote uniqueness,
 * throttled broadcasts, winner computation and auto-close.
 */
import { describe, expect, it } from "@effect/vitest";
import type { CreatePollRequest, Platform, PollState, UnifiedEvent } from "@tiklive/contracts";
import { PollManager } from "./poll.ts";

interface FakeTimer {
  id: number;
  fn: () => void;
  at: number;
}

function makeTimers() {
  const queue: Array<FakeTimer> = [];
  let nextId = 1;
  let current = 0;
  return {
    now: () => current,
    setTimer: (fn: () => void, ms: number) => {
      const timer: FakeTimer = { id: nextId++, fn, at: current + Math.max(0, ms) };
      queue.push(timer);
      return () => {
        const index = queue.indexOf(timer);
        if (index >= 0) queue.splice(index, 1);
      };
    },
    advance: (ms: number) => {
      const target = current + ms;
      for (;;) {
        const due = queue.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        const index = queue.indexOf(due);
        queue.splice(index, 1);
        current = due.at;
        due.fn();
      }
      current = target;
    },
    pending: () => queue.length,
  };
}

const chat = (text: string, userId: string, platform: Platform = "tiktok"): UnifiedEvent => ({
  type: "chat",
  id: `${platform}:${userId}:${text}`,
  platform,
  timestamp: 0,
  user: { platform, id: userId, username: userId, displayName: userId, badges: [] },
  message: { text, fragments: [{ type: "text", text }] },
  source: {},
  metadata: {},
});

const request = (over: Partial<CreatePollRequest> = {}): CreatePollRequest => ({
  question: "¿Qué jugamos?",
  options: [{ label: "Uno" }, { label: "Dos" }, { label: "Tres" }],
  ...over,
});

function setup(over: Partial<CreatePollRequest> = {}) {
  const timers = makeTimers();
  const broadcasts: Array<PollState | null> = [];
  const announcements: Array<{ text: string; platform: Platform }> = [];
  const manager = new PollManager({
    now: timers.now,
    setTimer: timers.setTimer,
    broadcast: (poll) => broadcasts.push(poll),
    announce: (text, platform) => announcements.push({ text, platform }),
  });
  const poll = manager.create(request(over));
  return { manager, timers, broadcasts, announcements, poll };
}

describe("PollManager.create", () => {
  it("assigns numeric keys when none are given and broadcasts the state", () => {
    const { poll, broadcasts } = setup();
    expect(poll.options.map((option) => option.key)).toEqual(["1", "2", "3"]);
    expect(poll.status).toBe("open");
    expect(poll.totalVotes).toBe(0);
    expect(broadcasts[0]?.options.length).toBe(3);
  });

  it("rejects duplicated option keys case insensitively", () => {
    const timers = makeTimers();
    const manager = new PollManager({ now: timers.now, setTimer: timers.setTimer, broadcast: () => {} });
    expect(() =>
      manager.create({
        question: "x?",
        options: [
          { key: "a", label: "A" },
          { key: "A", label: "B" },
        ],
      }),
    ).toThrowError(/repeated/);
  });

  it("schedules an auto-close timer when durationSec is set", () => {
    const { manager, timers } = setup({ durationSec: 10 });
    expect(timers.pending()).toBe(1);
    timers.advance(10_000);
    expect(manager.state?.status).toBe("closed");
  });
});

describe("PollManager.handleEvent", () => {
  it("votes with the bare key case insensitively and via poll/!poll commands", () => {
    const { manager } = setup();
    expect(manager.handleEvent(chat("2", "u1"))).toBe(true);
    expect(manager.handleEvent(chat(" 1 ", "u2"))).toBe(true);
    expect(manager.handleEvent(chat("poll 3", "u3"))).toBe(true);
    expect(manager.handleEvent(chat("!POLL 1", "u4"))).toBe(true);
    const state = manager.state;
    expect(state?.options.map((option) => option.votes)).toEqual([2, 1, 1]);
    expect(state?.totalVotes).toBe(4);
  });

  it("ignores unrelated messages and non-chat events", () => {
    const { manager } = setup();
    expect(manager.handleEvent(chat("hola a todos", "u1"))).toBe(false);
    expect(manager.handleEvent(chat("9", "u1"))).toBe(false);
    expect(manager.handleEvent({ ...chat("2", "u2"), type: "follow" } as UnifiedEvent)).toBe(false);
    expect(manager.state?.totalVotes).toBe(0);
  });

  it("keeps one vote per user: repeats are no-ops and new keys move the vote", () => {
    const { manager, timers } = setup();
    manager.handleEvent(chat("1", "u1"));
    manager.handleEvent(chat("1", "u1"));
    expect(manager.state?.totalVotes).toBe(1);
    manager.handleEvent(chat("2", "u1"));
    timers.advance(300);
    const state = manager.state;
    expect(state?.options.map((option) => option.votes)).toEqual([0, 1, 0]);
    expect(state?.totalVotes).toBe(1);
  });

  it("matches custom word keys and isolates voters across platforms", () => {
    const { manager } = setup({
      options: [
        { key: "rojo", label: "Rojo" },
        { key: "azul", label: "Azul" },
      ],
    });
    expect(manager.handleEvent(chat("ROJO", "77", "tiktok"))).toBe(true);
    expect(manager.handleEvent(chat("rojo", "77", "twitch"))).toBe(true);
    // Same numeric id on different platforms are different voters.
    expect(manager.state?.totalVotes).toBe(2);
  });

  it("throttles broadcasts while votes stream in", () => {
    const { manager, timers, broadcasts } = setup();
    const afterCreate = broadcasts.length;
    manager.handleEvent(chat("1", "u1"));
    manager.handleEvent(chat("2", "u2"));
    manager.handleEvent(chat("1", "u3"));
    expect(broadcasts.length).toBe(afterCreate);
    timers.advance(250);
    expect(broadcasts.length).toBe(afterCreate + 1);
    expect(broadcasts[broadcasts.length - 1]?.totalVotes).toBe(3);
  });
});

describe("PollManager.close / clear", () => {
  it("picks the winner by votes, ties go to the first option, and announces once", () => {
    const { manager, announcements, broadcasts } = setup();
    manager.handleEvent(chat("1", "u1"));
    manager.handleEvent(chat("2", "u2"));
    manager.handleEvent(chat("3", "u3"));
    manager.handleEvent(chat("1", "u4"));
    const closed = manager.close();
    expect(closed?.status).toBe("closed");
    expect(closed?.winnerKey).toBe("1");
    expect(announcements.length).toBe(1);
    expect(announcements[0]?.text).toContain("Uno");
    expect(announcements[0]?.text).toContain("2 de 4");
    // Idempotent: closing again does not re-announce.
    manager.close();
    expect(announcements.length).toBe(1);
    // Votes are ignored once closed.
    expect(manager.handleEvent(chat("2", "u9"))).toBe(false);
    // Last broadcast is the closed state.
    expect(broadcasts[broadcasts.length - 1]?.status).toBe("closed");
  });

  it("announces a tie in favour of the first option and no votes without winner", () => {
    const { manager, announcements } = setup({
      options: [{ label: "A" }, { label: "B" }],
    });
    const closed = manager.close();
    expect(closed?.winnerKey).toBeUndefined();
    expect(announcements[0]?.text).toContain("sin votos");
    manager.create({ question: "otra?", options: [{ label: "A" }, { label: "B" }] });
    manager.handleEvent(chat("1", "u1"));
    manager.handleEvent(chat("2", "u2"));
    const tie = manager.close();
    expect(tie?.winnerKey).toBe("1");
  });

  it("clear() broadcasts null so overlays hide", () => {
    const { manager, broadcasts, timers } = setup({ durationSec: 60 });
    manager.clear();
    expect(manager.state).toBeNull();
    expect(broadcasts[broadcasts.length - 1]).toBeNull();
    // Auto-close timer is gone.
    timers.advance(60_000);
    expect(manager.state).toBeNull();
  });

  it("a new poll replaces the running one and cancels its timers", () => {
    const { manager, timers, broadcasts } = setup({ durationSec: 60 });
    const second = manager.create({ question: "segunda?", options: [{ label: "X" }, { label: "Y" }] });
    expect(second.id).not.toBe(broadcasts[0]?.id);
    timers.advance(60_000);
    // The first poll's timer must not close the second one early.
    expect(manager.state?.status).toBe("open");
  });
});
