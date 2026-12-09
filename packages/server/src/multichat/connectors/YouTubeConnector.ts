/**
 * YouTube Live Chat connector.
 *
 * Read-only and dependency-free: it reads the public watch/live_chat pages to
 * extract the INNERTUBE_API_KEY and the initial continuation token, then
 * light-polls the public `get_live_chat` InnerTube endpoint at the cadence
 * YouTube itself asks for (`timeoutMs`). No browser, no cookies, no signing.
 * Failures are reported through the connector status only.
 */
import type { PlatformStatus, UnifiedBadge, UnifiedEvent, UnifiedUser } from "@tiklive/contracts";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const INNERTUBE_CONTEXT = { client: { clientName: "WEB", clientVersion: "2.20250108.00.00" } };
const MAX_BACKOFF_MS = 30_000;
const DEFAULT_POLL_MS = 5_000;
const READ_ONLY_WARNING = "Chat de YouTube en modo lectura.";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Identifies the user-facing source: a bare video id, any watch/live URL, or a @handle. */
export interface YouTubeTarget {
  readonly videoId?: string;
  readonly handle?: string;
}

export const resolveYouTubeTarget = (source: string): YouTubeTarget | undefined => {
  const value = source.trim();
  if (!value) return undefined;
  const idMatch = value.match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/|\/live_chat\?v=)([A-Za-z0-9_-]{11})/);
  if (idMatch?.[1]) return { videoId: idMatch[1] };
  const handleMatch = value.match(
    /^(?:https?:\/\/)?(?:www\.)?youtube\.com\/(@[A-Za-z0-9._-]{2,64})(?:\/live)?\/?$/,
  );
  if (handleMatch?.[1]) return { handle: handleMatch[1] };
  const bareHandle = value.match(/^@([A-Za-z0-9._-]{2,64})$/);
  if (bareHandle?.[1]) return { handle: `@${bareHandle[1]}` };
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return { videoId: value };
  return undefined;
};

export const extractInnertubeKey = (html: string): string | undefined =>
  html.match(/"INNERTUBE_API_KEY":"([A-Za-z0-9_-]+)"/)?.[1];

/** Finds the live-chat continuation token embedded in a live_chat page. */
export const extractLiveChatContinuation = (html: string): string | undefined => {
  const direct = html.match(/"continuation":"([^"]{10,})"/);
  if (direct?.[1]) return direct[1];
  const token = html.match(/"token":"([^"]{10,})"/);
  return token?.[1];
};

const parseAmount = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const text = str(value);
  if (!text) return undefined;
  const amount = Number(text.replace(/[^0-9.,]/g, "").replace(/,/g, "."));
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
};

/** YouTube rich text (`simpleText` or `runs`) to plain text. */
const ytText = (value: unknown): string => {
  const record = asRecord(value);
  if (!record) return "";
  const simple = str(record.simpleText);
  if (simple) return simple;
  if (Array.isArray(record.runs)) {
    return record.runs.map((run) => str(asRecord(run)?.text) ?? "").join("");
  }
  return "";
};

const ytBadges = (renderer: Record<string, unknown>): UnifiedBadge[] => {
  const badges: UnifiedBadge[] = [];
  const raw = renderer.authorBadges;
  if (!Array.isArray(raw)) return badges;
  for (const entry of raw) {
    const record = asRecord(entry);
    const badge = asRecord(record?.liveChatAuthorBadgeRenderer) ?? record;
    if (!badge) continue;
    const serialized = JSON.stringify(badge).toUpperCase();
    if (serialized.includes("MODERATOR")) badges.push({ setId: "moderator", id: "1", label: "Moderador" });
    else if (serialized.includes("OWNER")) badges.push({ setId: "broadcaster", id: "1", label: "Canal" });
    else if (serialized.includes("MEMBER") || serialized.includes("MEMBERSHIP")) {
      badges.push({ setId: "member", id: "1", label: "Miembro" });
    } else if (serialized.includes("VERIFIED"))
      badges.push({ setId: "verified", id: "1", label: "Verificado" });
    else badges.push({ setId: "youtube", id: "badge", label: "YouTube" });
  }
  return badges;
};

