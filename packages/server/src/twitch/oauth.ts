/**
 * Minimal Twitch OAuth + Helix client.
 *
 * Uses the Device Code Grant so the desktop application is a public client:
 * no client secret is shipped or requested. The user approves the app in their
 * browser and the app polls Twitch until the authorization completes.
 */
import type { PlatformAccount } from "@tiklive/contracts";

export const TWITCH_ID_BASE = "https://id.twitch.tv";
export const TWITCH_API_BASE = "https://api.twitch.tv";
export const TWITCH_WS_URL = "wss://eventsub.wss.twitch.tv/ws";

/** Scopes needed by the features offered in the app. */
export const TWITCH_SCOPES = [
  "user:read:chat",
  "user:write:chat",
  "user:bot",
  "channel:bot",
  "bits:read",
  "channel:read:subscriptions",
  "moderator:read:followers",
] as const;

export interface TwitchTokenSet {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly scopes: ReadonlyArray<string>;
  readonly expiresAt: number;
  readonly clientId: string;
  readonly account: PlatformAccount;
}

export interface TwitchSecretStore {
  load(): Promise<TwitchTokenSet | undefined>;
  save(tokens: TwitchTokenSet): Promise<void>;
  clear(): Promise<void>;
}

export interface DeviceCodeDetails {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export type TokenPollResult =
  | { readonly status: "complete"; readonly tokens: Omit<TwitchTokenSet, "account"> }
  | { readonly status: "pending" }
  | { readonly status: "slow_down" }
  | { readonly status: "expired" }
  | { readonly status: "denied" }
  | { readonly status: "error"; readonly message: string };

export class TwitchHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TwitchHttpError";
    this.status = status;
  }
}

type Fetch = typeof fetch;

const formBody = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function arrayValue(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function errorMessage(value: unknown, fallback: string): string {
  const body = objectValue(value);
  return stringValue(body?.message) ?? (typeof value === "string" ? value : fallback);
}

async function postForm(fetchImpl: Fetch, url: string, fields: Record<string, string>): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: formBody(fields),
  });
  const body = await readJson(response);
  if (!response.ok) throw new TwitchHttpError(response.status, errorMessage(body, response.statusText));
  return body;
}

export async function startDeviceAuthorization(
  clientId: string,
  fetchImpl: Fetch = fetch,
  scopes: ReadonlyArray<string> = TWITCH_SCOPES,
): Promise<DeviceCodeDetails> {
  const body = objectValue(
    await postForm(fetchImpl, `${TWITCH_ID_BASE}/oauth2/device`, {
      client_id: clientId,
      scopes: scopes.join(" "),
    }),
  );
  const deviceCode = stringValue(body?.device_code);
  const userCode = stringValue(body?.user_code);
  const verificationUri = stringValue(body?.verification_uri);
  const expiresIn = numberValue(body?.expires_in);
  const interval = numberValue(body?.interval);
  if (!deviceCode || !userCode || !verificationUri || expiresIn === undefined || interval === undefined) {
    throw new TwitchHttpError(502, "Twitch returned an incomplete device authorization response");
  }
  return { deviceCode, userCode, verificationUri, expiresIn, interval };
}

function tokenSetFromBody(
  body: Record<string, unknown>,
  clientId: string,
  refreshFallback?: string,
): Omit<TwitchTokenSet, "account"> | undefined {
  const accessToken = stringValue(body.access_token);
  const refreshToken = stringValue(body.refresh_token) ?? refreshFallback;
  const expiresIn = numberValue(body.expires_in);
  if (!accessToken || !refreshToken || expiresIn === undefined) return undefined;
  const scopes = arrayValue(body.scope).filter((scope): scope is string => typeof scope === "string");
  return {
    accessToken,
    refreshToken,
    scopes,
    expiresAt: Date.now() + expiresIn * 1000,
    clientId,
  };
}

export async function pollDeviceToken(
  clientId: string,
  deviceCode: string,
  fetchImpl: Fetch = fetch,
  scopes: ReadonlyArray<string> = TWITCH_SCOPES,
): Promise<TokenPollResult> {
  let response: Response;
  try {
    response = await fetchImpl(`${TWITCH_ID_BASE}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        client_id: clientId,
        scopes: scopes.join(" "),
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
  } catch (cause) {
    return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
  }
  const parsed = await readJson(response);
  const body = objectValue(parsed);
  if (response.ok && body) {
    const tokens = tokenSetFromBody(body, clientId);
    return tokens ? { status: "complete", tokens } : { status: "error", message: "Invalid token response" };
  }
  const message = errorMessage(parsed, "Authorization request failed");
  if (message === "authorization_pending") return { status: "pending" };
  if (message === "slow_down") return { status: "slow_down" };
  if (message === "expired_token") return { status: "expired" };
  if (message === "access_denied") return { status: "denied" };
  return { status: "error", message };
}

export async function refreshTwitchToken(
  tokens: TwitchTokenSet,
  fetchImpl: Fetch = fetch,
): Promise<Omit<TwitchTokenSet, "account">> {
  const body = objectValue(
    await postForm(fetchImpl, `${TWITCH_ID_BASE}/oauth2/token`, {
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
      client_id: tokens.clientId,
    }),
  );
  const refreshed = body ? tokenSetFromBody(body, tokens.clientId, tokens.refreshToken) : undefined;
  if (!refreshed) throw new TwitchHttpError(502, "Twitch returned an invalid token refresh response");
  return refreshed;
}

export async function revokeTwitchToken(clientId: string, accessToken: string, fetchImpl: Fetch = fetch) {
  const response = await fetchImpl(`${TWITCH_ID_BASE}/oauth2/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: formBody({ client_id: clientId, token: accessToken }),
  });
  if (!response.ok && response.status !== 401) {
    throw new TwitchHttpError(response.status, "Twitch could not revoke the token");
  }
}

