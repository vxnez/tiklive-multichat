/**
 * Server-side FIFO speak queue with anti-spam filters and real-time controls.
 *
 * The rule engine hands every rendered `speak` step here instead of emitting it
 * directly. The queue truncates to `policy.maxChars`, drops duplicates inside
 * `policy.dedupeWindowSec` and per-user repeats inside `policy.ratePerUserSec`,
 * then dispatches one item at a time, pacing by an estimated speaking duration.
 * `skip`, `clear`, `mute` and `unmute` react in real time: the queue interrupts
 * the running reading through the overlay-control channel and publishes its
 * state so dashboards can show the pending count.
 *
 * Plain TypeScript with injected clocks/timers (like MultichatHub) so tests run
 * without real waiting.
 */
import type { Platform, SpeakStep, TtsQueueState, TtsSettings } from "@tiklive/contracts";

export interface TtsSpeakContext {
  readonly source: Platform;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly eventId: string;
}

export interface TtsQueueItem {
  readonly text: string;
  readonly platform: Platform;
  readonly userKey: string;
  readonly step: SpeakStep;
  readonly context: TtsSpeakContext;
  readonly durationMs: number;
}

export interface TtsSubmitRequest {
  readonly platform: Platform;
  readonly userKey: string;
  readonly step: SpeakStep;
  readonly context: TtsSpeakContext;
}

export type TtsSubmitResult = "queued" | "empty" | "duplicate" | "rate-limited";

export type TtsControlKind = "skip" | "clear" | "mute";

export interface TtsQueueOptions {
  /** Live settings; re-read on every submit so saved changes apply immediately. */
  readonly settings: () => TtsSettings;
  /** Called when an item becomes the current reading. */
  readonly dispatch: (item: TtsQueueItem) => void;
  /** Asks the overlays to interrupt what they are currently speaking. */
  readonly control: (action: TtsControlKind) => void;
  readonly onState?: (state: TtsQueueState) => void;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
}

const DEFAULT_WPM = 165;
const MAX_TRACKED_KEYS = 512;

/** Cut at the last word boundary before the limit; fall back to a hard cut. */
export const truncateToWords = (text: string, maxChars: number): string => {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  const window = chars.slice(0, maxChars).join("");
  const boundary = window.lastIndexOf(" ");
  const cut = boundary >= Math.floor(maxChars / 2) ? window.slice(0, boundary) : window;
  return cut.replace(/[\s,.!?;:]+$/u, "");
};

const normalize = (text: string): string => text.toLowerCase().replace(/\s+/gu, " ").trim();

const estimateDuration = (text: string, rate: number | undefined): number => {
  const words = text.split(/\s+/u).filter((word) => word.length > 0).length;
  const wpm = DEFAULT_WPM * (rate ?? 1);
  const ms = (Math.max(1, words) / wpm) * 60_000 + 700;
  return Math.min(20_000, Math.max(1_200, Math.round(ms)));
};

