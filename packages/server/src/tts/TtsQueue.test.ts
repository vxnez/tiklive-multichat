import { describe, expect, it } from "@effect/vitest";
import type { SpeakStep, TtsQueueState, TtsSettings } from "@tiklive/contracts";
import { truncateToWords, TtsQueue, type TtsQueueItem, type TtsSubmitRequest } from "./TtsQueue.ts";

const step = (text: string, extra: Omit<SpeakStep, "kind" | "text"> = {}): SpeakStep => ({
  kind: "speak",
  text,
  ...extra,
});

const context = { source: "tiktok", ruleId: "r1", ruleName: "test", eventId: "e1" } as const;

const submit = (
  queue: TtsQueue,
  text: string,
  userKey = "user",
  platform: TtsSubmitRequest["platform"] = "tiktok",
  extra: Omit<SpeakStep, "kind" | "text"> = {},
) => queue.submit({ platform, userKey, step: step(text, extra), context });

interface Harness {
  readonly queue: TtsQueue;
  readonly dispatched: Array<TtsQueueItem>;
  readonly controls: Array<string>;
  readonly states: Array<TtsQueueState>;
  readonly advance: (ms: number) => void;
  readonly setSettings: (settings: TtsSettings) => void;
}

const harness = (initial: Partial<TtsSettings> = {}): Harness => {
  let nowMs = 1_000_000;
  let settings: TtsSettings = {
    enabled: true,
    policy: { maxChars: 180, dedupeWindowSec: 10 },
    profiles: {},
    ...initial,
  };
  const timers: Array<{ at: number; fn: () => void }> = [];
  const dispatched: Array<TtsQueueItem> = [];
  const controls: Array<string> = [];
  const states: Array<TtsQueueState> = [];
  const queue = new TtsQueue({
    settings: () => settings,
    dispatch: (item) => dispatched.push(item),
    control: (action) => controls.push(action),
    onState: (state) => states.push(state),
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const timer = { at: nowMs + ms, fn };
      timers.push(timer);
      return () => {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
      };
    },
  });
  return {
    queue,
    dispatched,
    controls,
    states,
    advance: (ms) => {
      nowMs += ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= nowMs).sort((a, b) => a.at - b.at);
        if (due.length === 0) return;
        for (const timer of due) {
          const index = timers.indexOf(timer);
          if (index >= 0) timers.splice(index, 1);
          timer.fn();
        }
      }
    },
    setSettings: (next) => {
      settings = next;
    },
  };
};

