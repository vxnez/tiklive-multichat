/**
 * PointsStore: what each event is worth, the chat cooldown, likes, gifts, admin changes, and the
 * file-backed store (batched writes, writes on close, restarts, a corrupt file, a failed write).
 */
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_POINTS_SETTINGS,
  type LiveEvent,
  type LiveUser,
  type Platform,
  type PointsSettings,
  type UnifiedEvent,
  type UnifiedUser,
} from "@tiklive/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerFile, layerMemory, PointsStore, PointsWriteError } from "./PointsStore.ts";
import { makeStore, type Persistence } from "./store.ts";

const USER = "streamer";
const OTHER = "other";

const user = (userId: string, nickname = `Name ${userId}`, uniqueId = `handle${userId}`): LiveUser => ({
  userId,
  uniqueId,
  nickname,
  profilePictureUrl: `https://img.example/${userId}.jpg`,
});

const chat = (userId: string, comment = "hello", who: LiveUser = user(userId)): LiveEvent => ({
  type: "chat",
  timestamp: 0,
  user: who,
  comment,
  emotes: [],
});

const gift = (userId: string, totalDiamonds: number, streaking = false): LiveEvent => ({
  type: "gift",
  timestamp: 0,
  user: user(userId),
  giftId: 1,
  giftName: "Rose",
  giftImageUrl: "",
  diamondCount: totalDiamonds,
  repeatCount: 1,
  streaking,
  totalDiamonds,
  groupId: "g",
});

const like = (userId: string, likeCount: number): LiveEvent => ({
  type: "like",
  timestamp: 0,
  user: user(userId),
  likeCount,
  totalLikeCount: likeCount,
});

const follow = (userId: string, who: LiveUser = user(userId)): LiveEvent => ({
  type: "follow",
  timestamp: 0,
  user: who,
});
const share = (userId: string): LiveEvent => ({ type: "share", timestamp: 0, user: user(userId) });
const joinEvent = (userId: string): LiveEvent => ({ type: "join", timestamp: 0, user: user(userId) });
const subscribe = (userId: string): LiveEvent => ({
  type: "subscribe",
  timestamp: 0,
  user: user(userId),
  subMonth: 1,
});

/** Points of one viewer, or undefined when they have none yet. */
const pointsOf = (store: PointsStore["Service"], userId: string) =>
  Effect.map(store.get(USER, userId), (viewer) => (Option.isSome(viewer) ? viewer.value.points : undefined));

const settingsWith = (patch: Partial<PointsSettings>): PointsSettings => ({
  ...DEFAULT_POINTS_SETTINGS,
  ...patch,
});

describe("PointsStore: what events are worth", () => {
  it.effect("awards the default points for each kind of event", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chat("1"));
      yield* store.record(USER, follow("1"));
      yield* store.record(USER, share("1"));
      yield* store.record(USER, subscribe("1"));
      yield* store.record(USER, joinEvent("1"));
      // 1 (chat) + 50 (follow) + 20 (share) + 200 (subscribe) + 0 (join)
      expect(yield* pointsOf(store, "1")).toBe(271);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("gives coins times perCoin for a finished gift, and records the coins", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, gift("1", 30));
      expect(yield* pointsOf(store, "1")).toBe(300);
      const viewer = yield* store.get(USER, "1");
      expect(Option.getOrThrow(viewer).coins).toBe(30);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("counts a combo once, when it ends (streaking: false)", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, gift("1", 1, true));
      yield* store.record(USER, gift("1", 2, true));
      expect(yield* pointsOf(store, "1")).toBe(0);
      yield* store.record(USER, gift("1", 3, false));
      expect(yield* pointsOf(store, "1")).toBe(30);
      expect(Option.getOrThrow(yield* store.get(USER, "1")).coins).toBe(3);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("gives chat points at most once per cooldown, but counts every message", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chat("1"));
      yield* TestClock.adjust("30 seconds");
      yield* store.record(USER, chat("1"));
      yield* store.record(USER, chat("1"));
      const viewer = Option.getOrThrow(yield* store.get(USER, "1"));
      expect(viewer.points).toBe(1);
      expect(viewer.messages).toBe(3);

      yield* TestClock.adjust("30 seconds");
      yield* store.record(USER, chat("1"));
      expect(yield* pointsOf(store, "1")).toBe(2);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("gives chat points on every message when the cooldown is 0", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.updateSettings(USER, settingsWith({ messageCooldownSeconds: 0 }));
      yield* store.record(USER, chat("1"));
      yield* store.record(USER, chat("1"));
      expect(yield* pointsOf(store, "1")).toBe(2);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("adds likes up across batches, so 20 likes are one point", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, like("1", 15));
      expect(yield* pointsOf(store, "1")).toBe(0);
      yield* store.record(USER, like("1", 10));
      expect(yield* pointsOf(store, "1")).toBe(1);
      // 5 left over from before, plus 15 more: one more point, 0 left over.
      yield* store.record(USER, like("1", 15));
      expect(yield* pointsOf(store, "1")).toBe(2);
      yield* store.record(USER, like("1", 19));
      expect(yield* pointsOf(store, "1")).toBe(2);
      yield* store.record(USER, like("1", 1));
      expect(yield* pointsOf(store, "1")).toBe(3);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("ignores events without a real user id", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, follow("0"));
      yield* store.record(USER, follow("", user("")));
      yield* store.record(USER, { type: "viewers", timestamp: 0, viewerCount: 5, topViewers: [] });
      yield* store.record(USER, { type: "streamEnd", timestamp: 0, reason: "ended" });
      const board = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "" });
      expect(board.total).toBe(0);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("doesn't add viewers who only joined while joins earn nothing", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, joinEvent("1"));
      expect(yield* pointsOf(store, "1")).toBeUndefined();
      // Someone already on the board still counts as seen.
      yield* store.record(USER, chat("2"));
      yield* store.record(USER, joinEvent("2"));
      expect(yield* pointsOf(store, "2")).toBe(1);
      // When joins are worth points, a join adds the viewer.
      yield* store.updateSettings(USER, settingsWith({ perJoin: 5 }));
      yield* store.record(USER, joinEvent("3"));
      expect(yield* pointsOf(store, "3")).toBe(5);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("follows the latest nickname and picture", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chat("1"));
      yield* store.record(USER, chat("1", "hi", user("1", "New name", "newhandle")));
      const viewer = Option.getOrThrow(yield* store.get(USER, "1"));
      expect(viewer).toMatchObject({ nickname: "New name", uniqueId: "newhandle", points: 1 });
      expect(viewer.lastSeen).toBeGreaterThanOrEqual(viewer.firstSeen);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("keeps each streamer's points apart", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record("alpha", follow("1"));
      expect(Option.isNone(yield* store.get("beta", "1"))).toBe(true);
      expect(Option.getOrThrow(yield* store.get("alpha", "1")).points).toBe(50);
    }).pipe(Effect.provide(layerMemory)),
  );
});

