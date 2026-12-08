/** Storage used for credentials. Hosts can back this with OS-encrypted storage. */
import type { PlatformAccount } from "@tiklive/contracts";
import type { TwitchSecretStore, TwitchTokenSet } from "../twitch/oauth.ts";

export interface SecretStorage {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemorySecretStorage implements SecretStorage {
  #values = new Map<string, string>();
  async get(key: string): Promise<string | undefined> {
    return this.#values.get(key);
  }
  async set(key: string, value: string): Promise<void> {
    this.#values.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.#values.delete(key);
  }
}

export const TWITCH_TOKENS_KEY = "twitch-tokens";
export const OBS_PASSWORD_KEY = "obs-password";

const parseAccount = (value: unknown): PlatformAccount | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const account = value as Record<string, unknown>;
  if (
    typeof account.id !== "string" ||
    typeof account.username !== "string" ||
    typeof account.displayName !== "string"
  )
    return undefined;
  return {
    id: account.id,
    username: account.username,
    displayName: account.displayName,
    ...(typeof account.avatarUrl === "string" ? { avatarUrl: account.avatarUrl } : {}),
  };
};

const parseTokens = (raw: string): TwitchTokenSet | undefined => {
  try {
    const value = JSON.parse(raw) as unknown;
    if (value === null || typeof value !== "object") return undefined;
    const tokens = value as Record<string, unknown>;
    if (
      typeof tokens.accessToken !== "string" ||
      typeof tokens.refreshToken !== "string" ||
      typeof tokens.expiresAt !== "number" ||
      typeof tokens.clientId !== "string" ||
      !Array.isArray(tokens.scopes)
    )
      return undefined;
    const account = parseAccount(tokens.account);
    if (!account) return undefined;
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      clientId: tokens.clientId,
      scopes: tokens.scopes.filter((scope): scope is string => typeof scope === "string"),
      account,
    };
  } catch {
    return undefined;
  }
};

export function makeTwitchSecretStore(storage: SecretStorage): TwitchSecretStore {
  return {
    async load() {
      const raw = await storage.get(TWITCH_TOKENS_KEY);
      return raw ? parseTokens(raw) : undefined;
    },
    async save(tokens) {
      await storage.set(TWITCH_TOKENS_KEY, JSON.stringify(tokens));
    },
    async clear() {
      await storage.delete(TWITCH_TOKENS_KEY);
    },
  };
}
