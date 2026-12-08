/**
 * Read-only Twitch chat over anonymous IRC.
 *
 * Twitch's WebSocket IRC endpoint accepts an unauthenticated `justinfanNNNNN`
 * nickname. That makes it possible to show comments before the user connects a
 * Twitch account. Authenticated EventSub remains the richer path (bits, subs,
 * raids, deletions); this transport only provides chat.
 */
import type {
  PlatformStatus,
  UnifiedBadge,
  UnifiedChatEvent,
  UnifiedMessageFragment,
  UnifiedUser,
} from "@tiklive/contracts";
import type { WebSocketFactory, WebSocketLike } from "./TwitchClient.ts";

const IRC_URL = "wss://irc-ws.chat.twitch.tv:443";
const READ_ONLY_WARNING =
  "Chat de solo lectura vía IRC anónimo. Conecta tu cuenta de Twitch para bits, suscripciones y follows.";
const MAX_BACKOFF_MS = 30_000;

export interface IrcMessage {
  readonly tags: Readonly<Record<string, string>>;
  readonly prefix?: string;
  readonly command: string;
  readonly params: ReadonlyArray<string>;
  readonly raw: string;
}

const unescapeTag = (value: string): string => {
  let out = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = value[++index];
    switch (next) {
      case "s":
        out += " ";
        break;
      case ":":
        out += ";";
        break;
      case "r":
        out += "\r";
        break;
      case "n":
        out += "\n";
        break;
      case "\\":
        out += "\\";
        break;
      case undefined:
        out += "\\";
        break;
      default:
        out += next;
    }
  }
  return out;
};

/** Parses one IRC line (`@tags :prefix COMMAND params :trailing`). */
export const parseIrcLine = (line: string): IrcMessage | undefined => {
  const raw = line.replace(/\r$/, "");
  let rest = raw;
  if (rest.length === 0) return undefined;
  const tags: Record<string, string> = {};
  if (rest.startsWith("@")) {
    const end = rest.indexOf(" ");
    if (end < 0) return undefined;
    for (const entry of rest.slice(1, end).split(";")) {
      const equals = entry.indexOf("=");
      if (equals <= 0) continue;
      tags[entry.slice(0, equals)] = unescapeTag(entry.slice(equals + 1));
    }
    rest = rest.slice(end + 1);
  }
  let prefix: string | undefined;
  if (rest.startsWith(":")) {
    const end = rest.indexOf(" ");
    if (end < 0) return undefined;
    prefix = rest.slice(1, end);
    rest = rest.slice(end + 1);
  }
  const params: string[] = [];
  let command = "";
  while (rest.length > 0) {
    if (!command) {
      const end = rest.indexOf(" ");
      if (end < 0) {
        command = rest.toUpperCase();
        rest = "";
      } else {
        command = rest.slice(0, end).toUpperCase();
        rest = rest.slice(end + 1);
      }
      continue;
    }
    if (rest.startsWith(":")) {
      params.push(rest.slice(1));
      rest = "";
      break;
    }
    const end = rest.indexOf(" ");
    if (end < 0) {
      params.push(rest);
      rest = "";
    } else {
      params.push(rest.slice(0, end));
      rest = rest.slice(end + 1);
    }
  }
  if (!command) return undefined;
  return { tags, ...(prefix ? { prefix } : {}), command, params, raw };
};

const parseBadges = (value: string | undefined): ReadonlyArray<UnifiedBadge> => {
  if (!value) return [];
  const badges: UnifiedBadge[] = [];
  for (const entry of value.split(",")) {
    const slash = entry.indexOf("/");
    if (slash <= 0) continue;
    const setId = entry.slice(0, slash);
    const id = entry.slice(slash + 1);
    if (!id) continue;
    badges.push({ setId, id, label: id === "1" ? setId : `${setId} ${id}` });
  }
  return badges;
};