describe("PointsStore: leaderboard and settings", () => {
  it.effect("sorts by points, pages, and filters by name or handle without case", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, follow("1")); // 50
      yield* store.record(USER, follow("2", user("2", "Alice", "alice_x"))); // 50, same time as 1
      yield* TestClock.adjust("1 second");
      yield* store.record(USER, follow("3", user("3", "Bob", "bobby"))); // 50, arrived later
      yield* store.record(USER, gift("4", 10)); // 100

      const all = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "" });
      expect(all.total).toBe(4);
      expect(all.viewers.map((v) => v.userId)).toEqual(["4", "1", "2", "3"]);

      const page = yield* store.leaderboard(USER, { limit: 2, offset: 1, query: "" });
      expect(page.viewers.map((v) => v.userId)).toEqual(["1", "2"]);
      expect(page.total).toBe(4);

      const byName = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "  ALICE " });
      expect(byName.viewers.map((v) => v.userId)).toEqual(["2"]);
      expect(byName.total).toBe(1);

      const byHandle = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "bobby" });
      expect(byHandle.viewers.map((v) => v.userId)).toEqual(["3"]);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("starts with the default settings and returns the ones that were saved", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      expect(yield* store.settings(USER)).toEqual(DEFAULT_POINTS_SETTINGS);
      const next = settingsWith({ perFollow: 5, likesPerPoint: 1 });
      expect(yield* store.updateSettings(USER, next)).toEqual(next);
      expect(yield* store.settings(USER)).toEqual(next);

      yield* store.record(USER, follow("1"));
      yield* store.record(USER, like("1", 3));
      expect(yield* pointsOf(store, "1")).toBe(8);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("adjusts by delta and never goes below 0", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, follow("1"));
      const up = yield* store.adjust(USER, "1", { delta: 10 });
      expect(Option.getOrThrow(up).points).toBe(60);
      const down = yield* store.adjust(USER, "1", { delta: -1000 });
      expect(Option.getOrThrow(down).points).toBe(0);
      expect(yield* pointsOf(store, "1")).toBe(0);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("sets the total", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, follow("1"));
      expect(Option.getOrThrow(yield* store.adjust(USER, "1", { set: 7 })).points).toBe(7);
      expect(yield* pointsOf(store, "1")).toBe(7);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("returns None when adjusting a viewer with no points", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      expect(Option.isNone(yield* store.adjust(USER, "nobody", { delta: 5 }))).toBe(true);
      expect(Option.isNone(yield* store.get(USER, "nobody"))).toBe(true);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("reset clears every viewer but keeps the settings", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      const next = settingsWith({ perFollow: 9 });
      yield* store.updateSettings(USER, next);
      yield* store.record(USER, follow("1"));
      yield* store.record(USER, follow("2"));
      yield* store.reset(USER);
      expect((yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "" })).total).toBe(0);
      expect(yield* store.settings(USER)).toEqual(next);
    }).pipe(Effect.provide(layerMemory)),
  );
});

