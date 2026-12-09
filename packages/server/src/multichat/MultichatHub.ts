/**
 * In-memory unified feed: bounded history, deduplication, batching and
 * independent status for each platform. It lives in the server process.
 */
import type {
  MultichatOverlayControl,
  MultichatSoundboardPlay,
  MultichatStatus,
  ObsStatus,
  Platform,
  PlatformStatus,
  PollState,
  RuleStep,
  TtsQueueState,
  UnifiedEvent,
  WheelSpin,
} from "@tiklive/contracts";

export interface MultichatAction {
  readonly source: Platform;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly eventId: string;
  readonly steps: ReadonlyArray<RuleStep>;
  readonly timestamp: number;
}

type EventListener = (events: ReadonlyArray<UnifiedEvent>) => void;
type StatusListener = (status: MultichatStatus) => void;
type ActionListener = (action: MultichatAction) => void;
type OverlayControlListener = (control: MultichatOverlayControl) => void;
type SoundboardListener = (play: MultichatSoundboardPlay) => void;
type PollListener = (poll: PollState | null) => void;
type WheelListener = (spin: WheelSpin) => void;

const PLATFORM_ORDER: ReadonlyArray<Platform> = ["tiktok", "twitch", "kick", "youtube"];

const initialPlatform = (platform: Platform): PlatformStatus => ({
  platform,
  state: "disconnected",
  scopes: [],
  subscriptions: [],
  warnings: [],
});

export class MultichatHub {
  #events: Array<UnifiedEvent> = [];
  #eventIds = new Set<string>();
  #idQueue: Array<string> = [];
  #maxHistory: number;
  #maxIds = 10_000;
  #platforms = new Map<Platform, PlatformStatus>(PLATFORM_ORDER.map((p) => [p, initialPlatform(p)]));
  #obs: ObsStatus = { state: "disconnected", scenes: [] };
  #eventListeners = new Set<EventListener>();
  #statusListeners = new Set<StatusListener>();
  #actionListeners = new Set<ActionListener>();
  #overlayControlListeners = new Set<OverlayControlListener>();
  #soundboardListeners = new Set<SoundboardListener>();
  #pollListeners = new Set<PollListener>();
  #wheelListeners = new Set<WheelListener>();
  #tts: TtsQueueState | undefined;
  #pending: Array<UnifiedEvent> = [];
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #now: () => number;

  constructor(options: { maxHistory?: number; now?: () => number } = {}) {
    this.#maxHistory = Math.max(50, Math.min(5_000, options.maxHistory ?? 1_000));
    this.#now = options.now ?? Date.now;
  }

  get status(): MultichatStatus {
    return {
      tiktok: this.#platform("tiktok"),
      twitch: this.#platform("twitch"),
      kick: this.#platform("kick"),
      youtube: this.#platform("youtube"),
      obs: this.#obs,
      ...(this.#tts !== undefined ? { tts: this.#tts } : {}),
      serverTime: this.#now(),
    };
  }

  #platform(platform: Platform): PlatformStatus {
    return this.#platforms.get(platform) ?? initialPlatform(platform);
  }

  get history(): ReadonlyArray<UnifiedEvent> {
    return this.#events;
  }

