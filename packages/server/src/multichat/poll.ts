/**
 * Live chat polls: the streamer starts a question with 2-6 options, viewers
 * vote in chat, and every `/ws/multichat` client receives `poll.update` states
 * so overlays and the dashboard stay in sync.
 *
 * Votes are keyed by user id: a new vote replaces the previous one. A chat
 * message counts as a vote when it is exactly an option key, `poll <key>` or
 * `!poll <key>`, case insensitive. State is intentionally in-memory: a poll
 * only matters while it is live.
 */
import type { CreatePollRequest, Platform, PollState, UnifiedEvent } from "@tiklive/contracts";
import { randomBytes } from "node:crypto";

export interface PollManagerOptions {
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  /** Pushes the current state (or null once cleared) to the websocket clients. */
  readonly broadcast: (poll: PollState | null) => void;
  /** Called once per closing poll so the service can announce the winner. */
  readonly announce?: (text: string, platform: Platform) => void;
}

interface MutablePoll {
  readonly id: string;
  readonly question: string;
  readonly options: Array<{ key: string; label: string; votes: number }>;
  status: "open" | "closed";
  readonly startedAt: number;
  endsAt: number | undefined;
  winnerKey: string | undefined;
  platform: Platform;
}

const BROADCAST_THROTTLE_MS = 250;

const snapshot = (poll: MutablePoll): PollState => ({
  id: poll.id,
  question: poll.question,
  options: poll.options.map((option) => ({ key: option.key, label: option.label, votes: option.votes })),
  status: poll.status,
  startedAt: poll.startedAt,
  totalVotes: poll.options.reduce((sum, option) => sum + option.votes, 0),
  ...(poll.endsAt !== undefined ? { endsAt: poll.endsAt } : {}),
  ...(poll.winnerKey !== undefined ? { winnerKey: poll.winnerKey } : {}),
});

export class PollManager {
  #now: () => number;
  #setTimer: (fn: () => void, ms: number) => () => void;
  #broadcast: (poll: PollState | null) => void;
  #announce: ((text: string, platform: Platform) => void) | undefined;
  #poll: MutablePoll | null = null;
  /** userId -> chosen option key. One vote per user; re-voting replaces it. */
  #votes = new Map<string, string>();
  #closeTimer: (() => void) | undefined;
  #flushTimer: (() => void) | undefined;

  constructor(options: PollManagerOptions) {
    this.#now = options.now ?? Date.now;
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      });
    this.#broadcast = options.broadcast;
    this.#announce = options.announce;
  }

  get state(): PollState | null {
    return this.#poll === null ? null : snapshot(this.#poll);
  }

  /** Starts a poll, replacing (and cancelling) any poll that is still running. */
  create(request: CreatePollRequest): PollState {
    this.dispose();
    const seen = new Set<string>();
    const options = request.options.map((option, index) => {
      const key = (option.key ?? String(index + 1)).trim();
      const dedupeKey = key.toLowerCase();
      if (seen.has(dedupeKey)) throw new Error(`Poll option key "${key}" is repeated.`);
      seen.add(dedupeKey);
      const label = option.label.trim();
      if (label.length === 0) throw new Error(`Poll option ${index + 1} needs a label.`);
      return { key, label, votes: 0 };
    });
    const now = this.#now();
    const durationSec = request.durationSec ?? 0;
    const poll: MutablePoll = {
      id: randomBytes(6).toString("hex"),
      question: request.question.trim(),
      options,
      status: "open",
      startedAt: now,
      endsAt: durationSec > 0 ? now + durationSec * 1000 : undefined,
      winnerKey: undefined,
      platform: "tiktok",
    };
    this.#poll = poll;
    this.#votes.clear();
    if (poll.endsAt !== undefined) {
      this.#closeTimer = this.#setTimer(
        () => {
          this.#closeTimer = undefined;
          this.close();
        },
        Math.max(0, poll.endsAt - now),
      );
    }
    this.#broadcast(snapshot(poll));
    return snapshot(poll);
  }

  /**
   * Processes a unified event. Chat messages that match an option key become
   * votes. Returns true when the message was consumed as a vote so the caller
   * can log it. Never touches non-chat events.
   */
  handleEvent(event: UnifiedEvent): boolean {
    if (event.type !== "chat") return false;
    const poll = this.#poll;
    if (poll === null || poll.status !== "open") return false;
    const key = this.#matchKey(event.message.text);
    if (key === undefined) return false;
    const user = event.user;
    const userId = `${event.platform}:${user.id ?? user.username.toLowerCase()}`;
    poll.platform = event.platform;
    const previous = this.#votes.get(userId);
    if (previous === key) return true;
    if (previous !== undefined) {
      const old = poll.options.find((option) => option.key === previous);
      if (old) old.votes = Math.max(0, old.votes - 1);
    }
    const next = poll.options.find((option) => option.key === key);
    if (!next) return false;
    next.votes += 1;
    this.#votes.set(userId, key);
    this.#scheduleBroadcast();
    return true;
  }

  /** Closes the poll and announces the winner. Idempotent; returns the state. */
  close(): PollState | null {
    const poll = this.#poll;
    if (poll === null || poll.status === "closed") return this.state;
    poll.status = "closed";
    poll.endsAt = undefined;
    this.#cancelClose();
    this.#cancelFlush();
    let best = poll.options[0];
    for (const option of poll.options) {
      if (best === undefined || option.votes > best.votes) best = option;
    }
    if (best !== undefined && best.votes > 0) poll.winnerKey = best.key;
    const state = snapshot(poll);
    this.#broadcast(state);
    if (this.#announce !== undefined) {
      const total = state.totalVotes;
      if (best !== undefined && best.votes > 0) {
        const percent = total > 0 ? Math.round((best.votes / total) * 100) : 0;
        this.#announce(
          `Encuesta cerrada: "${best.label}" ganó con ${best.votes} de ${total} votos (${percent}%).`,
          poll.platform,
        );
      } else {
        this.#announce("Encuesta cerrada sin votos.", poll.platform);
      }
    }
    return state;
  }

  /** Removes the poll entirely; overlays hide on the null broadcast. */
  clear(): void {
    this.#poll = null;
    this.#votes.clear();
    this.#cancelClose();
    this.#cancelFlush();
    this.#broadcast(null);
  }

  /** Cancels every timer this manager owns. Safe to call twice. */
  dispose(): void {
    this.#cancelClose();
    this.#cancelFlush();
  }

  #matchKey(text: string): string | undefined {
    const poll = this.#poll;
    if (poll === null) return undefined;
    const trimmed = text.trim().toLowerCase();
    const direct = poll.options.find((option) => option.key.toLowerCase() === trimmed);
    if (direct) return direct.key;
    const command = /^!?\bpoll\s+([a-z0-9_-]{1,16})$/.exec(trimmed);
    if (command) {
      const wanted = command[1];
      const option = poll.options.find((candidate) => candidate.key.toLowerCase() === wanted);
      if (option) return option.key;
    }
    return undefined;
  }

  #scheduleBroadcast(): void {
    if (this.#flushTimer !== undefined) return;
    this.#flushTimer = this.#setTimer(() => {
      this.#flushTimer = undefined;
      if (this.#poll !== null) this.#broadcast(snapshot(this.#poll));
    }, BROADCAST_THROTTLE_MS);
  }

  #cancelClose(): void {
    this.#closeTimer?.();
    this.#closeTimer = undefined;
  }

  #cancelFlush(): void {
    this.#flushTimer?.();
    this.#flushTimer = undefined;
  }
}