const ytUser = (renderer: Record<string, unknown>): UnifiedUser | undefined => {
  const author = asRecord(renderer.author);
  // InnerTube nests the name: author = { name: { simpleText | runs } }.
  const displayName =
    ytText(author) || ytText(asRecord(author?.name)) || str(renderer.authorName) || "youtube_viewer";
  if (!author && !renderer.author) return undefined;
  const primary = asRecord(renderer.authorPrimaryContent);
  const endpoint = asRecord(primary?.channelEndpoint);
  const browse = asRecord(endpoint?.browse);
  const key = str(browse?.params);
  const badges = ytBadges(renderer);
  const serialized = JSON.stringify(renderer.authorBadges ?? "").toUpperCase();
  const channelId = str(renderer.authorExternalChannelId);
  return {
    platform: "youtube",
    ...(channelId ? { id: channelId } : {}),
    username: key ? `@${key}` : displayName.replace(/\s+/g, "_").toLowerCase(),
    displayName,
    badges,
    ...(serialized.includes("MODERATOR") ? { isModerator: true } : {}),
    ...(serialized.includes("OWNER") ? { isBroadcaster: true } : {}),
    ...(serialized.includes("MEMBER") || serialized.includes("MEMBERSHIP") ? { isSubscriber: true } : {}),
  };
};

/** Recursively collects every live-chat renderer item from a get_live_chat response. */
const collectRenderers = (node: unknown, out: Array<Record<string, unknown>>): void => {
  if (Array.isArray(node)) {
    for (const entry of node) collectRenderers(entry, out);
    return;
  }
  const record = asRecord(node);
  if (!record) return;
  let matched = false;
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith("liveChat") && key.endsWith("Renderer") && asRecord(value)) matched = true;
    else collectRenderers(value, out);
  }
  // Push the wrapper item: InnerTube carries `id` and `author` next to the renderer key.
  if (matched) out.push(record);
};