// ---- the file-backed store ----

/** A fresh directory, removed when the test ends. */
const withTempDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "tiklive-points-")));
    return yield* body(dir).pipe(
      Effect.ensuring(Effect.promise(() => rm(dir, { recursive: true, force: true }))),
    );
  });

type OnDisk = { settings: PointsSettings; viewers: Array<{ userId: string; points: number }> };

const onDisk = (dir: string) =>
  Effect.promise(async () => {
    try {
      return JSON.parse(await readFile(join(dir, "points", `${USER}.json`), "utf8")) as {
        settings: PointsSettings;
        viewers: Array<{ userId: string; points: number }>;
      };
    } catch {
      return undefined;
    }
  });

/**
 * Real-time budget for the disk-polling helpers below. The fake clock moves the flush timer,
 * but the file write itself is real I/O scheduled by the OS; under full-suite load that can
 * take far longer than a couple of seconds. The deadline only bounds how long we wait — the
 * assertions on what is read stay exactly as strict as before.
 */
const DISK_WAIT_MS = 20_000;

/** Poll interval while waiting for real file I/O. */
const DISK_POLL_MS = 10;

/**
 * Like `onDisk`, but waits in real time for the write. The fake clock moves the flush timer,
 * and the file write itself is real I/O that finishes on its own schedule.
 */
const onDiskSoon = (dir: string) =>
  Effect.promise(async () => {
    const deadline = Date.now() + DISK_WAIT_MS;
    for (;;) {
      try {
        return JSON.parse(await readFile(join(dir, "points", `${USER}.json`), "utf8")) as {
          settings: PointsSettings;
          viewers: Array<{ userId: string; points: number }>;
        };
      } catch {
        if (Date.now() >= deadline) return undefined;
        await new Promise((resolve) => setTimeout(resolve, DISK_POLL_MS));
      }
    }
  });

/** The raw text of the streamer's file, once `ready` accepts it. Waits in real time, like `onDiskSoon`. */
const textOnDiskSoon = (dir: string, ready: (text: string) => boolean) =>
  Effect.promise(async () => {
    const deadline = Date.now() + DISK_WAIT_MS;
    for (;;) {
      const text = await readFile(join(dir, "points", `${USER}.json`), "utf8").catch(() => undefined);
      if (text !== undefined && ready(text)) return text;
      if (Date.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, DISK_POLL_MS));
    }
  });

/**
 * Waits for the parsed streamer's file like `onDiskSoon`, but keeps advancing the fake clock
 * while it waits. A flush that is still writing when the test calls `TestClock.adjust` re-arms
 * its sleep afterwards, so under full-suite load a single adjust can land in that gap and the
 * next flush never fires.
 */
const parsedOnDiskAfterFlush = (dir: string, ready: (saved: OnDisk) => boolean) =>
  Effect.gen(function* () {
    const deadline = Date.now() + DISK_WAIT_MS;
    for (;;) {
      yield* TestClock.adjust("5 seconds");
      const saved = yield* Effect.promise(() =>
        readFile(join(dir, "points", `${USER}.json`), "utf8").then(
          (text) => JSON.parse(text) as OnDisk,
          () => undefined,
        ),
      );
      if (saved && ready(saved)) return saved;
      if (Date.now() >= deadline) return undefined;
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, DISK_POLL_MS)));
    }
  });