function helixHeaders(clientId: string, accessToken: string): Record<string, string> {
  return {
    "client-id": clientId,
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
  };
}

export async function fetchTwitchUser(
  clientId: string,
  accessToken: string,
  by: { id?: string; login?: string },
  fetchImpl: Fetch = fetch,
): Promise<PlatformAccount | undefined> {
  const params = new URLSearchParams();
  if (by.id) params.set("id", by.id);
  else if (by.login) params.set("login", by.login);
  return fetchTwitchUserQuery(clientId, accessToken, params.toString(), fetchImpl);
}

/** Resolves the user that owns a user access token (`GET /helix/users` with no filter). */
export async function fetchCurrentTwitchUser(
  clientId: string,
  accessToken: string,
  fetchImpl: Fetch = fetch,
): Promise<PlatformAccount | undefined> {
  return fetchTwitchUserQuery(clientId, accessToken, "", fetchImpl);
}

async function fetchTwitchUserQuery(
  clientId: string,
  accessToken: string,
  query: string,
  fetchImpl: Fetch,
): Promise<PlatformAccount | undefined> {
  const suffix = query ? `?${query}` : "";
  const response = await fetchImpl(`${TWITCH_API_BASE}/helix/users${suffix}`, {
    headers: helixHeaders(clientId, accessToken),
  });
  const body = await readJson(response);
  if (!response.ok) {
    throw new TwitchHttpError(
      response.status,
      errorMessage(body, `Twitch user lookup failed (${response.status})`),
    );
  }
  const first = objectValue(arrayValue(objectValue(body)?.data)[0]);
  const id = stringValue(first?.id);
  const login = stringValue(first?.login);
  const displayName = stringValue(first?.display_name);
  if (!id || !login || !displayName) return undefined;
  const avatarUrl = stringValue(first?.profile_image_url);
  return { id, username: login, displayName, ...(avatarUrl ? { avatarUrl } : {}) };
}

export interface TwitchChatSendResult {
  readonly ok: boolean;
  readonly messageId?: string;
  readonly dropped?: string;
}

/** `POST /helix/chat/messages`. The response is a one-item array; `is_sent: false` carries a drop reason. */
export async function sendTwitchChat(
  clientId: string,
  accessToken: string,
  broadcasterId: string,
  senderId: string,
  message: string,
  fetchImpl: Fetch = fetch,
): Promise<TwitchChatSendResult> {
  const response = await fetchImpl(`${TWITCH_API_BASE}/helix/chat/messages`, {
    method: "POST",
    headers: helixHeaders(clientId, accessToken),
    body: JSON.stringify({ broadcaster_id: broadcasterId, sender_id: senderId, message }),
  });
  const body = await readJson(response);
  if (!response.ok) {
    throw new TwitchHttpError(response.status, errorMessage(body, `Twitch send failed (${response.status})`));
  }
  const entry = objectValue(arrayValue(objectValue(body)?.data)[0]);
  const messageId = stringValue(entry?.message_id);
  const isSent = entry?.is_sent !== false;
  const reason = objectValue(entry?.drop_reason);
  const dropped = stringValue(reason?.message);
  return {
    ok: isSent,
    ...(messageId ? { messageId } : {}),
    ...(dropped ? { dropped } : {}),
  };
}

export interface EventSubSubscription {
  readonly id: string;
  readonly type: string;
  readonly version: string;
  readonly status: string;
}

export async function createEventSubSubscription(
  clientId: string,
  accessToken: string,
  sessionId: string,
  type: string,
  version: string,
  condition: Record<string, string>,
  fetchImpl: Fetch = fetch,
): Promise<EventSubSubscription> {
  const response = await fetchImpl(`${TWITCH_API_BASE}/helix/eventsub/subscriptions`, {
    method: "POST",
    headers: helixHeaders(clientId, accessToken),
    body: JSON.stringify({
      type,
      version,
      condition,
      transport: { method: "websocket", session_id: sessionId },
    }),
  });
  const body = await readJson(response);
  if (!response.ok) {
    throw new TwitchHttpError(
      response.status,
      errorMessage(body, `Twitch EventSub subscription failed (${response.status})`),
    );
  }
  const entry = objectValue(arrayValue(objectValue(body)?.data)[0]);
  return {
    id: stringValue(entry?.id) ?? "",
    type: stringValue(entry?.type) ?? type,
    version: stringValue(entry?.version) ?? version,
    status: stringValue(entry?.status) ?? "enabled",
  };
}
