/** Internal store implementation; intentionally absent from the package's public exports. */
import {
  DEFAULT_POINTS_SETTINGS,
  PointsSettings,
  ViewerPoints,
  type LiveEvent,
  type LiveUser,
  Platform,
  type UnifiedEvent,
} from "@tiklive/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { DebitResult, PointsStore, PointsWriteError } from "./PointsStore.ts";

/** Per-viewer state. `likeCarry` is the likes not yet worth a point; `lastChatAt` starts chat cooldowns. */
interface Viewer {
  userId: string;
  uniqueId: string;
  nickname: string;
  profilePictureUrl: string;
  points: number;
  coins: number;
  messages: number;
  firstSeen: number;
  lastSeen: number;
  likeCarry: number;
  lastChatAt: number | null;
  /** Platform the viewer belongs to. Defaults to "tiktok" for backward compatibility. */
  platform: Platform;
}

interface Board {
  settings: PointsSettings;
  viewers: Map<string, Viewer>;
  /** Goes up on every change. A board needs saving when this is above the version last saved. */
  version: number;
}

const StoredViewer = Schema.Struct({
  ...ViewerPoints.fields,
  likeCarry: Schema.Finite,
  lastChatAt: Schema.NullOr(Schema.Finite),
  /** Platform the viewer belongs to. Optional for backward compatibility; defaults to "tiktok". */
  platform: Schema.optionalKey(Platform),
});
export const StoredBoard = Schema.Struct({ settings: PointsSettings, viewers: Schema.Array(StoredViewer) });
type Stored = typeof StoredBoard.Type;

const FLUSH_EVERY = Duration.seconds(5);

/** The user behind the events that can earn points. Other events (questions, emotes, viewer counts, battles) are ignored. */
const userOf = (event: LiveEvent): LiveUser | undefined => {
  switch (event.type) {
    case "chat":
    case "gift":
    case "like":
    case "follow":
    case "share":
    case "join":
    case "subscribe":
      return event.user;
    default:
      return undefined;
  }
};

/** TikTok sends "0" or nothing for accounts it can't identify. Those are never scored. */
const hasRealId = (user: LiveUser) => user.userId !== "" && user.userId !== "0";

/** Creates a composite key for a viewer: `${platform}:${userId}`. */
const viewerKey = (platform: Platform, userId: string) => `${platform}:${userId}`;

/** Extracts platform from an event. Checks event.platform (UnifiedEvent) or event.user?.platform (UnifiedUser). Defaults to "tiktok" for backward compatibility. */
const platformOf = (event: LiveEvent & { platform?: Platform; user?: { platform?: Platform } }): Platform =>
  (event as { platform?: Platform }).platform ?? event.user?.platform ?? "tiktok";

/** Points one event is worth to a viewer. Also updates the viewer's counters and cooldown. */
const earn = (event: LiveEvent, viewer: Viewer, settings: PointsSettings, now: number): number => {
  switch (event.type) {
    case "chat":
      return earnChat(viewer, settings, now);
    case "gift": {
      // A combo fires repeatedly while it runs. Only the final event (streaking: false) counts.
      if (event.streaking) return 0;
      viewer.coins += event.totalDiamonds;
      return event.totalDiamonds * settings.perCoin;
    }
    case "like":
      return earnLikes(viewer, settings, event.likeCount);
    case "follow":
      return settings.perFollow;
    case "share":
      return settings.perShare;
    case "subscribe":
      return settings.perSubscribe;
    case "join":
      return settings.perJoin;
    default:
      return 0;
  }
};

/** Chat scoring, shared with `unifiedEarn`: counts the message, applies the chat cooldown. */
const earnChat = (viewer: Viewer, settings: PointsSettings, now: number): number => {
  viewer.messages += 1;
  const due = viewer.lastChatAt === null || now - viewer.lastChatAt >= settings.messageCooldownSeconds * 1000;
  if (!due) return 0;
  viewer.lastChatAt = now;
  return settings.perMessage;
};

/** Like scoring, shared with `unifiedEarn`: whole points from the running like carry. */
const earnLikes = (viewer: Viewer, settings: PointsSettings, count: number): number => {
  viewer.likeCarry += count;
  const whole = Math.floor(viewer.likeCarry / settings.likesPerPoint);
  viewer.likeCarry -= whole * settings.likesPerPoint;
  return whole;
};

const UNIFIED_EARN_TYPES: ReadonlySet<string> = new Set([
  "chat",
  "gift",
  "like",
  "follow",
  "share",
  "subscribe",
  "join",
]);

/** True for unified events that can earn or register points. */
export const unifiedEarns = (event: UnifiedEvent): boolean => UNIFIED_EARN_TYPES.has(event.type);