describe("PointsStore in a file", () => {
  it.effect(
    "writes a streamer's points about 5 seconds after they change, not per event",
    () =>
      Effect.scoped(
        withTempDir((dir) =>
          Effect.gen(function* () {
            yield* Effect.gen(function* () {
              const store = yield* PointsStore;
              yield* store.record(USER, follow("1"));
              yield* store.record(USER, follow("2"));
              expect(yield* onDisk(dir)).toBeUndefined();
              yield* TestClock.adjust("4 seconds");
              expect(yield* onDisk(dir)).toBeUndefined();
              yield* TestClock.adjust("1 second");
              const saved = yield* onDiskSoon(dir);
              expect(saved?.viewers.map((v) => [v.userId, v.points])).toEqual([
                ["1", 50],
                ["2", 50],
              ]);
            }).pipe(Effect.provide(layerFile(dir)));
          }),
        ),
      ),
    30_000,
  );

  it.effect("writes pending points when the server stops, before the next timer", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const store = yield* PointsStore;
              yield* store.record(USER, follow("1"));
            }).pipe(Effect.provide(layerFile(dir))),
          );
          expect(yield* onDisk(dir)).toMatchObject({ viewers: [{ userId: "1", points: 50 }] });
        }),
      ),
    ),
  );

  it.effect("keeps points, settings and cooldowns across a restart", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const store = yield* PointsStore;
              yield* store.updateSettings(USER, settingsWith({ perFollow: 3, likesPerPoint: 10 }));
              yield* store.record(USER, chat("1"));
              yield* store.record(USER, like("1", 7));
            }).pipe(Effect.provide(layerFile(dir))),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const store = yield* PointsStore;
              expect(yield* store.settings(USER)).toMatchObject({ perFollow: 3, likesPerPoint: 10 });
              expect(yield* pointsOf(store, "1")).toBe(1);
              // Still inside the chat cooldown from before the restart.
              yield* store.record(USER, chat("1"));
              expect(yield* pointsOf(store, "1")).toBe(1);
              // The 7 likes carried over: 3 more make 10, which is one more point.
              yield* store.record(USER, like("1", 3));
              expect(yield* pointsOf(store, "1")).toBe(2);
            }).pipe(Effect.provide(layerFile(dir))),
          );
        }),
      ),
    ),
  );

  it.effect("writes adjustments and resets at once", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const store = yield* PointsStore;
            yield* store.record(USER, follow("1"));
            yield* store.adjust(USER, "1", { set: 99 });
            expect(yield* onDisk(dir)).toMatchObject({ viewers: [{ userId: "1", points: 99 }] });
            yield* store.reset(USER);
            expect(yield* onDisk(dir)).toMatchObject({ viewers: [] });
          }).pipe(Effect.provide(layerFile(dir)));
        }),
      ),
    ),
  );

  it.effect("moves a corrupt file aside and starts that streamer empty", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => mkdir(join(dir, "points"), { recursive: true }));
          yield* Effect.promise(() => writeFile(join(dir, "points", `${USER}.json`), "{ not json"));
          yield* Effect.gen(function* () {
            const store = yield* PointsStore;
            expect((yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "" })).total).toBe(0);
          }).pipe(Effect.provide(layerFile(dir)));
          const files = yield* Effect.promise(() => readdir(join(dir, "points")));
          expect(files.some((name) => /^streamer\.json\.broken-\d+$/.test(name))).toBe(true);
          expect(files).not.toContain(`${USER}.json`);
        }),
      ),
    ),
  );

  it.effect("keeps the old totals when an adjustment can't be written", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          // A regular file where the points folder should be: nothing can be written there.
          yield* Effect.promise(() => writeFile(join(dir, "points"), "x"));
          const store = yield* PointsStore;
          const failed = yield* Effect.flip(store.reset(USER));
          expect(failed).toBeInstanceOf(PointsWriteError);
          expect(failed.message).toContain("Could not save points");
          expect(Option.isNone(yield* store.get(USER, "1"))).toBe(true);
        }).pipe(Effect.provide(layerFile(dir))),
      ),
    ),
  );

  it.effect(
    "saves compact JSON, and still loads a pretty-printed file from before",
    () =>
      Effect.scoped(
        withTempDir((dir) =>
          Effect.gen(function* () {
            // A file written by an older version: indented, one viewer with 7 points.
            const older = {
              userId: "1",
              uniqueId: "handle1",
              nickname: "Name 1",
              profilePictureUrl: "https://img.example/1.jpg",
              points: 7,
              coins: 0,
              messages: 0,
              firstSeen: 1,
              lastSeen: 1,
              likeCarry: 0,
              lastChatAt: null,
            };
            yield* Effect.promise(() => mkdir(join(dir, "points"), { recursive: true }));
            yield* Effect.promise(() =>
              writeFile(
                join(dir, "points", `${USER}.json`),
                JSON.stringify({ settings: DEFAULT_POINTS_SETTINGS, viewers: [older] }, null, 2),
              ),
            );
            yield* Effect.gen(function* () {
              const store = yield* PointsStore;
              expect(yield* pointsOf(store, "1")).toBe(7);
              yield* store.record(USER, follow("1"));
              yield* TestClock.adjust("5 seconds");
            }).pipe(Effect.provide(layerFile(dir)));

            // The rewrite is the only file with no indentation in it.
            const text = yield* textOnDiskSoon(dir, (saved) => !saved.includes("\n  "));
            expect(text?.endsWith("\n")).toBe(true);
            expect(text?.trimEnd().includes("\n")).toBe(false);
            expect(JSON.parse(text ?? "null")).toMatchObject({ viewers: [{ userId: "1", points: 57 }] });
          }),
        ),
      ),
    30_000,
  );

  it.effect(
    "retries a write that failed on the next flush",
    () =>
      Effect.scoped(
        withTempDir((dir) =>
          Effect.gen(function* () {
            // A regular file where the points folder should be: writes fail until it's removed.
            yield* Effect.promise(() => writeFile(join(dir, "points"), "x"));
            yield* Effect.gen(function* () {
              const store = yield* PointsStore;
              yield* store.record(USER, follow("1"));
              // The flush fails in the background. The reset waits for that write to finish, so the
              // failure has happened before the folder is fixed. The reset fails too, and changes nothing.
              yield* TestClock.adjust("5 seconds");
              yield* Effect.flip(store.reset(USER));
              yield* Effect.promise(() => rm(join(dir, "points")));

              yield* TestClock.adjust("5 seconds");
              expect(yield* onDiskSoon(dir)).toMatchObject({ viewers: [{ userId: "1", points: 50 }] });
            }).pipe(Effect.provide(layerFile(dir)));
          }),
        ),
      ),
    30_000,
  );

  it.effect(
    "keeps the newest totals on disk across dashboard changes and timed flushes",
    () =>
      Effect.scoped(
        withTempDir((dir) =>
          Effect.gen(function* () {
            yield* Effect.gen(function* () {
              const store = yield* PointsStore;
              yield* store.record(USER, follow("1"));
              yield* TestClock.adjust("5 seconds");
              expect(yield* parsedOnDiskAfterFlush(dir, (saved) => saved.viewers.length === 1)).toBeDefined();

              yield* store.adjust(USER, "1", { set: 99 });
              expect(yield* onDisk(dir)).toMatchObject({ viewers: [{ userId: "1", points: 99 }] });

              yield* store.record(USER, follow("2"));
              yield* TestClock.adjust("5 seconds");
              const second = yield* parsedOnDiskAfterFlush(dir, (saved) => saved.viewers.length === 2);
              expect(second?.viewers.map((v) => [v.userId, v.points])).toEqual([
                ["1", 99],
                ["2", 50],
              ]);

              yield* store.reset(USER);
              expect(yield* onDisk(dir)).toMatchObject({ viewers: [] });

              yield* store.record(USER, follow("3"));
              yield* TestClock.adjust("5 seconds");
              const third = yield* parsedOnDiskAfterFlush(dir, (saved) => saved.viewers.length === 1);
              expect(third?.viewers.map((v) => [v.userId, v.points])).toEqual([["3", 50]]);
            }).pipe(Effect.provide(layerFile(dir)));
          }),
        ),
      ),
    30_000,
  );
});