const emoteFragments = (text: string, emotes: string | undefined): ReadonlyArray<UnifiedMessageFragment> => {
  const plain: ReadonlyArray<UnifiedMessageFragment> = text ? [{ type: "text", text }] : [];
  if (!emotes) return plain;
  // Twitch indexes emotes by Unicode code point, inclusive.
  const points = Array.from(text);
  const ranges: Array<{ start: number; end: number; id: string }> = [];
  for (const group of emotes.split("/")) {
    const colon = group.indexOf(":");
    if (colon <= 0) continue;
    const id = group.slice(0, colon);
    for (const position of group.slice(colon + 1).split(",")) {
      const dash = position.indexOf("-");
      if (dash <= 0) continue;
      const start = Number(position.slice(0, dash));
      const end = Number(position.slice(dash + 1));
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start) {
        ranges.push({ start, end, id });
      }
    }
  }
  if (ranges.length === 0) return plain;
  ranges.sort((a, b) => a.start - b.start);
  const fragments: UnifiedMessageFragment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor || range.end >= points.length) continue;
    if (range.start > cursor) {
      fragments.push({ type: "text", text: points.slice(cursor, range.start).join("") });
    }
    fragments.push({
      type: "emote",
      text: points.slice(range.start, range.end + 1).join(""),
      id: range.id,
      imageUrl: `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(range.id)}/default/dark/2.0`,
    });
    cursor = range.end + 1;
  }
  if (cursor < points.length) fragments.push({ type: "text", text: points.slice(cursor).join("") });
  return fragments.length > 0 ? fragments : plain;
};

const loginOf = (prefix: string | undefined): string => {
  if (!prefix) return "";
  const bang = prefix.indexOf("!");
  return (bang > 0 ? prefix.slice(0, bang) : prefix).toLowerCase();
};