const findContinuation = (node: unknown): string | undefined => {
  if (Array.isArray(node)) {
    for (const entry of node) {
      const found = findContinuation(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = asRecord(node);
  if (!record) return undefined;
  const direct = str(record.continuation) ?? str(record.token);
  if (direct !== undefined && direct.length >= 10) return direct;
  for (const value of Object.values(record)) {
    const found = findContinuation(value);
    if (found !== undefined) return found;
  }
  return undefined;
};

const findTimeoutMs = (node: unknown): number | undefined => {
  if (Array.isArray(node)) {
    for (const entry of node) {
      const found = findTimeoutMs(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = asRecord(node);
  if (!record) return undefined;
  const timeout = record.timeoutMs;
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 500) return timeout;
  for (const value of Object.values(record)) {
    const found = findTimeoutMs(value);
    if (found !== undefined) return found;
  }
  return undefined;
};

const hasInvalidContinuation = (node: unknown): boolean => {
  if (Array.isArray(node)) return node.some(hasInvalidContinuation);
  const record = asRecord(node);
  if (!record) return false;
  if (record.invalidContinuation !== undefined) return true;
  return Object.values(record).some(hasInvalidContinuation);
};

/** Maps one InnerTube live-chat renderer to a unified event (undefined = ignore). */
export const buildYouTubeEvent = (
  renderer: Record<string, unknown>,
  timestamp: number,
): UnifiedEvent | undefined => {
  const textItem = asRecord(renderer.liveChatTextMessageRenderer);
  const paidItem = asRecord(renderer.liveChatPaidMessageRenderer);
  const stickerItem = asRecord(renderer.liveChatPaidStickerRenderer);
  const memberItem = asRecord(renderer.liveChatMembershipItemRenderer);
  const inner = textItem ?? paidItem ?? stickerItem ?? memberItem;
  // Real InnerTube payloads carry `id`/`author` inside the renderer; merge so both shapes work.
  const merged: Record<string, unknown> = inner ? { ...renderer, ...inner } : renderer;
  const rawId = str(merged.id);
  // Message edits arrive as `baseId#1`, `baseId#2`...: keep the base id so the hub dedupes.
  const id = rawId !== undefined ? rawId.split("#")[0] : undefined;
  const millisFromId = id !== undefined ? Number(id.slice(0, 13)) : Number.NaN;
  const when = Number.isFinite(millisFromId) && millisFromId > 1_000_000_000_000 ? millisFromId : timestamp;
  const user = ytUser(merged);

  if (textItem) {
    const item = merged;
    if (!user) return undefined;
    const text = ytText(item.message);
    if (!text) return undefined;
    return {
      type: "chat",
      id: `youtube:${id ?? when}`,
      platform: "youtube",
      timestamp: when,
      ...(id !== undefined ? { sourceId: id } : {}),
      user,
      message: { text, fragments: [{ type: "text", text }] },
      source: { transport: "innertube", renderer: "liveChatTextMessageRenderer", raw: item },
      metadata: { transport: "innertube", messageType: "chat" },
    };
  }

  if (paidItem || stickerItem) {
    const sticker = paidItem === undefined;
    const item = merged;
    if (!user) return undefined;
    const amount = parseAmount(item.purchaseAmount) ?? parseAmount(ytText(item.purchaseAmount)) ?? 0;
    const name = sticker ? "Super Sticker" : "Super Chat";
    const text = ytText(item.message);
    return {
      type: "gift",
      id: `youtube:${id ?? when}`,
      platform: "youtube",
      timestamp: when,
      ...(id !== undefined ? { sourceId: id } : {}),
      user,
      gift: {
        id: sticker ? "super-sticker" : "super-chat",
        name,
        coins: amount,
        count: 1,
        totalCoins: amount,
        streaking: false,
      },
      ...(text ? { recipient: { displayName: name } } : {}),
      source: {
        transport: "innertube",
        renderer: sticker ? "liveChatPaidStickerRenderer" : "liveChatPaidMessageRenderer",
        raw: item,
      },
      metadata: { transport: "innertube", messageType: sticker ? "superSticker" : "superChat" },
    };
  }

  if (memberItem) {
    const item = merged;
    if (!user) return undefined;
    const tier = ytText(item.headerSubtitleText) || ytText(item.defaultBadge) || "membership";
    const text = ytText(item.headerSubtext);
    return {
      type: "subscribe",
      id: `youtube:${id ?? when}`,
      platform: "youtube",
      timestamp: when,
      ...(id !== undefined ? { sourceId: id } : {}),
      user: { ...user, ...(user.isSubscriber === undefined ? { isSubscriber: true } : {}) },
      tier,
      ...(text ? { message: text } : {}),
      source: { transport: "innertube", renderer: "liveChatMembershipItemRenderer", raw: item },
      metadata: { transport: "innertube" },
    };
  }

  return undefined;
};

export interface YouTubeParseResult {
  readonly events: UnifiedEvent[];
  readonly continuation: string | undefined;
  readonly timeoutMs: number | undefined;
  readonly ended: boolean;
}

/** Parses a full get_live_chat JSON body into unified events plus polling hints. */
export const parseYouTubeLiveChat = (payload: unknown, now: () => number): YouTubeParseResult => {
  const renderers: Array<Record<string, unknown>> = [];
  collectRenderers(payload, renderers);
  const events: UnifiedEvent[] = [];
  for (const renderer of renderers) {
    const event = buildYouTubeEvent(renderer, now());
    if (event) events.push(event);
  }
  return {
    events,
    continuation: findContinuation(payload),
    timeoutMs: findTimeoutMs(payload),
    ended: hasInvalidContinuation(payload),
  };
};

export interface YouTubeConnectorOptions {
  readonly source: string;
  readonly onEvent: (event: UnifiedEvent) => void;
  readonly onStatus: (status: PlatformStatus) => void;
  readonly fetchFn?: FetchFn;
  readonly now?: () => number;
}

interface YouTubeStatusPatch {
  readonly state?: PlatformStatus["state"];
  readonly subscriptions?: ReadonlyArray<string>;
  readonly connectedSince?: number | undefined;
  readonly error?: string | undefined;
  readonly reconnectAttempts?: number;
}

const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : "error de red");

export class YouTubeConnector {
  readonly #source: string;
  readonly #onEvent: (event: UnifiedEvent) => void;
  readonly #onStatus: (status: PlatformStatus) => void;
  readonly #fetchFn: FetchFn;
  readonly #now: () => number;
  #status: PlatformStatus;
  #pollTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempts = 0;
  #generation = 0;
  #running = false;
  #apiKey: string | undefined;
  #continuation: string | undefined;
  #seenIds = new Set<string>();
  #disposed = false;

  constructor(options: YouTubeConnectorOptions) {
    this.#source = options.source.trim();
    this.#onEvent = options.onEvent;
    this.#onStatus = options.onStatus;
    this.#fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.#now = options.now ?? Date.now;
    this.#status = {
      platform: "youtube",
      state: "disconnected",
      channel: this.#source,
      scopes: [],
      subscriptions: [],
      warnings: [READ_ONLY_WARNING],
    };
  }

  get status(): PlatformStatus {
    return this.#status;
  }

  get isConnected(): boolean {
    return this.#status.state === "connected";
  }

  connect(): void {
    if (this.#disposed || this.#running || this.#source.length === 0) return;
    this.#running = true;
    const generation = ++this.#generation;
    this.#continuation = undefined;
    this.#apiKey = undefined;
    this.#seenIds.clear();
    this.#patch({
      state: this.#reconnectAttempts > 0 ? "reconnecting" : "initializing",
      error: undefined,
      subscriptions: [],
      connectedSince: undefined,
      ...(this.#reconnectAttempts > 0 ? { reconnectAttempts: this.#reconnectAttempts } : {}),
    });
    void this.#bootstrap(generation);
  }

  disconnect(): void {
    this.#generation++;
    this.#running = false;
    for (const timer of [this.#pollTimer, this.#reconnectTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.#pollTimer = undefined;
    this.#reconnectTimer = undefined;
    this.#continuation = undefined;
    this.#reconnectAttempts = 0;
    this.#patch({
      state: "disconnected",
      error: undefined,
      subscriptions: [],
      connectedSince: undefined,
      reconnectAttempts: 0,
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.disconnect();
    this.#disposed = true;
  }

  async #bootstrap(generation: number): Promise<void> {
    try {
      const resolved0 = resolveYouTubeTarget(this.#source);
      if (!resolved0) throw new Error("Fuente de YouTube no reconocida (usa URL, videoId o @handle)");
      let target = resolved0;
      if (target.videoId === undefined && target.handle !== undefined) {
        const response = await this.#fetchFn(`https://www.youtube.com/${target.handle}/live`, {
          headers: { "User-Agent": USER_AGENT },
        });
        if (generation !== this.#generation || this.#disposed) return;
        const finalUrl = str(response.url) ?? "";
        const resolved = resolveYouTubeTarget(finalUrl);
        if (!resolved?.videoId) {
          throw new Error(`No se encontró un directo activo para ${target.handle}`);
        }
        target = resolved;
      }
      const pageUrl = `https://www.youtube.com/live_chat?v=${target.videoId}&is_popout=1`;
      const page = await this.#fetchFn(pageUrl, { headers: { "User-Agent": USER_AGENT } });
      if (generation !== this.#generation || this.#disposed) return;
      if (!page.ok) throw new Error(`YouTube respondió ${page.status} al abrir el chat en vivo`);
      const html = await page.text();
      if (generation !== this.#generation || this.#disposed) return;
      const apiKey = extractInnertubeKey(html);
      const continuation = extractLiveChatContinuation(html);
      if (!apiKey || !continuation) {
        throw new Error("Este vídeo no tiene chat en vivo (o el directo aún no ha comenzado)");
      }
      this.#apiKey = apiKey;
      this.#continuation = continuation;
      this.#reconnectAttempts = 0;
      this.#patch({
        state: "connected",
        error: undefined,
        subscriptions: [`youtube:${target.videoId}`],
        connectedSince: this.#now(),
        reconnectAttempts: 0,
      });
      this.#schedulePoll(generation, DEFAULT_POLL_MS);
    } catch (cause) {
      if (generation !== this.#generation || this.#disposed) return;
      this.#scheduleReconnect(errorText(cause));
    }
  }

  #schedulePoll(generation: number, delayMs: number): void {
    if (this.#pollTimer) clearTimeout(this.#pollTimer);
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = undefined;
      if (generation !== this.#generation || this.#disposed) return;
      void this.#poll(generation);
    }, delayMs);
  }

  async #poll(generation: number): Promise<void> {
    if (this.#continuation === undefined || this.#apiKey === undefined) {
      this.#scheduleReconnect("Se perdió la sesión de chat de YouTube; reabriendo el directo");
      return;
    }
    try {
      const response = await this.#fetchFn(
        `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${this.#apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
          body: JSON.stringify({ context: INNERTUBE_CONTEXT, continuation: this.#continuation }),
        },
      );
      if (generation !== this.#generation || this.#disposed) return;
      if (response.status === 404 || response.status === 410) {
        this.#scheduleReconnect("El chat en vivo de YouTube expiró; reabriendo la sesión");
        return;
      }
      if (!response.ok) throw new Error(`get_live_chat respondió ${response.status}`);
      const payload = (await response.json()) as unknown;
      if (generation !== this.#generation || this.#disposed) return;
      const parsed = parseYouTubeLiveChat(payload, this.#now);
      for (const event of parsed.events) {
        if (event.type === "system") continue;
        const key = (event as { readonly sourceId?: string }).sourceId ?? event.id;
        if (this.#seenIds.has(key)) continue;
        this.#seenIds.add(key);
        if (this.#seenIds.size > 5_000) {
          const oldest = this.#seenIds.values().next().value;
          if (oldest !== undefined) this.#seenIds.delete(oldest);
        }
        this.#onEvent(event);
      }
      if (parsed.ended) {
        this.#scheduleReconnect("El directo de YouTube terminó o ya no tiene chat en vivo");
        return;
      }
      if (parsed.continuation !== undefined) this.#continuation = parsed.continuation;
      const timeout = parsed.timeoutMs ?? DEFAULT_POLL_MS;
      this.#schedulePoll(generation, Math.max(1_000, Math.min(30_000, timeout)));
    } catch (cause) {
      if (generation !== this.#generation || this.#disposed) return;
      this.#scheduleReconnect(`Fallo consultando el chat de YouTube: ${errorText(cause)}`);
    }
  }

  #scheduleReconnect(reason: string): void {
    if (this.#disposed) return;
    this.#running = false;
    this.#reconnectAttempts++;
    const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(this.#reconnectAttempts - 1, 5));
    this.#patch({
      state: "error",
      error: reason,
      subscriptions: [],
      connectedSince: undefined,
      reconnectAttempts: this.#reconnectAttempts,
    });
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#disposed) return;
      this.#running = true;
      const generation = ++this.#generation;
      this.#patch({ state: "reconnecting", error: reason, reconnectAttempts: this.#reconnectAttempts });
      void this.#bootstrap(generation);
    }, delay);
  }

  #patch(patch: YouTubeStatusPatch): void {
    const next: Record<string, unknown> = { ...this.#status, platform: "youtube", channel: this.#source };
    if (patch.state !== undefined) next.state = patch.state;
    if (patch.subscriptions !== undefined) next.subscriptions = [...patch.subscriptions];
    if ("connectedSince" in patch) {
      if (patch.connectedSince === undefined) delete next.connectedSince;
      else next.connectedSince = patch.connectedSince;
    }
    if ("error" in patch) {
      if (patch.error === undefined) delete next.error;
      else next.error = patch.error;
    }
    if ("reconnectAttempts" in patch) {
      if (patch.reconnectAttempts === undefined) delete next.reconnectAttempts;
      else next.reconnectAttempts = patch.reconnectAttempts;
    }
    this.#status = next as unknown as PlatformStatus;
    this.#onStatus(this.#status);
  }
}
