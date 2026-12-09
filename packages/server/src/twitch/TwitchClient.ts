/**
 * Owns one Twitch account: OAuth device flow, token refresh, EventSub
 * WebSocket lifecycle and Helix chat sending.
 *
 * A Twitch failure never touches the TikTok session; this class only manages its
 * own sockets and timers. Secrets are persisted through the injected store
 * (in memory unless the host supplies an encrypted backend).
 */
import type {
  DeviceAuthStart,
  PlatformAccount,
  PlatformStatus,
  TwitchAuthState,
  UnifiedEvent,
} from "@tiklive/contracts";
import {
  createEventSubSubscription,
  fetchCurrentTwitchUser,
  fetchTwitchUser,
  pollDeviceToken,
  refreshTwitchToken,
  revokeTwitchToken,
  sendTwitchChat,
  startDeviceAuthorization,
  TWITCH_SCOPES,
  TWITCH_WS_URL,
  type TwitchSecretStore,
  type TwitchTokenSet,
} from "./oauth.ts";
import { normalizeTwitchNotification } from "./normalize.ts";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface TwitchClientOptions {
  readonly clientId: string;
  readonly channel: string;
  readonly autoConnect: boolean;
  readonly secretStore: TwitchSecretStore;
  readonly onEvent: (event: UnifiedEvent) => void;
  readonly onStatus: (status: PlatformStatus) => void;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: WebSocketFactory;
  readonly now?: () => number;
}

const defaultWebSocketFactory: WebSocketFactory = (url) => new WebSocket(url) as unknown as WebSocketLike;

const closeSocket = (socket: WebSocketLike | undefined) => {
  if (!socket) return;
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  try {
    socket.close(1000, "client disconnect");
  } catch {
    // Already closed.
  }
};

const deviceFrom = (
  value: unknown,
): { readString(key: string): string | undefined; readNumber(key: string): number | undefined } => {
  const object = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    readString(key) {
      const found = object[key];
      return typeof found === "string" ? found : undefined;
    },
    readNumber(key) {
      const found = object[key];
      return typeof found === "number" && Number.isFinite(found) ? found : undefined;
    },
  };
};

export class TwitchClient {
  readonly #options: TwitchClientOptions;
  readonly #fetch: typeof fetch;
  readonly #webSocket: WebSocketFactory;
  readonly #now: () => number;