/** Converts a parsed `PRIVMSG` into the unified chat event used by the hub. */
export const parseTwitchPrivmsg = (
  message: IrcMessage,
  channel: string,
  now: () => number = Date.now,
): UnifiedChatEvent | undefined => {
  if (message.command !== "PRIVMSG" || message.params.length < 2) return undefined;
  const login = loginOf(message.prefix);
  if (!login) return undefined;
  const target = (message.params[0] ?? "").replace(/^#/, "").toLowerCase();
  if (channel && target && target !== channel.toLowerCase()) return undefined;
  const text = message.params[1] ?? "";
  const tags = message.tags;
  const displayName = tags["display-name"] || login;
  const sentAt = Number(tags["tmi-sent-ts"]);
  const timestamp = Number.isFinite(sentAt) && sentAt > 0 ? sentAt : now();
  const messageId = tags.id || `${timestamp}-${login}-${text.length}`;
  const badges = parseBadges(tags.badges);
  const user: UnifiedUser = {
    platform: "twitch",
    username: login,
    displayName,
    badges,
    ...(tags["user-id"] ? { id: tags["user-id"] } : {}),
    ...(/^#[0-9a-f]{6}$/i.test(tags.color ?? "") ? { color: tags.color } : {}),
    ...(tags.mod === "1" ? { isModerator: true } : {}),
    ...(tags.subscriber === "1" ? { isSubscriber: true } : {}),
    ...(login === channel.toLowerCase() ? { isBroadcaster: true } : {}),
    ...(badges.some((badge) => badge.setId === "vip") ? { isVip: true } : {}),
  };
  return {
    type: "chat",
    id: `twitch:${messageId}`,
    platform: "twitch",
    timestamp,
    sourceId: messageId,
    user,
    message: { text, fragments: emoteFragments(text, tags.emotes) },
    source: { transport: "irc", tags, raw: message.raw },
    metadata: { transport: "irc", messageType: tags["msg-id"] ?? "chat" },
  };
};

export interface TwitchChatIrcOptions {
  readonly channel: string;
  readonly onEvent: (event: UnifiedChatEvent) => void;
  readonly onStatus: (status: PlatformStatus) => void;
  readonly webSocketFactory?: WebSocketFactory;
  readonly now?: () => number;
}

interface IrcStatusPatch {
  readonly state?: PlatformStatus["state"];
  readonly subscriptions?: ReadonlyArray<string>;
  readonly connectedSince?: number | undefined;
  readonly error?: string | undefined;
  readonly reconnectAttempts?: number;
}

const defaultWebSocketFactory: WebSocketFactory = (url) => new WebSocket(url) as unknown as WebSocketLike;

export class TwitchChatIrc {
  readonly #channel: string;
  readonly #onEvent: (event: UnifiedChatEvent) => void;
  readonly #onStatus: (status: PlatformStatus) => void;
  readonly #webSocket: WebSocketFactory;
  readonly #now: () => number;
  #socket: WebSocketLike | undefined;
  #status: PlatformStatus;
  #connectedSince: number | undefined;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;
  #joined = false;
  #disposed = false;

  constructor(options: TwitchChatIrcOptions) {
    this.#channel = options.channel.trim().replace(/^#/, "").toLowerCase();
    this.#onEvent = options.onEvent;
    this.#onStatus = options.onStatus;
    this.#webSocket = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#now = options.now ?? Date.now;
    this.#status = {
      platform: "twitch",
      state: "disconnected",
      channel: this.#channel,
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
    if (this.#disposed || this.#socket || this.#channel.length === 0) return;
    const generation = ++this.#generation;
    this.#joined = false;
    this.#patch({
      state: this.#reconnectAttempts > 0 ? "reconnecting" : "connecting",
      error: undefined,
      subscriptions: [],
      connectedSince: undefined,
      ...(this.#reconnectAttempts > 0 ? { reconnectAttempts: this.#reconnectAttempts } : {}),
    });
    let socket: WebSocketLike;
    try {
      socket = this.#webSocket(IRC_URL);
    } catch (cause) {
      this.#scheduleReconnect(cause instanceof Error ? cause.message : "No se pudo abrir IRC de Twitch");
      return;
    }
    this.#socket = socket;
    socket.onopen = () => {
      if (generation !== this.#generation || this.#socket !== socket) return;
      const nick = `justinfan${Math.floor(10_000 + Math.random() * 89_000)}`;
      socket.send("CAP REQ :twitch.tv/tags twitch.tv/commands\r\n");
      socket.send("PASS SCHMOOPIIE\r\n");
      socket.send(`NICK ${nick}\r\n`);
      socket.send(`JOIN #${this.#channel}\r\n`);
    };
    socket.onmessage = (message) => {
      if (generation !== this.#generation || this.#socket !== socket) return;
      const data = typeof message.data === "string" ? message.data : "";
      for (const line of data.split(/\r?\n/)) {
        if (line.length > 0) this.#handleLine(line);
      }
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
          : `Conexión IRC cerrada${event.code ? ` (${event.code})` : ""}`;
      this.#scheduleReconnect(reason);
    };
  }

  disconnect(): void {
    this.#generation++;
    this.#joined = false;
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
    this.#connectedSince = undefined;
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

  #handleLine(line: string): void {
    if (line.startsWith("PING")) {
      this.#socket?.send("PONG :tmi.twitch.tv\r\n");
      return;
    }
    if (line === "RECONNECT" || line.startsWith("RECONNECT ")) {
      this.#socket?.close(1000, "server reconnect");
      return;
    }
    const message = parseIrcLine(line);
    if (!message) return;
    if (message.command === "001" || message.command === "JOIN") {
      this.#markConnected();
      return;
    }
    if (message.command === "PRIVMSG") {
      const event = parseTwitchPrivmsg(message, this.#channel, this.#now);
      if (event) this.#onEvent(event);
    }
  }

  #markConnected(): void {
    if (this.#joined) return;
    this.#joined = true;
    this.#reconnectAttempts = 0;
    this.#connectedSince = this.#now();
    this.#patch({
      state: "connected",
      error: undefined,
      subscriptions: ["twitch-chat-irc"],
      connectedSince: this.#connectedSince,
      reconnectAttempts: 0,
    });
  }

  #scheduleReconnect(reason: string): void {
    if (this.#disposed) return;
    this.#joined = false;
    this.#connectedSince = undefined;
    this.#reconnectAttempts++;
    const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(this.#reconnectAttempts - 1, 5));
    this.#patch({
      state: "reconnecting",
      error: reason,
      subscriptions: [],
      connectedSince: undefined,
      reconnectAttempts: this.#reconnectAttempts,
    });
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  #patch(patch: IrcStatusPatch): void {
    const next: Record<string, unknown> = { ...this.#status, platform: "twitch", channel: this.#channel };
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