// ---- a flush and a dashboard change waiting for the write lock ----

/**
 * Run newly woken work before the current fiber continues. In particular, releasing a semaphore
 * schedules its waiters; yielding at that point exposes a save whose version is recorded too late.
 * This uses only the Scheduler API, without inspecting the store or the runtime's private state.
 */
const handoffScheduler = (): Scheduler.Scheduler & { readonly settle: Effect.Effect<void> } => {
  const dispatcher = new Scheduler.MixedScheduler("sync").makeDispatcher();
  let handoff = false;
  const controlled: Scheduler.SchedulerDispatcher = {
    scheduleTask: (task, priority) => {
      handoff = true;
      dispatcher.scheduleTask(() => {
        handoff = false;
        task();
      }, priority);
    },
    flush: () => dispatcher.flush(),
  };
  return {
    executionMode: "async",
    shouldYield: () => handoff,
    makeDispatcher: () => controlled,
    // Drain all runnable work to suspension, rather than guessing how many yields it needs.
    settle: Effect.sync(() => dispatcher.flush()),
  };
};

/**
 * A disk that keeps every write in order. The first write of `hold.username` waits on `hold.release`,
 * and the dashboard save has its own gate, so the flush can queue behind it before it finishes.
 */
const fakeDisk = (hold: {
  username: string;
  entered: Deferred.Deferred<void>;
  release: Deferred.Deferred<void>;
  changeEntered: Deferred.Deferred<void>;
  changeRelease: Deferred.Deferred<void>;
}) => {
  const writes: Array<{ username: string; points: Array<[string, number]> }> = [];
  let held = true;
  return {
    writes,
    persistence: {
      load: () => Effect.succeed(undefined),
      save: (username, stored) =>
        Effect.gen(function* () {
          if (held && username === hold.username) {
            held = false;
            yield* Deferred.succeed(hold.entered, undefined);
            yield* Deferred.await(hold.release);
          }
          if (username === USER && stored.viewers[0]?.points === 99) {
            yield* Deferred.succeed(hold.changeEntered, undefined);
            yield* Deferred.await(hold.changeRelease);
          }
          writes.push({ username, points: stored.viewers.map((viewer) => [viewer.userId, viewer.points]) });
        }),
    } satisfies Persistence,
  };
};