  #tokens: TwitchTokenSet | undefined;
  #status: PlatformStatus = {
    platform: "twitch",
    state: "disconnected",
    scopes: [],
    subscriptions: [],
    warnings: [],
  };
  #auth: TwitchAuthState = { status: "disconnected", scopes: [] };
  #socket: WebSocketLike | undefined;
  #socketGeneration = 0;
  #wantsConnection = false;
  #broadcaster: PlatformAccount | undefined;
  #keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #openTimer: ReturnType<typeof setTimeout> | undefined;
  #pollGeneration = 0;
  #authExpiresAt = 0;
  #pollInterval = 5;
  #reconnectAttempts = 0;
  #disposed = false;
  #connecting = false;
  #lastConnectError: string | undefined;

  constructor(options: TwitchClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#webSocket = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#now = options.now ?? Date.now;
  }

  get status(): PlatformStatus {
    return this.#status;
  }

  get authState(): TwitchAuthState {
    return this.#auth;
  }

  get isConnected(): boolean {
    return this.#status.state === "connected";
  }

  get account(): PlatformAccount | undefined {
    return this.#tokens?.account;
  }

  /** Loads saved credentials. Does not connect unless `autoConnect` was requested. */
  async initialize(): Promise<void> {
    if (!this.#options.clientId) {
      this.#setStatus({
        state: "disconnected",
        error: "Falta el Client ID de Twitch en Configuración.",
        warnings: [],
      });
      return;
    }
    try {
      const loaded = await this.#options.secretStore.load();
      if (loaded && loaded.clientId === this.#options.clientId) {
        this.#tokens = loaded;
        await this.#refreshIfNeeded();
        this.#auth = { status: "connected", account: loaded.account, scopes: loaded.scopes };
        this.#setStatus({
          state: "disconnected",
          account: loaded.account,
          scopes: loaded.scopes,
          warnings: [],
        });
        if (this.#options.autoConnect) await this.connect();
      }
    } catch (cause) {
      this.#failAuth(cause);
    }
  }

  /** Starts the Device Code Grant and returns the code the user enters at Twitch. */
  async startAuth(): Promise<DeviceAuthStart> {
    if (!this.#options.clientId) throw new Error("Configura primero el Client ID de Twitch");
    this.#pollGeneration++;
    const generation = this.#pollGeneration;
    const device = await startDeviceAuthorization(this.#options.clientId, this.#fetch, TWITCH_SCOPES);
    this.#authExpiresAt = this.#now() + device.expiresIn * 1000;
    this.#pollInterval = Math.max(1, device.interval);
    this.#auth = {
      status: "pending",
      scopes: [...TWITCH_SCOPES],
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      expiresAt: this.#authExpiresAt,
    };
    this.#setStatus({ state: "connecting", warnings: [] });
    void this.#pollDevice(device.deviceCode, generation);
    return {
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      expiresIn: device.expiresIn,
      interval: device.interval,
    };
  }

  async #pollDevice(deviceCode: string, generation: number): Promise<void> {
    while (!this.#disposed && generation === this.#pollGeneration && this.#now() < this.#authExpiresAt) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.#pollInterval * 1000));
      if (this.#disposed || generation !== this.#pollGeneration) return;
      const result = await pollDeviceToken(this.#options.clientId, deviceCode, this.#fetch, TWITCH_SCOPES);
      if (generation !== this.#pollGeneration) return;
      switch (result.status) {
        case "complete": {
          const resolved = await fetchCurrentTwitchUser(
            this.#options.clientId,
            result.tokens.accessToken,
            this.#fetch,
          ).catch(() => undefined);
          if (!resolved) {
            this.#failAuth(new Error("Twitch autorizó la cuenta pero no devolvió el perfil"));
            return;
          }
          this.#tokens = { ...result.tokens, account: resolved };
          await this.#options.secretStore.save(this.#tokens);
          this.#auth = { status: "connected", account: resolved, scopes: this.#tokens.scopes };
          this.#setStatus({
            state: "disconnected",
            account: resolved,
            scopes: this.#tokens.scopes,
            warnings: [],
          });
          await this.connect();
          return;
        }
        case "pending":
          continue;
        case "slow_down":
          this.#pollInterval += 5;
          continue;
        case "expired":
          this.#failAuth(new Error("El código de autorización expiró. Inténtalo de nuevo."));
          return;
        case "denied":
          this.#failAuth(new Error("La autorización fue rechazada en Twitch."));
          return;
        case "error":
          this.#failAuth(new Error(result.message));
          return;
      }
    }
    if (!this.#disposed && generation === this.#pollGeneration) {
      this.#failAuth(new Error("El código de autorización expiró. Inténtalo de nuevo."));
    }
  }

  #failAuth(cause: unknown): void {
    const message = cause instanceof Error ? cause.message : String(cause);
    this.#auth = { status: "error", scopes: [], error: message };
    this.#setStatus({ state: "error", error: message, warnings: [] });
  }

  async connect(): Promise<PlatformStatus> {
    if (this.#disposed) return this.#status;
    this.#wantsConnection = true;
    if (this.#connecting || this.#status.state === "connected" || this.#status.state === "reconnecting") {
      return this.#status;
    }
    this.#connecting = true;
    this.#lastConnectError = undefined;
    this.#setStatus({ state: "connecting", error: undefined, warnings: [] });
    try {
      if (!this.#options.clientId) throw new Error("Falta el Client ID de Twitch en Configuración.");
      if (!this.#tokens) {
        const loaded = await this.#options.secretStore.load();
        if (!loaded || loaded.clientId !== this.#options.clientId) {
          throw new Error("Conecta una cuenta de Twitch primero.");
        }
        this.#tokens = loaded;
      }
      await this.#refreshIfNeeded();
      const tokens = this.#tokens;
      if (!tokens) throw new Error("No hay credenciales de Twitch.");
      const channelLogin = this.#options.channel.trim() || tokens.account.username;
      const broadcaster =
        channelLogin.toLowerCase() === tokens.account.username.toLowerCase()
          ? tokens.account
          : await fetchTwitchUser(
              this.#options.clientId,
              tokens.accessToken,
              { login: channelLogin },
              this.#fetch,
            );
      if (!broadcaster) throw new Error(`No se encontró el canal de Twitch "${channelLogin}".`);
      this.#broadcaster = broadcaster;
      this.#auth = { status: "connected", account: tokens.account, scopes: tokens.scopes };
      await this.#openEventSub();
      return this.#status;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.#lastConnectError = message;
      this.#setStatus({
        state: "error",
        error: message,
        account: this.#tokens?.account,
        scopes: this.#tokens?.scopes ?? [],
        warnings: [],
      });
      this.#wantsConnection = false;
      return this.#status;
    } finally {
      this.#connecting = false;
    }
  }

  disconnect(): void {
    this.#wantsConnection = false;
    this.#socketGeneration++;
    this.#clearTimers();
    closeSocket(this.#socket);
    this.#socket = undefined;
    this.#broadcaster = undefined;
    this.#reconnectAttempts = 0;
    this.#setStatus({
      state: "disconnected",
      subscriptions: [],
      connectedSince: undefined,
      error: undefined,
      account: this.#tokens?.account,
      scopes: this.#tokens?.scopes ?? [],
      warnings: [],
    });
  }

  async logout(): Promise<void> {
    this.disconnect();
    this.#pollGeneration++;
    const tokens = this.#tokens;
    this.#tokens = undefined;
    this.#auth = { status: "disconnected", scopes: [] };
    this.#setStatus({ state: "disconnected", account: undefined, scopes: [], warnings: [] });
    try {
      await this.#options.secretStore.clear();
      if (tokens) await revokeTwitchToken(tokens.clientId, tokens.accessToken, this.#fetch);
    } catch {
      // The local credentials are already gone; a failed remote revoke shouldn't block logout.
    }
  }

  async sendMessage(
    message: string,
  ): Promise<{ ok: boolean; messageId?: string; dropped?: string; error?: string }> {
    if (!this.#tokens || !this.#broadcaster) {
      return { ok: false, error: "Conecta Twitch antes de enviar mensajes." };
    }
    try {
      await this.#refreshIfNeeded();
      const tokens = this.#tokens;
      if (!tokens) return { ok: false, error: "No hay credenciales de Twitch." };
      const result = await sendTwitchChat(
        this.#options.clientId,
        tokens.accessToken,
        this.#broadcaster.id,
        tokens.account.id,
        message,
        this.#fetch,
      );
      return { ...result };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.disconnect();
    this.#pollGeneration++;
  }

  async #refreshIfNeeded(): Promise<void> {
    const tokens = this.#tokens;
    if (!tokens) return;
    if (tokens.expiresAt - this.#now() > 60_000) return;
    const refreshed = await refreshTwitchToken(tokens, this.#fetch);
    this.#tokens = { ...refreshed, account: tokens.account };
    await this.#options.secretStore.save(this.#tokens);
    this.#auth = { status: "connected", account: tokens.account, scopes: this.#tokens.scopes };
  }

  async #openEventSub(reconnectUrl?: string): Promise<void> {
    if (this.#disposed) return;
    this.#clearTimers();
    const generation = ++this.#socketGeneration;
    const url = reconnectUrl ?? TWITCH_WS_URL;
    this.#setStatus({
      state: this.#reconnectAttempts > 0 ? "reconnecting" : "connecting",
      account: this.#tokens?.account,
      scopes: this.#tokens?.scopes ?? [],
      warnings: this.#status.warnings,
      error: undefined,
      reconnectAttempts: this.#reconnectAttempts,
    });
    const socket = this.#webSocket(url);
    this.#socket = socket;
    let welcome = false;
    this.#openTimer = setTimeout(() => {
      if (generation !== this.#socketGeneration) return;
      this.#lastConnectError = "Twitch EventSub no respondió al conectar.";
      closeSocket(socket);
      this.#scheduleReconnect();
    }, 15_000);

    const resetKeepalive = (seconds: number) => {
      if (this.#keepaliveTimer) clearTimeout(this.#keepaliveTimer);
      this.#keepaliveTimer = setTimeout(
        () => {
          if (generation !== this.#socketGeneration) return;
          this.#lastConnectError = "Twitch EventSub dejó de enviar keepalives.";
          closeSocket(socket);
          this.#scheduleReconnect();
        },
        Math.max(5, seconds * 1.5) * 1000,
      );
    };

    socket.onmessage = (message) => {
      if (generation !== this.#socketGeneration) return;
      const parsed = parseSocketData(message.data);
      if (!parsed) return;
      const type = deviceFrom(parsed.metadata).readString("message_type");
      if (type === "session_welcome") {
        welcome = true;
        if (this.#openTimer) clearTimeout(this.#openTimer);
        const session = deviceFrom((parsed.payload as Record<string, unknown> | undefined)?.session);
        const id = session.readString("id");
        if (!id) return;
        resetKeepalive(session.readNumber("keepalive_timeout_seconds") ?? 10);
        this.#reconnectAttempts = 0;
        this.#setStatus({
          state: "connected",
          account: this.#tokens?.account,
          channel: this.#broadcaster?.username,
          scopes: this.#tokens?.scopes ?? [],
          subscriptions: this.#status.subscriptions,
          connectedSince: this.#now(),
          error: undefined,
          warnings: this.#status.warnings,
          reconnectAttempts: 0,
        });
        void this.#subscribeAll(id);
        return;
      }
      if (type === "session_keepalive") {
        resetKeepalive(
          deviceFrom((parsed.payload as Record<string, unknown> | undefined)?.session).readNumber(
            "keepalive_timeout_seconds",
          ) ?? 10,
        );
        return;
      }
      if (type === "session_reconnect") {
        const reconnectUrlFromPayload = deviceFrom(
          (parsed.payload as Record<string, unknown> | undefined)?.session,
        ).readString("reconnect_url");
        if (reconnectUrlFromPayload) {
          this.#wantsConnection = true;
          closeSocket(socket);
          this.#socket = undefined;
          void this.#openEventSub(reconnectUrlFromPayload);
        } else {
          closeSocket(socket);
          this.#scheduleReconnect();
        }
        return;
      }
      if (type === "revocation") {
        const subscription = deviceFrom(
          (parsed.payload as Record<string, unknown> | undefined)?.subscription,
        );
        const subscriptionType = subscription.readString("type") ?? "unknown";
        this.#setStatus({
          warnings: [...this.#status.warnings, `Twitch revocó la suscripción ${subscriptionType}.`],
          subscriptions: this.#status.subscriptions.filter((entry) => entry !== subscriptionType),
        });
        return;
      }
      if (type === "notification") {
        const notification = deviceFrom(
          (parsed.payload as Record<string, unknown> | undefined)?.subscription,
        );
        const event = (parsed.payload as Record<string, unknown> | undefined)?.event;
        const subscriptionType = notification.readString("type") ?? "unknown";
        const normalized = normalizeTwitchNotification(
          (parsed.payload as Record<string, unknown> | undefined)?.subscription as Record<string, unknown>,
          (event ?? {}) as Record<string, unknown>,
          (parsed.metadata as Record<string, unknown> | undefined) ?? {},
          this.#tokens?.account,
          this.#now(),
        );
        if (!normalized) return;
        this.#setStatus({ lastEventAt: this.#now() });
        if (!this.#status.subscriptions.includes(subscriptionType)) {
          this.#setStatus({ subscriptions: [...this.#status.subscriptions, subscriptionType] });
        }
        this.#options.onEvent(normalized);
      }
    };

    socket.onerror = () => {
      if (generation !== this.#socketGeneration) return;
      // `onclose` normally follows and schedules the reconnect. Some runtimes only fire error.
      if (!welcome) {
        this.#lastConnectError = "No se pudo abrir la conexión EventSub de Twitch.";
        closeSocket(socket);
        this.#scheduleReconnect();
      }
    };

    socket.onclose = (event) => {
      if (generation !== this.#socketGeneration) return;
      if (this.#openTimer) clearTimeout(this.#openTimer);
      if (this.#keepaliveTimer) clearTimeout(this.#keepaliveTimer);
      this.#socket = undefined;
      if (!this.#wantsConnection || this.#disposed) {
        this.#setStatus({ state: "disconnected", subscriptions: [] });
        return;
      }
      this.#lastConnectError = `Twitch cerró la conexión (${event.code ?? "sin código"})`;
      this.#scheduleReconnect();
    };
  }

  async #subscribeAll(sessionId: string): Promise<void> {
    const tokens = this.#tokens;
    const broadcaster = this.#broadcaster;
    if (!tokens || !broadcaster) return;
    const warnings = [...this.#status.warnings];
    const subscribed: string[] = [];
    const has = (scope: string) => tokens.scopes.includes(scope);
    const definitions: ReadonlyArray<{
      type: string;
      version: string;
      condition: Record<string, string>;
      scope?: string;
    }> = [
      {
        type: "channel.chat.message",
        version: "1",
        condition: { broadcaster_user_id: broadcaster.id, user_id: tokens.account.id },
        scope: "user:read:chat",
      },
      ...(has("moderator:read:followers")
        ? [
            {
              type: "channel.follow",
              version: "2",
              condition: { broadcaster_user_id: broadcaster.id, moderator_user_id: tokens.account.id },
              scope: "moderator:read:followers",
            },
          ]
        : []),
      ...(has("channel:read:subscriptions")
        ? [
            {
              type: "channel.subscribe",
              version: "1",
              condition: { broadcaster_user_id: broadcaster.id },
              scope: "channel:read:subscriptions",
            },
            {
              type: "channel.subscription.gift",
              version: "1",
              condition: { broadcaster_user_id: broadcaster.id },
              scope: "channel:read:subscriptions",
            },
            {
              type: "channel.subscription.message",
              version: "1",
              condition: { broadcaster_user_id: broadcaster.id },
              scope: "channel:read:subscriptions",
            },
          ]
        : []),
      ...(has("bits:read")
        ? [
            {
              type: "channel.cheer",
              version: "1",
              condition: { broadcaster_user_id: broadcaster.id },
              scope: "bits:read",
            },
          ]
        : []),
      { type: "channel.raid", version: "1", condition: { to_broadcaster_user_id: broadcaster.id } },
    ];

    for (const definition of definitions) {
      if (definition.scope && !has(definition.scope)) {
        warnings.push(`Falta el permiso ${definition.scope} para ${definition.type}.`);
        continue;
      }
      try {
        const result = await createEventSubSubscription(
          this.#options.clientId,
          tokens.accessToken,
          sessionId,
          definition.type,
          definition.version,
          definition.condition,
          this.#fetch,
        );
        if (result.status === "enabled") subscribed.push(definition.type);
        else warnings.push(`${definition.type}: ${result.status}`);
      } catch (cause) {
        warnings.push(`${definition.type}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    this.#setStatus({
      subscriptions: subscribed,
      warnings: [...new Set(warnings)],
      error: this.#lastConnectError,
    });
  }

  #scheduleReconnect(): void {
    if (this.#disposed || !this.#wantsConnection) return;
    this.#clearTimers();
    this.#reconnectAttempts++;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.#reconnectAttempts - 1, 5));
    this.#setStatus({
      state: "reconnecting",
      subscriptions: [],
      error: this.#lastConnectError,
      reconnectAttempts: this.#reconnectAttempts,
    });
    this.#reconnectTimer = setTimeout(() => {
      if (!this.#wantsConnection || this.#disposed) return;
      void this.#connectAfterDelay();
    }, delay);
  }

  async #connectAfterDelay(): Promise<void> {
    if (this.#connecting || this.#status.state === "connected") return;
    this.#connecting = true;
    try {
      await this.#refreshIfNeeded();
      await this.#openEventSub();
    } catch (cause) {
      this.#lastConnectError = cause instanceof Error ? cause.message : String(cause);
      this.#scheduleReconnect();
    } finally {
      this.#connecting = false;
    }
  }

  #clearTimers(): void {
    if (this.#keepaliveTimer) clearTimeout(this.#keepaliveTimer);
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    if (this.#openTimer) clearTimeout(this.#openTimer);
    this.#keepaliveTimer = undefined;
    this.#reconnectTimer = undefined;
    this.#openTimer = undefined;
  }

  #setStatus(patch: { readonly [K in keyof PlatformStatus]?: PlatformStatus[K] | undefined }): void {
    const next: Record<string, unknown> = { ...this.#status };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.#status = next as unknown as PlatformStatus;
    this.#options.onStatus(this.#status);
  }
}

function parseSocketData(data: unknown):
  | {
      metadata?: Record<string, unknown>;
      payload?: Record<string, unknown>;
    }
  | undefined {
  let text: string | undefined;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data);
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const object = parsed as Record<string, unknown>;
    const metadata =
      object.metadata !== null && typeof object.metadata === "object"
        ? (object.metadata as Record<string, unknown>)
        : undefined;
    const payload =
      object.payload !== null && typeof object.payload === "object"
        ? (object.payload as Record<string, unknown>)
        : undefined;
    return {
      ...(metadata ? { metadata } : {}),
      ...(payload ? { payload } : {}),
    };
  } catch {
    return undefined;
  }
}

export type { TwitchSecretStore, TwitchTokenSet };
export { TWITCH_SCOPES };
