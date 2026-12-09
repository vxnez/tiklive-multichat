/**
 * Twitch device flow and Helix helpers with a fake `fetch`. No network, no
 * credentials: every response is the documented Twitch shape.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  createEventSubSubscription,
  pollDeviceToken,
  refreshTwitchToken,
  sendTwitchChat,
  startDeviceAuthorization,
  type TwitchTokenSet,
} from "./oauth.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const calls: Array<{ url: string; init?: RequestInit }> = [];
const fetchQueue = (...responses: Array<Response>): typeof fetch => {
  calls.length = 0;
  const queue = [...responses];
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), ...(init ? { init } : {}) });
    const next = queue.shift();
    if (!next) throw new Error("Unexpected request");
    return next;
  }) as typeof fetch;
};

describe("Twitch OAuth device flow", () => {
  it("requests a device code with the expected scopes", async () => {
    const fetchImpl = fetchQueue(
      json({
        device_code: "device-1",
        user_code: "ABCD-1234",
        verification_uri: "https://www.twitch.tv/activate",
        expires_in: 1800,
        interval: 5,
      }),
    );
    const result = await startDeviceAuthorization("client-1", fetchImpl, [
      "user:read:chat",
      "user:write:chat",
    ]);
    expect(result.userCode).toBe("ABCD-1234");
    expect(result.interval).toBe(5);
    const body = String(calls[0]?.init?.body);
    expect(body).toContain("client_id=client-1");
    expect(body).toContain("scopes=user%3Aread%3Achat+user%3Awrite%3Achat");
    expect(calls[0]?.url).toBe("https://id.twitch.tv/oauth2/device");
  });

  it("reports authorization_pending and then completes", async () => {
    const pending = await pollDeviceToken(
      "client-1",
      "device-1",
      fetchQueue(json({ message: "authorization_pending" }, 400)),
    );
    expect(pending.status).toBe("pending");

    const complete = await pollDeviceToken(
      "client-1",
      "device-1",
      fetchQueue(
        json({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 3600,
          scope: ["user:read:chat"],
        }),
      ),
    );
    expect(complete.status).toBe("complete");
    if (complete.status === "complete") {
      expect(complete.tokens.accessToken).toBe("access-1");
      expect(complete.tokens.scopes).toEqual(["user:read:chat"]);
      expect(complete.tokens.expiresAt).toBeGreaterThan(Date.now());
    }
  });

  it("maps slow_down, expired and denied", async () => {
    const slow = await pollDeviceToken("c", "d", fetchQueue(json({ message: "slow_down" }, 400)));
    const expired = await pollDeviceToken("c", "d", fetchQueue(json({ message: "expired_token" }, 400)));
    const denied = await pollDeviceToken("c", "d", fetchQueue(json({ message: "access_denied" }, 400)));
    expect(slow.status).toBe("slow_down");
    expect(expired.status).toBe("expired");
    expect(denied.status).toBe("denied");
  });

  it("refreshes tokens and keeps the previous refresh token when omitted", async () => {
    const tokens: TwitchTokenSet = {
      accessToken: "old-access",
      refreshToken: "refresh-1",
      expiresAt: Date.now() - 1,
      clientId: "client-1",
      scopes: ["user:read:chat"],
      account: { id: "1", username: "streamer", displayName: "Streamer" },
    };
    const refreshed = await refreshTwitchToken(
      tokens,
      fetchQueue(json({ access_token: "new-access", expires_in: 3600, scope: ["user:read:chat"] })),
    );
    expect(refreshed.accessToken).toBe("new-access");
    expect(refreshed.refreshToken).toBe("refresh-1");
    expect(String(calls[0]?.init?.body)).toContain("grant_type=refresh_token");
  });
});

describe("Twitch Helix helpers", () => {
  it("sends chat and surfaces Twitch's drop reason", async () => {
    const sent = await sendTwitchChat(
      "client-1",
      "access-1",
      "broadcaster-1",
      "sender-1",
      "hello",
      fetchQueue(json({ data: [{ message_id: "m-1", is_sent: true }] })),
    );
    expect(sent).toEqual({ ok: true, messageId: "m-1" });
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, string>;
    expect(body).toEqual({ broadcaster_id: "broadcaster-1", sender_id: "sender-1", message: "hello" });

    const dropped = await sendTwitchChat(
      "client-1",
      "access-1",
      "broadcaster-1",
      "sender-1",
      "badword",
      fetchQueue(
        json({
          data: [{ message_id: "", is_sent: false, drop_reason: { code: "bad_words", message: "blocked" } }],
        }),
      ),
    );
    expect(dropped).toEqual({ ok: false, dropped: "blocked" });
  });

  it("creates a websocket EventSub subscription", async () => {
    const subscription = await createEventSubSubscription(
      "client-1",
      "access-1",
      "session-1",
      "channel.chat.message",
      "1",
      { broadcaster_user_id: "1", user_id: "2" },
      fetchQueue(
        json({ data: [{ id: "sub-1", type: "channel.chat.message", version: "1", status: "enabled" }] }),
      ),
    );
    expect(subscription).toEqual({
      id: "sub-1",
      type: "channel.chat.message",
      version: "1",
      status: "enabled",
    });
    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      transport: { method: string; session_id: string };
    };
    expect(body.transport).toEqual({ method: "websocket", session_id: "session-1" });
  });
});