const defaultSetTimer = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export class TtsQueue {
  #options: TtsQueueOptions;
  #now: () => number;
  #setTimer: (fn: () => void, ms: number) => () => void;
  #pending: Array<TtsQueueItem> = [];
  #current: TtsQueueItem | undefined;
  #muted = false;
  #cancelTimer: (() => void) | undefined;
  #recentTexts = new Map<string, number>();
  #lastByUser = new Map<string, number>();

  constructor(options: TtsQueueOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#setTimer = options.setTimer ?? defaultSetTimer;
  }

  get state(): TtsQueueState {
    return {
      pendingCount: this.#pending.length,
      ...(this.#current !== undefined ? { speakingText: this.#current.text } : {}),
      muted: this.#muted,
    };
  }

  /** Apply the anti-spam filters, then queue the reading and pump when idle. */
  submit(request: TtsSubmitRequest): TtsSubmitResult {
    const settings = this.#options.settings();
    const text = truncateToWords(request.step.text.trim(), settings.policy.maxChars);
    if (text.length === 0) return "empty";

    const now = this.#now();
    const dedupeKey = normalize(text);
    const dedupeWindowMs = settings.policy.dedupeWindowSec * 1000;
    if (dedupeWindowMs > 0) {
      const last = this.#recentTexts.get(dedupeKey);
      if (last !== undefined && now - last < dedupeWindowMs) return "duplicate";
    }
    const rateWindowMs = (settings.policy.ratePerUserSec ?? 0) * 1000;
    if (rateWindowMs > 0) {
      const last = this.#lastByUser.get(request.userKey);
      if (last !== undefined && now - last < rateWindowMs) return "rate-limited";
    }
    if (dedupeWindowMs > 0) {
      this.#recentTexts.set(dedupeKey, now);
      this.#prune(this.#recentTexts, dedupeWindowMs, now);
    }
    if (rateWindowMs > 0) {
      this.#lastByUser.set(request.userKey, now);
      this.#prune(this.#lastByUser, rateWindowMs, now);
    }

    const profile = settings.profiles[request.platform];
    const voice = request.step.voice ?? profile?.voice;
    const rate = request.step.rate ?? profile?.rate;
    const pitch = request.step.pitch ?? profile?.pitch;
    const volume = request.step.volume ?? profile?.volume;
    const step: SpeakStep = {
      kind: "speak",
      text,
      ...(voice !== undefined ? { voice } : {}),
      ...(rate !== undefined ? { rate } : {}),
      ...(pitch !== undefined ? { pitch } : {}),
      ...(volume !== undefined ? { volume } : {}),
    };
    this.#pending.push({
      text,
      platform: request.platform,
      userKey: request.userKey,
      step,
      context: request.context,
      durationMs: estimateDuration(text, rate),
    });
    this.#pump();
    return "queued";
  }

  /** Interrupt the current reading and dispatch the next one immediately. */
  skip(): void {
    if (this.#current !== undefined) {
      this.#interruptCurrent("skip");
      this.#pump();
      return;
    }
    if (this.#pending.length > 0) {
      this.#pending.shift();
      this.#notify();
    }
  }

  /** Empty the queue and interrupt whatever is speaking. */
  clear(): void {
    const hadCurrent = this.#current !== undefined;
    this.#pending.length = 0;
    if (hadCurrent) this.#interruptCurrent("clear");
    else {
      this.#options.control("clear");
      this.#notify();
    }
  }

  /** Pause dispatching without losing the queued readings or the settings. */
  mute(): void {
    if (this.#muted) return;
    this.#muted = true;
    if (this.#current !== undefined) this.#interruptCurrent("mute");
    else this.#notify();
  }

  /** Resume dispatching after a mute. */
  unmute(): void {
    if (!this.#muted) return;
    this.#muted = false;
    this.#notify();
    this.#pump();
  }

  /** Cancel timers and drop everything (service shutdown). */
  dispose(): void {
    this.#clearTimer();
    this.#current = undefined;
    this.#pending.length = 0;
  }

  #interruptCurrent(control: TtsControlKind): void {
    this.#current = undefined;
    this.#clearTimer();
    this.#options.control(control);
    this.#notify();
  }

  #clearTimer(): void {
    if (this.#cancelTimer !== undefined) this.#cancelTimer();
    this.#cancelTimer = undefined;
  }

  #pump(): void {
    if (this.#muted || this.#current !== undefined || this.#pending.length === 0) return;
    const item = this.#pending.shift();
    if (item === undefined) return;
    this.#current = item;
    try {
      this.#options.dispatch(item);
    } catch {
      // A broken listener must not strand the queue; advance like a normal end.
    }
    this.#clearTimer();
    this.#timerFor(item);
    this.#notify();
  }

  #timerFor(item: TtsQueueItem): void {
    this.#cancelTimer = this.#setTimer(() => {
      this.#cancelTimer = undefined;
      if (this.#current !== item) return;
      this.#current = undefined;
      this.#notify();
      this.#pump();
    }, item.durationMs);
  }

  #notify(): void {
    this.#options.onState?.(this.state);
  }

  #prune(map: Map<string, number>, windowMs: number, now: number): void {
    if (map.size <= MAX_TRACKED_KEYS) return;
    for (const [key, at] of map) {
      if (now - at >= windowMs) map.delete(key);
    }
  }
}