describe("TtsQueue", () => {
  it("dispatches FIFO, one item at a time, paced by the estimated duration", () => {
    const h = harness();
    expect(submit(h.queue, "first reading", "alice")).toBe("queued");
    expect(submit(h.queue, "second reading", "bob")).toBe("queued");
    expect(h.dispatched.map((item) => item.text)).toEqual(["first reading"]);
    expect(h.queue.state.pendingCount).toBe(1);
    expect(h.queue.state.speakingText).toBe("first reading");

    h.advance(30_000);
    expect(h.dispatched.map((item) => item.text)).toEqual(["first reading", "second reading"]);
    h.advance(30_000);
    expect(h.queue.state).toEqual({ pendingCount: 0, muted: false });
  });

  it("truncates to the word boundary within maxChars", () => {
    const h = harness({ policy: { maxChars: 20, dedupeWindowSec: 0 } });
    expect(submit(h.queue, "one two three four five six")).toBe("queued");
    expect(h.dispatched[0]?.text).toBe("one two three four");
    expect(truncateToWords("abcdefghij".repeat(5), 55).length).toBeLessThanOrEqual(50);
    expect(truncateToWords("hola", 180)).toBe("hola");
  });

  it("drops identical text inside the dedupe window and accepts it after", () => {
    const h = harness();
    expect(submit(h.queue, "nice stream", "alice")).toBe("queued");
    expect(submit(h.queue, "NICE   STREAM", "bob")).toBe("duplicate");
    h.advance(30_000); // let the first reading finish so the second slot is idle
    expect(submit(h.queue, "nice stream", "bob")).toBe("queued");
  });

  it("ignores dedupe when the window is zero", () => {
    const h = harness({ policy: { maxChars: 180, dedupeWindowSec: 0 } });
    expect(submit(h.queue, "again", "alice")).toBe("queued");
    expect(submit(h.queue, "again", "alice")).toBe("queued");
  });

  it("rate-limits repeats from the same user but not from other users", () => {
    const h = harness({ policy: { maxChars: 180, dedupeWindowSec: 0, ratePerUserSec: 30 } });
    expect(submit(h.queue, "hello one", "alice")).toBe("queued");
    expect(submit(h.queue, "hello two", "alice")).toBe("rate-limited");
    expect(submit(h.queue, "hello one", "bob")).toBe("queued");
  });

  it("skip interrupts the reading and dispatches the next one", () => {
    const h = harness();
    submit(h.queue, "long story", "alice");
    submit(h.queue, "next up", "bob");
    h.queue.skip();
    expect(h.controls).toEqual(["skip"]);
    expect(h.dispatched.map((item) => item.text)).toEqual(["long story", "next up"]);
    expect(h.queue.state.speakingText).toBe("next up");
  });

  it("clear empties the queue and interrupts the current reading", () => {
    const h = harness();
    submit(h.queue, "now speaking", "alice");
    submit(h.queue, "pending a", "bob");
    submit(h.queue, "pending b", "carol");
    h.queue.clear();
    expect(h.controls).toContain("clear");
    expect(h.queue.state).toEqual({ pendingCount: 0, muted: false });
    expect(h.dispatched.map((item) => item.text)).toEqual(["now speaking"]);
  });

  it("mute pauses dispatching, unmute resumes without losing the queue", () => {
    const h = harness();
    submit(h.queue, "while unmuted", "alice");
    h.queue.mute();
    expect(h.controls).toContain("mute");
    expect(h.queue.state.muted).toBe(true);
    expect(h.queue.state.speakingText).toBeUndefined();
    expect(submit(h.queue, "while muted", "bob")).toBe("queued");
    expect(h.dispatched.length).toBe(1);

    h.queue.unmute();
    expect(h.queue.state.muted).toBe(false);
    expect(h.dispatched.map((item) => item.text)).toEqual(["while unmuted", "while muted"]);
    // mute is idempotent and unmute does nothing while not muted.
    h.queue.unmute();
    h.advance(30_000);
    h.queue.mute();
    h.queue.mute();
    expect(h.controls.filter((control) => control === "mute")).toHaveLength(1);
  });

  it("applies per-platform voice profiles only to fields the step leaves open", () => {
    const h = harness({
      policy: { maxChars: 180, dedupeWindowSec: 0 },
      profiles: { tiktok: { voice: "piper:es", rate: 1.4, volume: 0.8 } },
    });
    submit(h.queue, "plain reading", "alice", "tiktok");
    submit(h.queue, "custom reading", "bob", "tiktok", { voice: "piper:mx" });
    submit(h.queue, "other platform", "carol", "twitch");
    h.advance(120_000);
    const [plain, custom, other] = h.dispatched;
    expect(plain?.step.voice).toBe("piper:es");
    expect(plain?.step.rate).toBe(1.4);
    expect(custom?.step.voice).toBe("piper:mx");
    expect(custom?.step.rate).toBe(1.4);
    expect(other?.step.voice).toBeUndefined();
    expect(other?.step.rate).toBeUndefined();
  });

  it("rejects empty text and reports state changes to listeners", () => {
    const h = harness();
    expect(submit(h.queue, "   ", "alice")).toBe("empty");
    expect(h.states).toHaveLength(0);
    submit(h.queue, "hello", "bob");
    expect(h.states.at(-1)).toEqual({ pendingCount: 0, speakingText: "hello", muted: false });
    h.advance(30_000);
    expect(h.states.at(-1)).toEqual({ pendingCount: 0, muted: false });
  });

  it("dispose drops timers and pending items", () => {
    const h = harness();
    submit(h.queue, "first", "alice");
    submit(h.queue, "second", "bob");
    h.queue.dispose();
    h.advance(60_000);
    expect(h.queue.state).toEqual({ pendingCount: 0, muted: false });
    expect(h.dispatched).toHaveLength(1);
  });
});