describe("PointsStore: a dashboard change and a flush", () => {
  it.effect("never overwrites a dashboard save with an older flush snapshot at write-lock handoff", () => {
    const scheduler = handoffScheduler();
    return Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const changeEntered = yield* Deferred.make<void>();
      const changeRelease = yield* Deferred.make<void>();
      const disk = fakeDisk({ username: OTHER, entered, release, changeEntered, changeRelease });

      yield* Effect.scoped(
        Effect.gen(function* () {
          // The flush snapshots both boards (USER at version 1, 50 points), then holds OTHER's save.
          const store = yield* makeStore(disk.persistence, true);
          yield* store.record(OTHER, follow("9"));
          yield* store.record(USER, follow("1"));
          yield* TestClock.adjust("5 seconds");
          yield* Deferred.await(entered);

          // Queue version 2 (99 points) behind OTHER. The scheduler hands the write lock to it
          // before the flush can start saving its old USER snapshot.
          const change = yield* Effect.forkChild(store.adjust(USER, "1", { set: 99 }));
          yield* scheduler.settle;
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(changeEntered);
          // Keep the dashboard save blocked until the flush has queued behind its write lock.
          yield* scheduler.settle;
          yield* Deferred.succeed(changeRelease, undefined);
          yield* Fiber.join(change);
          yield* scheduler.settle;

          // Releasing the dashboard's write lock wakes the old flush BEFORE commit continues.
          // It must already know version 2 is saved, or it overwrites 99 points with 50.
          expect(disk.writes.filter((write) => write.username === USER)).toEqual([
            { username: USER, points: [["1", 99]] },
          ]);
          expect(Option.getOrThrow(yield* store.get(USER, "1")).points).toBe(99);
        }),
      );
      // Scope close runs another flush. Already saved boards must not be written again.
      expect(disk.writes).toEqual([
        { username: OTHER, points: [["9", 50]] },
        { username: USER, points: [["1", 99]] },
      ]);
    }).pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
  });

  it.effect("records during a blocked flush and saves the newer version when the scope closes", () => {
    const scheduler = handoffScheduler();
    return Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const close = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<PointsStore["Service"]>();
      const writes: Array<number | undefined> = [];
      let first = true;
      const persistence: Persistence = {
        load: () => Effect.succeed(undefined),
        save: (_, stored) =>
          Effect.gen(function* () {
            if (first) {
              first = false;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            writes.push(stored.viewers[0]?.points);
          }),
      };
      const owner = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            const store = yield* makeStore(persistence, true);
            yield* Deferred.succeed(ready, store);
            yield* Deferred.await(close);
          }),
        ),
      );
      const store = yield* Deferred.await(ready);
      yield* store.record(USER, follow("1"));
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(entered);

      // This must complete while save is still blocked. Its newer version remains dirty.
      yield* store.record(USER, follow("1"));
      yield* Deferred.succeed(close, undefined);
      yield* scheduler.settle;
      // The finalizer is now waiting for the timer's write, with its own newer snapshot.
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(owner);
      expect(writes).toEqual([50, 100]);
    }).pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
  });
});

describe("PointsStore contention and ranking", () => {
  it.effect("records and reads another streamer while a dashboard save is blocked", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const store = yield* makeStore(
          {
            load: () => Effect.succeed(undefined),
            save: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          },
          false,
        );
        yield* store.record(USER, follow("1"));
        const change = yield* store.adjust(USER, "1", { set: 99 }).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        // Both must finish before the first streamer's disk save is released.
        yield* store.record(OTHER, follow("2"));
        expect(Option.getOrThrow(yield* store.get(OTHER, "2")).points).toBe(50);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(change);
        expect(yield* pointsOf(store, "1")).toBe(99);
      }),
    ),
  );

  it.effect("returns correctly ranked pages and totals with ties, search and large offsets", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      // Vary insertion order and points; lexical user IDs break equal-time ties.
      const ids = ["9", "2", "5", "1", "8", "3", "7", "4", "6", "12"];
      for (const id of ids) yield* store.record(USER, gift(id, (Number(id) % 3) + 1));
      const expected = ["2", "5", "8", "1", "4", "7", "12", "3", "6", "9"];
      for (const offset of [0, 2, 7, 10, 1000]) {
        const page = yield* store.leaderboard(USER, { limit: 3, offset, query: "" });
        expect(page.total).toBe(10);
        expect(page.viewers.map((v) => v.userId)).toEqual(expected.slice(offset, offset + 3));
      }
      const filtered = yield* store.leaderboard(USER, { limit: 2, offset: 0, query: "  NAME 5 " });
      expect(filtered.total).toBe(1);
      expect(filtered.viewers.map((v) => v.userId)).toEqual(["5"]);
    }).pipe(Effect.provide(layerMemory)),
  );
});

