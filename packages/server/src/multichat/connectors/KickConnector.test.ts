/**
 * Kick connector: public API parsing, Pusher frame mapping and socket lifecycle.
 * These tests never touch the network.
 */
import type { PlatformStatus, UnifiedEvent } from "@tiklive/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  buildKickEvent,
  KickConnector,
  parseKickChatroom,
  parseKickContent,
  parseKickUser,
} from "./KickConnector.ts";
import type { WebSocketLike } from "../../twitch/TwitchClient.ts";

class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  readonly sent: string[] = [];
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.onclose?.({ ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) });
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  message(data: string): void {
    this.onmessage?.({ data });
  }

  serverClose(code = 1006, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Lets the connector's async chatroom lookup settle. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("parseKickChatroom", () => {
  it("tolerates the known wrapper shapes", () => {
    expect(parseKickChatroom({ data: { chatroom: { id: 42 } } })).toBe(42);
    expect(parseKickChatroom({ chatroom: { id: "77" } })).toBe(77);
    expect(parseKickChatroom({ chatroom_id: 5 })).toBe(5);
    expect(parseKickChatroom({ id: 9 })).toBe(9);
    expect(parseKickChatroom({})).toBeUndefined();
    expect(parseKickChatroom(null)).toBeUndefined();
    expect(parseKickChatroom("<html>blocked</html>")).toBeUndefined();
  });
});

describe("parseKickContent", () => {
  it("splits [emote:ID:Name] tokens out of plain text", () => {
    const parsed = parseKickContent("hola [emote:21:Kappa] chau");
    expect(parsed.text).toBe("hola Kappa chau");
    expect(parsed.fragments).toEqual([
      { type: "text", text: "hola " },
      { type: "emote", text: "Kappa", id: "21" },
      { type: "text", text: " chau" },
    ]);
  });

  it("normalizes part arrays with emote objects", () => {
    const parsed = parseKickContent([
      { type: "text", content: "gg " },
      {
        type: "emote",
        emote: { id: "5", name: "KEKW", src: "https://cdn.kick/5.png" },
        content: "[emote:5:KEKW]",
      },
    ]);
    expect(parsed.text).toBe("gg KEKW");
    expect(parsed.fragments[1]).toEqual({
      type: "emote",
      text: "KEKW",
      id: "5",
      imageUrl: "https://cdn.kick/5.png",
    });
  });

  it("returns empty text for unusable content", () => {
    expect(parseKickContent(undefined).text).toBe("");
    expect(parseKickContent(42).text).toBe("");
  });
});

describe("parseKickUser", () => {
  it("maps roles to badges and flags", () => {
    const user = parseKickUser(
      { user: { id: 7, slug: "mod_one", display_name: "Mod One", roles: ["moderator", "subscriber"] } },
      "streamer",
    );
    expect(user?.platform).toBe("kick");
    expect(user?.id).toBe("7");
    expect(user?.username).toBe("mod_one");
    expect(user?.displayName).toBe("Mod One");
    expect(user?.isModerator).toBe(true);
    expect(user?.isSubscriber).toBe(true);
    expect(user?.isBroadcaster).toBeUndefined();
    expect(user?.badges.map((badge) => badge.setId)).toEqual(["moderator", "subscriber"]);
  });

  it("marks the channel owner by slug match", () => {
    const user = parseKickUser({ user: { slug: "streamer", name: "Streamer" } }, "streamer");
    expect(user?.isBroadcaster).toBe(true);
  });

  it("returns undefined without any identity", () => {
    expect(parseKickUser({}, "streamer")).toBeUndefined();
  });
});

describe("buildKickEvent", () => {
  const now = () => 1_700_000_000_000;

  it("maps ChatMessageEvent frames (with JSON-string data and pusher wrapper)", () => {
    const event = buildKickEvent(
      {
        event: "App\\Events\\ChatMessageEvent",
        data: JSON.stringify({
          pusher: {
            data: {
              id: 900,
              sender_type: "user",
              user: { slug: "viewer", display_name: "Viewer", roles: ["vip"] },
              message: { cleaned_content: "hola [emote:21:Kappa]" },
            },
          },
        }),
      },
      now,
      "streamer",
    );
    expect(event?.type).toBe("chat");
    expect(event?.id).toBe("kick:900");
    expect(event?.platform).toBe("kick");
    if (event?.type !== "chat") return;
    expect(event.sourceId).toBe("900");
    expect(event.message.text).toBe("hola Kappa");
    expect(event.user.isVip).toBe(true);
    expect(event.metadata.messageType).toBe("chat");
  });

  it("routes non-user senders to a system event", () => {
    const event = buildKickEvent(
      {
        event: "App\\Events\\ChatMessageEvent",
        data: { sender_type: "kick", message: { content: "¡Algo pasó!" } },
      },
      now,
      "streamer",
    );
    expect(event?.type).toBe("system");
    if (event?.type !== "system") return;
    expect(event.originalType).toBe("kick:kick");
    expect(event.text).toBe("¡Algo pasó!");
  });

  it("maps subscription and gift events", () => {
    const sub = buildKickEvent(
      { event: "App\\Events\\SubEvent", data: { id: 3, user: { slug: "fan" }, total_months: 4 } },
      now,
      "streamer",
    );
    expect(sub?.type).toBe("subscribe");
    if (sub?.type !== "subscribe") return;
    expect(sub.id).toBe("kick:sub:3");
    expect(sub.months).toBe(4);
    expect(sub.tier).toBe("kick");

    const gift = buildKickEvent(
      {
        event: "App\\Events\\GiftEvent",
        data: {
          id: 4,
          user: { slug: "backer" },
          gift_name: "Kicks",
          quantity: 2,
          total_amount: 20,
          price: 10,
        },
      },
      now,
      "streamer",
    );
    expect(gift?.type).toBe("gift");
    if (gift?.type !== "gift") return;
    expect(gift.gift.name).toBe("Kicks");
    expect(gift.gift.count).toBe(2);
    expect(gift.gift.coins).toBe(10);
    expect(gift.gift.totalCoins).toBe(20);
  });

  it("ignores unknown or malformed frames", () => {
    expect(buildKickEvent({ event: "member.joined", data: {} }, now, "streamer")).toBeUndefined();
    expect(
      buildKickEvent({ event: "App\\Events\\ChatMessageEvent", data: "not-json" }, now, "streamer"),
    ).toBeUndefined();
    expect(buildKickEvent(null, now, "streamer")).toBeUndefined();
  });
});