/** Points one multichat (unified) event is worth. Same rules as `earn`, unified field names. */
const unifiedEarn = (event: UnifiedEvent, viewer: Viewer, settings: PointsSettings, now: number): number => {
  switch (event.type) {
    case "chat":
      return earnChat(viewer, settings, now);
    case "gift": {
      if (event.gift.streaking) return 0;
      viewer.coins += event.gift.totalCoins;
      return event.gift.totalCoins * settings.perCoin;
    }
    case "like":
      return earnLikes(viewer, settings, event.count);
    case "follow":
      return settings.perFollow;
    case "share":
      return settings.perShare;
    case "subscribe":
      return settings.perSubscribe;
    case "join":
      return settings.perJoin;
    default:
      return 0;
  }
};

const publicView = (viewer: Viewer): ViewerPoints => ({
  userId: viewer.userId,
  uniqueId: viewer.uniqueId,
  nickname: viewer.nickname,
  profilePictureUrl: viewer.profilePictureUrl,
  points: viewer.points,
  coins: viewer.coins,
  messages: viewer.messages,
  firstSeen: viewer.firstSeen,
  lastSeen: viewer.lastSeen,
  platform: viewer.platform,
});

/** Best first: most points, then the earliest arrival, then user id, so ties keep a stable order. */
const byRank = (a: Viewer, b: Viewer) =>
  b.points - a.points ||
  a.firstSeen - b.firstSeen ||
  (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0);

/** Select only the requested prefix, keeping the worst retained viewer at the heap root. */
const rankedPage = (board: Board, page: { limit: number; offset: number; query: string }) => {
  const query = page.query.trim().toLowerCase();
  const count =
    page.offset >= board.viewers.size ? 0 : Math.min(board.viewers.size, page.offset + page.limit);
  const matches = (viewer: Viewer) =>
    query === "" ||
    viewer.nickname.toLowerCase().includes(query) ||
    viewer.uniqueId.toLowerCase().includes(query);
  // A deep page needs most of the board; native sort is cheaper than building a large heap first.
  if (count > 0 && count >= board.viewers.size / 2) {
    const matching = [...board.viewers.values()].filter(matches).sort(byRank);
    return {
      total: matching.length,
      viewers: matching.slice(page.offset, page.offset + page.limit).map(publicView),
    };
  }
  const heap: Viewer[] = [];
  let total = 0;
  for (const viewer of board.viewers.values()) {
    if (!matches(viewer)) continue;
    total++;
    if (count <= 0) continue;
    if (heap.length < count) {
      heap.push(viewer);
      let index = heap.length - 1;
      while (index > 0) {
        const parent = (index - 1) >>> 1;
        if (byRank(heap[index]!, heap[parent]!) <= 0) break;
        [heap[index], heap[parent]] = [heap[parent]!, heap[index]!];
        index = parent;
      }
    } else if (byRank(viewer, heap[0]!) < 0) {
      heap[0] = viewer;
      let index = 0;
      while (index * 2 + 1 < heap.length) {
        let worst = index * 2 + 1;
        const right = worst + 1;
        if (right < heap.length && byRank(heap[right]!, heap[worst]!) > 0) worst = right;
        if (byRank(heap[index]!, heap[worst]!) >= 0) break;
        [heap[index], heap[worst]] = [heap[worst]!, heap[index]!];
        index = worst;
      }
    }
  }
  return {
    total,
    viewers: heap
      .sort(byRank)
      .slice(page.offset, page.offset + page.limit)
      .map(publicView),
  };
};

const freshBoard = (): Board => ({
  settings: { ...DEFAULT_POINTS_SETTINGS },
  viewers: new Map(),
  version: 0,
});

const cloneBoard = (board: Board): Board => ({
  settings: { ...board.settings },
  viewers: new Map([...board.viewers].map(([id, viewer]) => [id, { ...viewer }])),
  version: board.version,
});

const toStored = (board: Board): Stored => ({
  settings: { ...board.settings },
  viewers: [...board.viewers.values()].map((viewer) => ({ ...viewer })),
});

// Loaded from disk, so it starts at version 0, the same as a board nothing has changed.
const fromStored = (stored: Stored): Board => ({
  settings: { ...stored.settings },
  viewers: new Map(
    stored.viewers.map((viewer) => {
      const platform = viewer.platform ?? "tiktok";
      const key = viewerKey(platform, viewer.userId);
      return [key, { ...viewer, platform }];
    }),
  ),
  version: 0,
});

/** Where a streamer's totals live. `load` never fails; `save` fails only on I/O. */
export interface Persistence {
  readonly load: (username: string) => Effect.Effect<Stored | undefined>;
  readonly save: (username: string, stored: Stored) => Effect.Effect<void, PointsWriteError>;
}