describe("PointsStore multi-platform support", () => {
  const userWithPlatform = (userId: string, platform: "tiktok" | "twitch" | "kick" | "youtube") => ({
    userId,
    uniqueId: `handle${userId}`,
    nickname: `Name ${userId}`,
    profilePictureUrl: `https://img.example/${userId}.jpg`,
    platform,
  });

  const chatEvent = (
    userId: string,
    platform: "tiktok" | "twitch" | "kick" | "youtube",
    comment = "hello",
  ): LiveEvent => ({
    type: "chat",
    timestamp: 0,
    user: userWithPlatform(userId, platform) as LiveUser,
    comment,
    emotes: [],
  });

  const _followEvent = (userId: string, platform: "tiktok" | "twitch" | "kick" | "youtube"): LiveEvent => ({
    type: "follow",
    timestamp: 0,
    user: userWithPlatform(userId, platform) as LiveUser,
  });

  it.effect("accumulates points separately per platform for same userId", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      // Same userId on different platforms should be tracked separately
      yield* store.record(USER, chatEvent("1", "tiktok"));
      yield* store.record(USER, chatEvent("1", "twitch"));
      yield* store.record(USER, chatEvent("1", "kick"));
      yield* store.record(USER, chatEvent("1", "youtube"));

      const tiktokPoints = Option.getOrThrow(yield* store.get(USER, "1", "tiktok"));
      const twitchPoints = Option.getOrThrow(yield* store.get(USER, "1", "twitch"));
      const kickPoints = Option.getOrThrow(yield* store.get(USER, "1", "kick"));
      const youtubePoints = Option.getOrThrow(yield* store.get(USER, "1", "youtube"));

      // Each platform gets 1 point for chat (default perMessage=1)
      expect(tiktokPoints.points).toBe(1);
      expect(twitchPoints.points).toBe(1);
      expect(kickPoints.points).toBe(1);
      expect(youtubePoints.points).toBe(1);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("leaderboard filters by platform", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chatEvent("1", "tiktok"));
      yield* store.record(USER, chatEvent("2", "tiktok"));
      yield* store.record(USER, chatEvent("1", "twitch"));
      yield* store.record(USER, chatEvent("1", "kick"));

      const all = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "" });
      const tiktok = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "", platform: "tiktok" });
      const twitch = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "", platform: "twitch" });
      const kick = yield* store.leaderboard(USER, { limit: 10, offset: 0, query: "", platform: "kick" });
      const youtube = yield* store.leaderboard(USER, {
        limit: 10,
        offset: 0,
        query: "",
        platform: "youtube",
      });

      expect(all.total).toBe(4);
      expect(tiktok.total).toBe(2);
      expect(twitch.total).toBe(1);
      expect(kick.total).toBe(1);
      expect(youtube.total).toBe(0);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("adjust and debit work per platform", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chatEvent("1", "tiktok")); // 1 point
      yield* store.record(USER, chatEvent("1", "twitch")); // 1 point

      // Adjust TikTok user
      const adjusted = Option.getOrThrow(yield* store.adjust(USER, "1", { delta: 100 }, "tiktok"));
      expect(adjusted.points).toBe(101);

      // Twitch user unchanged
      const twitchUser = Option.getOrThrow(yield* store.get(USER, "1", "twitch"));
      expect(twitchUser.points).toBe(1);

      // Debit TikTok user
      const debited = yield* store.debit(USER, "1", 50, "tiktok");
      if (debited._tag === "debited") {
        expect(debited.viewer.points).toBe(51);
      } else {
        throw new Error("Expected debited");
      }

      // Debit Twitch user
      const debitedTwitch = yield* store.debit(USER, "1", 50, "twitch");
      expect(debitedTwitch._tag).toBe("insufficient");
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("reset with platform only clears that platform", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chatEvent("1", "tiktok"));
      yield* store.record(USER, chatEvent("1", "twitch"));
      yield* store.record(USER, chatEvent("2", "tiktok"));

      // Reset only TikTok
      yield* store.reset(USER, "tiktok");

      const tiktokUser1 = yield* store.get(USER, "1", "tiktok");
      const tiktokUser2 = yield* store.get(USER, "2", "tiktok");
      const twitchUser1 = Option.getOrThrow(yield* store.get(USER, "1", "twitch"));

      expect(Option.isSome(tiktokUser1)).toBe(false);
      expect(Option.isSome(tiktokUser2)).toBe(false);
      expect(twitchUser1.points).toBe(1);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("reset without platform clears all platforms", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chatEvent("1", "tiktok"));
      yield* store.record(USER, chatEvent("1", "twitch"));

      yield* store.reset(USER);

      const tiktok = yield* store.get(USER, "1", "tiktok");
      const twitch = yield* store.get(USER, "1", "twitch");
      expect(Option.isSome(tiktok)).toBe(false);
      expect(Option.isSome(twitch)).toBe(false);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("viewerPoints includes platform field", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.record(USER, chatEvent("1", "kick"));
      const viewer = Option.getOrThrow(yield* store.get(USER, "1", "kick"));
      expect(viewer.platform).toBe("kick");
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("legacy data without platform defaults to tiktok", () =>
    Effect.gen(function* () {
      // Simulate loading legacy data by directly testing the store's fromStored behavior
      // This is tested via the file-backed layer
      yield* Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), "points-test-")), catch: () => "" });
      const persistence: Persistence = {
        load: () =>
          Effect.succeed({
            settings: DEFAULT_POINTS_SETTINGS,
            viewers: [
              // Legacy viewer without platform field
              {
                userId: "1",
                uniqueId: "handle1",
                nickname: "Legacy",
                profilePictureUrl: "",
                points: 100,
                coins: 0,
                messages: 10,
                firstSeen: 0,
                lastSeen: 0,
                likeCarry: 0,
                lastChatAt: null,
              },
            ],
          }),
        save: () => Effect.void,
      };
      const store = yield* makeStore(persistence, false);
      const viewer = Option.getOrThrow(yield* store.get(USER, "1", "tiktok"));
      expect(viewer.points).toBe(100);
      expect(viewer.platform).toBe("tiktok");
    }),
  );
});

