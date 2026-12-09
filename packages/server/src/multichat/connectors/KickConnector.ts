/**
 * Kick Live Chat connector.
 *
 * Read-only, dependency-free: resolves the public channel via Kick's public
 * REST API and then listens to its Pusher chat channel over a plain WebSocket.
 * No headless browser and no third-party signing service are used. Every
 * failure (blocked lookup, schema change, socket drop) is reported through the
 * connector status so TikTok, Twitch and the rest of the server keep running.
 */
import type {
  PlatformStatus,
  UnifiedBadge,
  UnifiedEvent,
  UnifiedMessageFragment,
  UnifiedUser,
} from "@tiklive/contracts";
import type { WebSocketFactory, WebSocketLike } from "../../twitch/TwitchClient.ts";

const PUSHER_URL =
  "wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_BACKOFF_MS = 30_000;
const READ_ONLY_WARNING = "Chat de Kick en modo lectura. No se envían mensajes a Kick.";

const channelApiUrl = (slug: string): string =>
  `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const num = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
};

/** Extracts `chatroom.id` from a Kick channels API response, tolerating wrapper shapes. */
export const parseKickChatroom = (payload: unknown): number | undefined => {
  const root = asRecord(payload);
  if (!root) return undefined;
  const direct = asRecord(root.data) ?? root;
  const chatroom = asRecord(direct.chatroom) ?? asRecord(direct.channel);
  const id = (chatroom ? num(chatroom.id) : undefined) ?? num(direct.chatroom_id) ?? num(direct.id);
  return id;
};

/** Splits `[emote:ID:Name]` tokens out of plain text into unified fragments. */
const emoteTokenFragments = (text: string): UnifiedMessageFragment[] => {
  const fragments: UnifiedMessageFragment[] = [];
  const pattern = /\[emote:(\d+):([^\]]+)\]/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) fragments.push({ type: "text", text: text.slice(last, match.index) });
    fragments.push({ type: "emote", text: match[2] ?? "emote", id: match[1] ?? "" });
    last = match.index + match[0].length;
  }
  if (last < text.length) fragments.push({ type: "text", text: text.slice(last) });
  return fragments;
};

/** Normalizes Kick message content (string or part array) into unified fragments. */
export const parseKickContent = (
  content: unknown,
): { text: string; fragments: ReadonlyArray<UnifiedMessageFragment> } => {
  const parts: UnifiedMessageFragment[] = [];
  if (typeof content === "string") {
    for (const fragment of emoteTokenFragments(content)) parts.push(fragment);
  } else if (Array.isArray(content)) {
    for (const entry of content) {
      const part = asRecord(entry);
      if (!part) continue;
      if (part.type === "emote") {
        const emote = asRecord(part.emote) ?? part;
        const id = str(emote.id) ?? str(emote.unique_id) ?? "";
        const name = str(emote.name) ?? str(part.name) ?? (id ? `emote:${id}` : "emote");
        const token = str(part.content);
        const imageUrl = str(emote.src) ?? str(emote.svg);
        parts.push({
          type: "emote",
          text: token !== undefined && !token.startsWith("[emote:") ? token : name,
          id,
          ...(imageUrl ? { imageUrl } : {}),
        });
      } else {
        const value = str(part.content) ?? str(part.text);
        if (!value) continue;
        for (const fragment of emoteTokenFragments(value)) parts.push(fragment);
      }
    }
  }
  const text = parts.map((fragment) => fragment.text).join("");
  return { text, fragments: parts };
};

const collectRoles = (user: Record<string, unknown>, payload: Record<string, unknown>): Set<string> => {
  const roles = new Set<string>();
  for (const source of [user["roles"], payload["user_roles"], payload["user_role"]]) {
    if (typeof source === "string") roles.add(source.toLowerCase());
    else if (Array.isArray(source)) {
      for (const role of source) if (typeof role === "string") roles.add(role.toLowerCase());
    }
  }
  return roles;
};

const parseUserBadges = (roles: Set<string>, slug: string): UnifiedBadge[] => {
  const badges: UnifiedBadge[] = [];
  if (roles.has("moderator") || roles.has("mod"))
    badges.push({ setId: "moderator", id: "1", label: "Moderador" });
  if (roles.has("subscriber")) badges.push({ setId: "subscriber", id: "1", label: "Suscriptor" });
  if (roles.has("vip")) badges.push({ setId: "vip", id: "1", label: "VIP" });
  if (roles.has("broadcaster") || roles.has("owner")) {
    badges.push({ setId: "broadcaster", id: "1", label: "Canal" });
  }
  if (slug.length === 0) return badges;
  return badges;
};

/** Builds the unified user for a Kick payload. Returns undefined when no identity exists. */
export const parseKickUser = (
  payload: Record<string, unknown>,
  channelSlug: string,
): UnifiedUser | undefined => {
  const message = asRecord(payload.message);
  const raw = asRecord(payload.user) ?? asRecord(payload.profile) ?? asRecord(message?.user);
  const slug = str(raw?.slug) ?? str(raw?.login) ?? str(raw?.username);
  const displayName = str(raw?.display_name) ?? str(raw?.name) ?? str(raw?.firstname) ?? slug ?? "kick_user";
  if (!raw && !slug) return undefined;
  const roles = collectRoles(raw ?? {}, payload);
  const isBroadcaster =
    roles.has("broadcaster") || roles.has("owner") || (slug !== undefined && slug === channelSlug);
  const id = raw ? (str(raw.id) ?? (num(raw.id) !== undefined ? String(num(raw.id)) : undefined)) : undefined;
  const avatar = str(raw?.profile_picture) ?? str(raw?.img) ?? str(raw?.src);
  return {
    platform: "kick",
    ...(id !== undefined ? { id } : {}),
    username: slug ?? displayName,
    displayName,
    ...(avatar ? { avatarUrl: avatar } : {}),
    badges: parseUserBadges(roles, channelSlug),
    ...(roles.has("moderator") || roles.has("mod") ? { isModerator: true } : {}),
    ...(roles.has("subscriber") ? { isSubscriber: true } : {}),
    ...(isBroadcaster ? { isBroadcaster: true } : {}),
    ...(roles.has("vip") ? { isVip: true } : {}),
  };
};

/**
 * Converts one decoded Pusher frame into a unified event.
 * Returns undefined for frames this connector does not map.
 */
export const buildKickEvent = (
  frame: unknown,
  now: () => number,
  channelSlug: string,
): UnifiedEvent | undefined => {
  const root = asRecord(frame);
  const eventName = root ? str(root.event) : undefined;
  if (!root || !eventName) return undefined;
  let data: unknown = root.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data) as unknown;
    } catch {
      return undefined;
    }
  }
  const outer = asRecord(data);
  if (!outer) return undefined;
  // Kick wraps the real payload under `pusher.data`; fall back to the object itself.
  const payload =
    asRecord(outer.pusher)?.data !== undefined ? (asRecord(asRecord(outer.pusher)!.data) ?? outer) : outer;
  const timestamp = now();
  const id = str(payload.id) ?? (num(payload.id) !== undefined ? String(num(payload.id)) : undefined);
  const user = parseKickUser(payload, channelSlug);

  if (eventName === "App\\Events\\ChatMessageEvent" || eventName === "App/Events/ChatMessageEvent") {
    const message = asRecord(payload.message);
    const content = message?.cleaned_content ?? message?.content ?? payload.content;
    const senderType = str(payload.sender_type) ?? str(message?.sender_type);
    const parsed = parseKickContent(content);
    if (senderType !== undefined && senderType !== "user") {
      // Kick/system announcements (gifts, sub banners) arrive through the same event.
      const text = parsed.text || str(message?.content_clean) || "Mensaje del sistema de Kick";
      return {
        type: "system",
        id: `kick:system:${id ?? timestamp}`,
        platform: "kick",
        timestamp,
        source: { transport: "pusher", event: eventName, raw: payload },
        metadata: { transport: "pusher", kickSenderType: senderType },
        originalType: `kick:${senderType}`,
        ...(text ? { text } : {}),
      };
    }
    if (!user || parsed.text.length === 0) return undefined;
    return {
      type: "chat",
      id: `kick:${id ?? `${timestamp}:${parsed.text.slice(0, 24)}`}`,
      platform: "kick",
      timestamp,
      ...(id !== undefined ? { sourceId: id } : {}),
      user,
      message: { text: parsed.text, fragments: parsed.fragments },
      source: { transport: "pusher", event: eventName, raw: payload },
      metadata: { transport: "pusher", messageType: "chat" },
    };
  }

  if (
    eventName === "App\\Events\\SubEvent" ||
    eventName === "subscription" ||
    eventName === "App\\Events\\SubscriptionEvent"
  ) {
    if (!user) return undefined;
    const months = num(payload.months) ?? num(payload.total_months) ?? 1;
    const tier = str(payload.tier) ?? str(payload.subscription_tier) ?? "kick";
    return {
      type: "subscribe",
      id: `kick:sub:${id ?? timestamp}`,
      platform: "kick",
      timestamp,
      user,
      tier,
      months,
      source: { transport: "pusher", event: eventName, raw: payload },
      metadata: { transport: "pusher" },
    };
  }

  if (
    eventName === "App\\Events\\GiftEvent" ||
    eventName === "App\\Events\\KicksEvent" ||
    eventName === "gift"
  ) {
    if (!user) return undefined;
    const count = num(payload.count) ?? num(payload.quantity) ?? 1;
    const total = num(payload.total_amount) ?? num(payload.amount) ?? count;
    const name = str(payload.gift_name) ?? str(payload.name) ?? "Kicks";
    return {
      type: "gift",
      id: `kick:gift:${id ?? timestamp}`,
      platform: "kick",
      timestamp,
      user,
      gift: {
        id: str(payload.gift_id) ?? "kick-gift",
        name,
        coins: num(payload.price) ?? num(payload.unit_amount) ?? total,
        count,
        totalCoins: total,
        streaking: false,
      },
      source: { transport: "pusher", event: eventName, raw: payload },
      metadata: { transport: "pusher" },
    };
  }

  return undefined;
};

export interface KickConnectorOptions {
  readonly channel: string;
  readonly onEvent: (event: UnifiedEvent) => void;
  readonly onStatus: (status: PlatformStatus) => void;
  readonly webSocketFactory?: WebSocketFactory;
  /** Test seam for the public channel lookup. Defaults to global fetch. */
  readonly fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly now?: () => number;
}

interface KickStatusPatch {
  readonly state?: PlatformStatus["state"];
  readonly subscriptions?: ReadonlyArray<string>;
  readonly connectedSince?: number | undefined;
  readonly error?: string | undefined;
  readonly reconnectAttempts?: number;
}

const defaultWebSocketFactory: WebSocketFactory = (url) => new WebSocket(url) as unknown as WebSocketLike;

export class KickConnector {
  readonly #slug: string;
  readonly #onEvent: (event: UnifiedEvent) => void;
  readonly #onStatus: (status: PlatformStatus) => void;
  readonly #webSocket: WebSocketFactory;
  readonly #fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
  readonly #now: () => number;
  #socket: WebSocketLike | undefined;
  #status: PlatformStatus;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;
  #subscribed = false;
  #disposed = false;

  constructor(options: KickConnectorOptions) {
    this.#slug = options.channel
      .trim()
      .replace(/^https?:\/\/kick\.com\//i, "")
      .replace(/^@/, "")
      .toLowerCase();
    this.#onEvent = options.onEvent;
    this.#onStatus = options.onStatus;
    this.#webSocket = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.#now = options.now ?? Date.now;
    this.#status = {
      platform: "kick",
      state: "disconnected",
      channel: this.#slug,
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
    if (this.#disposed || this.#socket || this.#slug.length === 0) return;
    const generation = ++this.#generation;
    this.#subscribed = false;
    this.#patch({
      state: this.#reconnectAttempts > 0 ? "reconnecting" : "initializing",
      error: undefined,
      subscriptions: [],
      connectedSince: undefined,
      ...(this.#reconnectAttempts > 0 ? { reconnectAttempts: this.#reconnectAttempts } : {}),
    });
    void this.#resolveChatroom(generation);
  }

  disconnect(): void {
    this.#generation++;
    this.#subscribed = false;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, "client disconnect");
      } catch {
        // The socket may already be closed.
      }
    }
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

  async #resolveChatroom(generation: number): Promise<void> {
    try {
      const response = await this.#fetchFn(channelApiUrl(this.#slug), {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      });
      if (generation !== this.#generation || this.#disposed) return;
      if (!response.ok) {
        this.#scheduleReconnect(
          response.status === 403 || response.status === 429
            ? `Kick bloqueó la búsqueda del canal (${response.status}). Inténtalo de nuevo en unos minutos.`
            : `Kick respondió ${response.status} al resolver el canal.`,
        );
        return;
      }
      const chatroomId = parseKickChatroom(await response.json().catch(() => undefined));
      if (generation !== this.#generation || this.#disposed) return;
      if (chatroomId === undefined) {
        this.#scheduleReconnect(`No se encontró el canal de chat de @${this.#slug}. Verifica el slug.`);
        return;
      }
      this.#openSocket(generation, chatroomId);
    } catch (cause) {
      if (generation !== this.#generation || this.#disposed) return;
      this.#scheduleReconnect(
        `No se pudo consultar la API de Kick: ${cause instanceof Error ? cause.message : "error de red"}`,
      );
    }
  }

  #openSocket(generation: number, chatroomId: number): void {
    this.#patch({ state: this.#reconnectAttempts > 0 ? "reconnecting" : "connecting" });
    let socket: WebSocketLike;
    try {
      socket = this.#webSocket(PUSHER_URL);
    } catch (cause) {
      this.#scheduleReconnect(
        cause instanceof Error ? cause.message : "No se pudo abrir el WebSocket de Kick",
      );
      return;
    }
    this.#socket = socket;
    const channelName = `chatrooms.${chatroomId}.v2`;
    socket.onopen = () => {
      if (generation !== this.#generation || this.#socket !== socket) return;
      socket.send(JSON.stringify({ event: "pusher:subscribe", data: { auth: "", channel: channelName } }));
    };
    socket.onmessage = (message) => {
      if (generation !== this.#generation || this.#socket !== socket) return;
      if (typeof message.data !== "string") return;
      let frame: unknown;
      try {
        frame = JSON.parse(message.data) as unknown;
      } catch {
        return;
      }
      const root = asRecord(frame);
      const eventName = root ? str(root.event) : undefined;
      if (eventName === "pusher:ping") {
        socket.send(JSON.stringify({ event: "pusher:pong", data: {} }));
        return;
      }
      if (eventName === "pusher_internal:subscription_succeeded") {
        this.#markConnected(channelName);
        return;
      }
      if (eventName === "pusher:error") {
        const data = asRecord(root?.data);
        this.#patch({ error: str(data?.message) ?? "Error del canal de Pusher de Kick" });
        return;
      }
      const event = buildKickEvent(frame, this.#now, this.#slug);
      if (event) this.#onEvent(event);
    };
    socket.onerror = () => {
      // `onclose` follows and owns reconnection; nothing to do here.
    };
    socket.onclose = (event) => {
      if (generation !== this.#generation || this.#socket !== socket) return;
      this.#socket = undefined;
      const reason =
        event.reason && event.reason.length > 0
          ? event.reason
          : `Conexión de Kick cerrada${event.code ? ` (${event.code})` : ""}`;
      this.#scheduleReconnect(reason);
    };
  }

  #markConnected(channelName: string): void {
    if (this.#subscribed) return;
    this.#subscribed = true;
    this.#reconnectAttempts = 0;
    this.#patch({
      state: "connected",
      error: undefined,
      subscriptions: [channelName],
      connectedSince: this.#now(),
      reconnectAttempts: 0,
    });
  }

  #scheduleReconnect(reason: string): void {
    if (this.#disposed) return;
    this.#subscribed = false;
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
      this.#reconnectAttempts = Math.max(0, this.#reconnectAttempts);
      const generation = ++this.#generation;
      this.#patch({ state: "reconnecting", error: reason, reconnectAttempts: this.#reconnectAttempts });
      void this.#resolveChatroom(generation);
    }, delay);
  }

  #patch(patch: KickStatusPatch): void {
    const next: Record<string, unknown> = { ...this.#status, platform: "kick", channel: this.#slug };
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