/**
 * The store logic shared by both backends. Each streamer has its own `lock`, so changes to one board do not block events
 * for another streamer. Changes from the dashboard are saved before they take effect. Points from events only
 * bump the board's version, and `flushDirty` saves the boards that changed: on a timer when `batched`,
 * and once more when the scope closes. Those flushes save under `writeLock` after releasing `lock`,
 * so events can run during the write. An older snapshot never overwrites a newer save.
 */
export const makeStore = (persistence: Persistence, batched: boolean) =>
  Effect.gen(function* () {
    // Each board serializes its reads, loads and changes. Lock order is board lock, then writeLock.
    const locks = new Map<string, Semaphore.Semaphore>();
    const withBoard = <A, E, R>(username: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        let lock = locks.get(username);
        if (!lock) {
          lock = Semaphore.makeUnsafe(1);
          locks.set(username, lock);
        }
        return lock.withPermit(effect);
      });
    // Held only around a save.
    const writeLock = yield* Semaphore.make(1);
    const boards = new Map<string, Board>();
    // The version last saved for each streamer. Nothing saved yet counts as version 0.
    // saved only changes while holding writeLock, together with the write it records.
    const saved = new Map<string, number>();
    const savedVersion = (username: string) => saved.get(username) ?? 0;

    // Only called under the lock.
    const boardFor = (username: string) =>
      Effect.gen(function* () {
        const existing = boards.get(username);
        if (existing) return existing;
        const stored = yield* persistence.load(username);
        const board = stored ? fromStored(stored) : freshBoard();
        boards.set(username, board);
        return board;
      });

    // Writes `next` and only then makes it the current board, so a failed write keeps the old totals.
    // Only called under the lock.
    const commit = (username: string, current: Board, next: Board) => {
      next.version = current.version + 1;
      return writeLock
        .withPermit(
          persistence.save(username, toStored(next)).pipe(
            // Recorded before the permit is released, so a flush can't take the lock in between and
            // write an older snapshot over this one.
            Effect.andThen(Effect.sync(() => saved.set(username, next.version))),
          ),
        )
        .pipe(Effect.andThen(Effect.sync(() => boards.set(username, next))));
    };

    // Snapshots the boards that changed since they were saved, under the lock. Then each write runs
    // under `writeLock` alone, so events keep flowing while a big board is serialized and written.
    // A snapshot is skipped if a newer version has been saved since. A failed write is logged and
    // left unsaved, so the next flush retries it.
    const flushDirty = Effect.gen(function* () {
      // This first savedVersion read is only a snapshot filter; recheck it under writeLock below.
      const snapshots = yield* Effect.forEach([...boards.keys()], (username) =>
        withBoard(
          username,
          Effect.sync(() => {
            const board = boards.get(username)!;
            return board.version > savedVersion(username)
              ? { username, version: board.version, stored: toStored(board) }
              : undefined;
          }),
        ),
      );
      const pending = snapshots.filter((snapshot) => snapshot !== undefined);
      yield* Effect.forEach(
        pending,
        ({ username, version, stored }) =>
          // Suspended so the saved version is checked once the write lock is held, not before.
          writeLock.withPermit(
            Effect.suspend(() =>
              version <= savedVersion(username)
                ? Effect.void
                : persistence.save(username, stored).pipe(
                    Effect.andThen(Effect.sync(() => saved.set(username, version))),
                    Effect.catch((error) =>
                      Effect.logWarning(`Could not save points for @${username}; will retry`, error),
                    ),
                  ),
            ),
          ),
        { discard: true },
      );
    });

    if (batched) {
      yield* Effect.sleep(FLUSH_EVERY).pipe(Effect.andThen(flushDirty), Effect.forever, Effect.forkScoped);
      yield* Effect.addFinalizer(() => flushDirty);
    }

    return {
      record: (username, event) =>
        withBoard(
          username,
          Effect.gen(function* () {
            const user = userOf(event);
            if (!user || !hasRealId(user)) return;
            const board = yield* boardFor(username);
            const now = yield* Clock.currentTimeMillis;
            const platform = platformOf(event);
            const key = viewerKey(platform, user.userId);
            let viewer = board.viewers.get(key);
            // Joins are most of a big stream's events. When they earn nothing, they don't add viewers,
            // so the board (and its file) only holds people who engaged.
            if (!viewer && event.type === "join" && board.settings.perJoin === 0) return;
            if (!viewer) {
              viewer = {
                userId: user.userId,
                uniqueId: user.uniqueId,
                nickname: user.nickname,
                profilePictureUrl: user.profilePictureUrl,
                points: 0,
                coins: 0,
                messages: 0,
                firstSeen: now,
                lastSeen: now,
                likeCarry: 0,
                lastChatAt: null,
                platform,
              };
              board.viewers.set(key, viewer);
            }
            // The newest name and picture win, so the leaderboard follows renames.
            viewer.uniqueId = user.uniqueId;
            viewer.nickname = user.nickname || user.uniqueId;
            viewer.profilePictureUrl = user.profilePictureUrl;
            viewer.lastSeen = now;
            viewer.points += earn(event, viewer, board.settings, now);
            board.version += 1;
          }),
        ),

      recordUnified: (username, event) =>
        withBoard(
          username,
          Effect.gen(function* () {
            if (!unifiedEarns(event)) return;
            const user = event.user;
            if (user === undefined) return;
            const userId = user.id ?? user.username.toLowerCase();
            if (userId === "") return;
            const board = yield* boardFor(username);
            const now = yield* Clock.currentTimeMillis;
            const platform = event.platform;
            const key = viewerKey(platform, userId);
            let viewer = board.viewers.get(key);
            if (!viewer && event.type === "join" && board.settings.perJoin === 0) return;
            if (!viewer) {
              viewer = {
                userId,
                uniqueId: user.username,
                nickname: user.displayName,
                profilePictureUrl: user.avatarUrl ?? "",
                points: 0,
                coins: 0,
                messages: 0,
                firstSeen: now,
                lastSeen: now,
                likeCarry: 0,
                lastChatAt: null,
                platform,
              };
              board.viewers.set(key, viewer);
            }
            // The newest name and picture win, so the leaderboard follows renames.
            viewer.uniqueId = user.username || userId;
            viewer.nickname = user.displayName || user.username;
            viewer.profilePictureUrl = user.avatarUrl ?? viewer.profilePictureUrl;
            viewer.lastSeen = now;
            viewer.points += unifiedEarn(event, viewer, board.settings, now);
            board.version += 1;
          }),
        ),

      get: (username, userId, platform = "tiktok") =>
        withBoard(
          username,
          Effect.map(boardFor(username), (board) => {
            const key = viewerKey(platform, userId);
            const viewer = board.viewers.get(key);
            return viewer ? Option.some(publicView(viewer)) : Option.none();
          }),
        ),

      leaderboard: (username, page) =>
        withBoard(
          username,
          Effect.gen(function* () {
            const board = yield* boardFor(username);
            // Filter by platform if specified
            let filteredBoard = board;
            if (page.platform) {
              filteredBoard = {
                ...board,
                viewers: new Map(
                  [...board.viewers.entries()].filter(([, viewer]) => viewer.platform === page.platform),
                ),
              };
            }
            return { settings: { ...board.settings }, ...rankedPage(filteredBoard, page) };
          }),
        ),

      settings: (username) =>
        withBoard(
          username,
          Effect.map(boardFor(username), (board) => ({ ...board.settings })),
        ),

      updateSettings: (username, settings) =>
        withBoard(
          username,
          Effect.gen(function* () {
            const board = yield* boardFor(username);
            const next = cloneBoard(board);
            next.settings = { ...settings };
            yield* commit(username, board, next);
            return { ...settings };
          }),
        ),

      adjust: (username, userId, change, platform = "tiktok") =>
        withBoard(
          username,
          Effect.gen(function* () {
            const board = yield* boardFor(username);
            const key = viewerKey(platform, userId);
            if (!board.viewers.has(key)) return Option.none<ViewerPoints>();
            const next = cloneBoard(board);
            const viewer = next.viewers.get(key)!;
            viewer.points = Math.max(0, "delta" in change ? viewer.points + change.delta : change.set);
            yield* commit(username, board, next);
            return Option.some(publicView(viewer));
          }),
        ),

      debit: (username, userId, amount, platform = "tiktok") =>
        withBoard(
          username,
          Effect.gen(function* () {
            const board = yield* boardFor(username);
            const key = viewerKey(platform, userId);
            const viewer = board.viewers.get(key);
            if (!viewer) return { _tag: "unknown-user" } satisfies DebitResult;
            if (viewer.points < amount)
              return { _tag: "insufficient", balance: viewer.points } satisfies DebitResult;
            const next = cloneBoard(board);
            const debited = next.viewers.get(key)!;
            debited.points -= amount;
            yield* commit(username, board, next);
            return { _tag: "debited", viewer: publicView(debited) } satisfies DebitResult;
          }),
        ),

      reset: (username, platform?: Platform) =>
        withBoard(
          username,
          Effect.gen(function* () {
            const board = yield* boardFor(username);
            const next = cloneBoard(board);
            if (platform) {
              // Only clear viewers from the specified platform
              for (const [key, viewer] of next.viewers.entries()) {
                if (viewer.platform === platform) {
                  next.viewers.delete(key);
                }
              }
            } else {
              next.viewers.clear();
            }
            yield* commit(username, board, next);
          }),
        ),

      reload: Effect.sync(() => {
        boards.clear();
        saved.clear();
      }),
    } satisfies PointsStore["Service"];
  });