describe("PointsStore: recordUnified (multichat live simulation)", () => {
  const uUser = (username: string, platform: Platform): UnifiedUser => ({
    platform,
    username,
    displayName: username,
    badges: [],
  });

  const uChat = (username: string, platform: Platform = "twitch", text = "hola"): UnifiedEvent => ({
    type: "chat",
    id: `${platform}:u-${username}-chat`,
    platform,
    timestamp: 0,
    user: uUser(username, platform),
    source: {},
    metadata: {},
    message: { text, fragments: [{ type: "text", text }] },
  });

  const uGift = (
    username: string,
    coins: number,
    count: number,
    streaking = false,
    platform: Platform = "twitch",
  ): UnifiedEvent => ({
    type: "gift",
    id: `${platform}:u-${username}-gift`,
    platform,
    timestamp: 0,
    user: uUser(username, platform),
    source: {},
    metadata: {},
    gift: { id: "g", name: "Rosa", coins, count, totalCoins: coins * count, streaking },
  });

  const uLike = (username: string, count: number, platform: Platform = "twitch"): UnifiedEvent => ({
    type: "like",
    id: `${platform}:u-${username}-like`,
    platform,
    timestamp: 0,
    user: uUser(username, platform),
    source: {},
    metadata: {},
    count,
    total: count,
  });

  it.effect("a unified gift pays coins and points", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.recordUnified(USER, uGift("regalon", 50, 3));
      const viewer = Option.getOrThrow(yield* store.get(USER, "regalon", "twitch"));
      expect(viewer.coins).toBe(150);
      expect(viewer.points).toBe(1500);
      expect(viewer.platform).toBe("twitch");
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("a streaking gift only adds coins on its final event", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.recordUnified(USER, uGift("regalon", 1, 5, true));
      const streaking = Option.getOrThrow(yield* store.get(USER, "regalon", "twitch"));
      expect(streaking.points).toBe(0);
      yield* store.recordUnified(USER, uGift("regalon", 1, 6));
      const final = Option.getOrThrow(yield* store.get(USER, "regalon", "twitch"));
      expect(final.coins).toBe(6);
      expect(final.points).toBe(60);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("likes carry over likesPerPoint", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.recordUnified(USER, uLike("fana", 25));
      const viewer = Option.getOrThrow(yield* store.get(USER, "fana", "twitch"));
      expect(viewer.points).toBe(1);
      yield* store.recordUnified(USER, uLike("fana", 18));
      const next = Option.getOrThrow(yield* store.get(USER, "fana", "twitch"));
      expect(next.points).toBe(2);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("the chat cooldown gates repeated messages", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.recordUnified(USER, uChat("chatter"));
      yield* store.recordUnified(USER, uChat("chatter", "twitch", "otra vez"));
      const viewer = Option.getOrThrow(yield* store.get(USER, "chatter", "twitch"));
      expect(viewer.points).toBe(1);
      expect(viewer.messages).toBe(2);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("follow, share and subscribe pay their settings", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.recordUnified(USER, {
        type: "follow",
        id: "twitch:u-nuevo-follow",
        platform: "twitch",
        timestamp: 0,
        user: uUser("nuevo", "twitch"),
        source: {},
        metadata: {},
      });
      yield* store.recordUnified(USER, {
        type: "share",
        id: "kick:u-nuevo-share",
        platform: "kick",
        timestamp: 0,
        user: uUser("nuevo", "kick"),
        source: {},
        metadata: {},
      });
      yield* store.recordUnified(USER, {
        type: "subscribe",
        id: "youtube:u-nuevo-sub",
        platform: "youtube",
        timestamp: 0,
        user: uUser("nuevo", "youtube"),
        source: {},
        metadata: {},
        months: 1,
      });
      expect(Option.getOrThrow(yield* store.get(USER, "nuevo", "twitch")).points).toBe(50);
      expect(Option.getOrThrow(yield* store.get(USER, "nuevo", "kick")).points).toBe(20);
      expect(Option.getOrThrow(yield* store.get(USER, "nuevo", "youtube")).points).toBe(200);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("non-earning types are ignored", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.recordUnified(USER, {
        type: "system",
        id: "twitch:u-system",
        platform: "twitch",
        timestamp: 0,
        source: {},
        metadata: {},
        originalType: "simulation",
        text: "aviso",
      });
      const viewer = yield* store.get(USER, "fan", "twitch");
      expect(Option.isNone(viewer)).toBe(true);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("the same handle scores once per platform", () =>
    Effect.gen(function* () {
      const store = yield* PointsStore;
      yield* store.recordUnified(USER, uChat("ana", "twitch"));
      yield* store.recordUnified(USER, uChat("ana", "youtube"));
      expect(Option.getOrThrow(yield* store.get(USER, "ana", "twitch")).points).toBe(1);
      expect(Option.getOrThrow(yield* store.get(USER, "ana", "youtube")).points).toBe(1);
    }).pipe(Effect.provide(layerMemory)),
  );
});