  setMaxHistory(limit: number): void {
    this.#maxHistory = Math.max(50, Math.min(5_000, limit));
    if (this.#events.length > this.#maxHistory) this.#events = this.#events.slice(-this.#maxHistory);
  }

  /** Adds an event unless its composite id was already seen. */
  add(event: UnifiedEvent): boolean {
    if (this.#eventIds.has(event.id)) return false;
    this.#eventIds.add(event.id);
    this.#idQueue.push(event.id);
    while (this.#idQueue.length > this.#maxIds) {
      const oldest = this.#idQueue.shift();
      if (oldest) this.#eventIds.delete(oldest);
    }
    // Reject events more than five minutes late; they would reorder the visible chat unpredictably.
    if (event.timestamp < this.#now() - 5 * 60_000) return false;
    const last = this.#events.at(-1);
    if (!last || event.timestamp >= last.timestamp) {
      this.#events.push(event);
    } else {
      const index = this.#events.findIndex((candidate) => candidate.timestamp > event.timestamp);
      if (index < 0) this.#events.push(event);
      else this.#events.splice(index, 0, event);
    }
    if (this.#events.length > this.#maxHistory)
      this.#events.splice(0, this.#events.length - this.#maxHistory);
    this.#pending.push(event);
    this.#scheduleFlush();
    return true;
  }

  /** Applies a partial status to one platform. Undefined values remove the field. */
  patchPlatform(
    platform: Platform,
    patch: { readonly [K in keyof PlatformStatus]?: PlatformStatus[K] | undefined },
  ): void {
    const current = this.#platform(platform);
    const next: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.#platforms.set(platform, next as unknown as PlatformStatus);
    this.#statusChanged();
  }

  patchObs(patch: { readonly [K in keyof ObsStatus]?: ObsStatus[K] | undefined }): void {
    const next: Record<string, unknown> = { ...this.#obs };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.#obs = next as unknown as ObsStatus;
    this.#statusChanged();
  }

  onEvents(listener: EventListener): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.#statusListeners.add(listener);
    return () => this.#statusListeners.delete(listener);
  }

  onAction(listener: ActionListener): () => void {
    this.#actionListeners.add(listener);
    return () => this.#actionListeners.delete(listener);
  }

  onOverlayControl(listener: OverlayControlListener): () => void {
    this.#overlayControlListeners.add(listener);
    return () => this.#overlayControlListeners.delete(listener);
  }

  emitOverlayControl(control: MultichatOverlayControl): void {
    for (const listener of this.#overlayControlListeners) {
      try {
        listener(control);
      } catch {
        // A broken overlay must not stop the control pipeline.
      }
    }
  }

  onSoundboard(listener: SoundboardListener): () => void {
    this.#soundboardListeners.add(listener);
    return () => this.#soundboardListeners.delete(listener);
  }

  emitSoundboard(play: MultichatSoundboardPlay): void {
    for (const listener of this.#soundboardListeners) {
      try {
        listener(play);
      } catch {
        // A broken overlay must not stop the soundboard pipeline.
      }
    }
  }

  onPoll(listener: PollListener): () => void {
    this.#pollListeners.add(listener);
    return () => this.#pollListeners.delete(listener);
  }

  emitPoll(poll: PollState | null): void {
    for (const listener of this.#pollListeners) {
      try {
        listener(poll);
      } catch {
        // A broken overlay must not stop the poll pipeline.
      }
    }
  }

  onWheel(listener: WheelListener): () => void {
    this.#wheelListeners.add(listener);
    return () => this.#wheelListeners.delete(listener);
  }

  emitWheel(spin: WheelSpin): void {
    for (const listener of this.#wheelListeners) {
      try {
        listener(spin);
      } catch {
        // A broken overlay must not stop the wheel pipeline.
      }
    }
  }

  /** Publishes the TTS queue state into `status` so dashboards and overlays see it live. */
  setTtsState(state: TtsQueueState | undefined): void {
    this.#tts = state;
    this.#statusChanged();
  }

  emitAction(action: MultichatAction): void {
    for (const listener of this.#actionListeners) {
      try {
        listener(action);
      } catch {
        // A broken overlay must not stop the event pipeline.
      }
    }
  }

  dispose(): void {
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    this.#eventListeners.clear();
    this.#statusListeners.clear();
    this.#actionListeners.clear();
    this.#overlayControlListeners.clear();
    this.#soundboardListeners.clear();
    this.#pollListeners.clear();
    this.#wheelListeners.clear();
  }

  #scheduleFlush(): void {
    if (this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => this.#flush(), 50);
  }

  #flush(): void {
    this.#flushTimer = undefined;
    if (this.#pending.length === 0) return;
    const batch = this.#pending;
    this.#pending = [];
    for (const listener of this.#eventListeners) {
      try {
        listener(batch);
      } catch {
        // One slow/broken socket must not stop the rest.
      }
    }
  }

  #statusChanged(): void {
    const status = this.status;
    for (const listener of this.#statusListeners) {
      try {
        listener(status);
      } catch {
        // Ignore listener failure.
      }
    }
  }
}