describe("KickConnector", () => {
  it("resolves the chatroom, subscribes to Pusher and forwards chat", async () => {
    const sockets: FakeSocket[] = [];
    const statuses: PlatformStatus[] = [];
    const events: UnifiedEvent[] = [];
    const lookups: string[] = [];
    const connector = new KickConnector({
      channel: "https://kick.com/Streamer",
      onEvent: (event) => events.push(event),
      onStatus: (status) => statuses.push(status),
      webSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      fetchFn: async (url) => {
        lookups.push(url);
        return jsonResponse({ chatroom: { id: 1234 } });
      },
      now: () => 1_700_000_000_000,
    });

    expect(connector.status.channel).toBe("streamer");
    expect(connector.status.state).toBe("disconnected");

    connector.connect();
    await flush();
    expect(lookups).toEqual(["https://kick.com/api/v2/channels/streamer"]);
    const socket = sockets[0];
    if (!socket) throw new Error("no socket opened");
    expect(socket.url).toContain("ws-us2.pusher.com/app/32cbd69e4b950bf97679");

    socket.open();
    expect(JSON.parse(socket.sent[0] ?? "{}")).toEqual({
      event: "pusher:subscribe",
      data: { auth: "", channel: "chatrooms.1234.v2" },
    });

    socket.message(JSON.stringify({ event: "pusher:ping", data: {} }));
    expect(JSON.parse(socket.sent.at(-1) ?? "{}")).toEqual({ event: "pusher:pong", data: {} });

    socket.message(JSON.stringify({ event: "pusher_internal:subscription_succeeded" }));
    expect(connector.isConnected).toBe(true);
    expect(statuses.at(-1)?.subscriptions).toEqual(["chatrooms.1234.v2"]);
    expect(statuses.at(-1)?.connectedSince).toBe(1_700_000_000_000);

    socket.message(
      JSON.stringify({
        event: "App\\Events\\ChatMessageEvent",
        data: {
          id: 11,
          sender_type: "user",
          user: { slug: "viewer", display_name: "Viewer" },
          message: { cleaned_content: "primera" },
        },
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe("kick:11");

    socket.message(JSON.stringify({ event: "pusher:error", data: { message: "canal rechazado" } }));
    expect(statuses.at(-1)?.error).toBe("canal rechazado");

    socket.serverClose(1006, "caído");
    expect(statuses.at(-1)?.state).toBe("error");
    expect(statuses.at(-1)?.error).toBe("caído");
    expect(statuses.at(-1)?.reconnectAttempts).toBe(1);

    connector.disconnect();
    expect(statuses.at(-1)?.state).toBe("disconnected");
    expect(statuses.at(-1)?.subscriptions).toEqual([]);
    expect(statuses.at(-1)?.reconnectAttempts).toBe(0);
    connector.dispose();

    connector.connect();
    await flush();
    expect(sockets).toHaveLength(1);
  }, 15_000);

  it("reports a blocked lookup without opening a socket", async () => {
    const sockets: FakeSocket[] = [];
    const statuses: PlatformStatus[] = [];
    const connector = new KickConnector({
      channel: "streamer",
      onEvent: () => undefined,
      onStatus: (status) => statuses.push(status),
      webSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      fetchFn: async () => new Response("forbidden", { status: 403 }),
    });

    connector.connect();
    await flush();
    expect(sockets).toHaveLength(0);
    expect(statuses.at(-1)?.state).toBe("error");
    expect(statuses.at(-1)?.error).toContain("Kick bloqueó la búsqueda del canal (403)");
    expect(statuses.at(-1)?.reconnectAttempts).toBe(1);
    connector.dispose();
  }, 15_000);

  it("reports an unknown chatroom cleanly", async () => {
    const statuses: PlatformStatus[] = [];
    const connector = new KickConnector({
      channel: "@fantasma",
      onEvent: () => undefined,
      onStatus: (status) => statuses.push(status),
      webSocketFactory: () => {
        throw new Error("should not open");
      },
      fetchFn: async () => jsonResponse({ message: "Channel not found" }, 200),
    });

    connector.connect();
    await flush();
    expect(statuses.at(-1)?.state).toBe("error");
    expect(statuses.at(-1)?.error).toContain("No se encontró el canal de chat de @fantasma");
    connector.dispose();
  }, 15_000);
});
