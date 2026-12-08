/**
 * Anonymous Twitch IRC fallback: line parsing and socket lifecycle.
 * These tests never touch the network.
 */
import type { PlatformStatus, UnifiedChatEvent } from "@tiklive/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  parseIrcLine,
  parseTwitchPrivmsg,
  TwitchChatIrc,
} from "./TwitchChatIrc.ts";
import type { WebSocketLike } from "./TwitchClient.ts";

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

describe("parseIrcLine", () => {
  it("parses tags, prefix, command and trailing parameters", () => {
    const message = parseIrcLine(
      "@badge-info=;badges=moderator/1;color=#1E90FF;display-name=Viewer\\sOne;id=abc-1;mod=1 :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #streamer :hello :world",
    );
    expect(message?.command).toBe("PRIVMSG");
    expect(message?.prefix).toBe("viewer!viewer@viewer.tmi.twitch.tv");
    expect(message?.params).toEqual(["#streamer", "hello :world"]);
    expect(message?.tags["display-name"]).toBe("Viewer One");
    expect(message?.tags.color).toBe("#1E90FF");
  });

  it("returns undefined for empty or command-less lines", () => {
    expect(parseIrcLine("")).toBeUndefined();
    expect(parseIrcLine("@only=tags")).toBeUndefined();
  });
});

describe("parseTwitchPrivmsg", () => {
  const line =
    "@badges=moderator/1,subscriber/12;color=#FF0000;display-name=Viewer;emotes=25:0-4/1902:6-10;id=msg-1;mod=1;subscriber=1;tmi-sent-ts=1700000000000;user-id=1001 :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #streamer :Kappa Keepo bye";

  it("maps tags, badges, emotes and user flags", () => {
    const message = parseIrcLine(line);
    expect(message).toBeDefined();
    if (!message) return;
    const event = parseTwitchPrivmsg(message, "streamer", () => 1);
    expect(event?.id).toBe("twitch:msg-1");
    expect(event?.timestamp).toBe(1_700_000_000_000);
    expect(event?.user.id).toBe("1001");
    expect(event?.user.username).toBe("viewer");
    expect(event?.user.displayName).toBe("Viewer");
    expect(event?.user.color).toBe("#FF0000");
    expect(event?.user.isModerator).toBe(true);
    expect(event?.user.isSubscriber).toBe(true);
    expect(event?.user.badges.map((badge) => badge.setId)).toEqual(["moderator", "subscriber"]);
    expect(event?.message.text).toBe("Kappa Keepo bye");
    expect(event?.message.fragments.map((fragment) => fragment.type)).toEqual([
      "emote",
      "text",
      "emote",
      "text",
    ]);
    expect(event?.metadata.transport).toBe("irc");
  });

  it("ignores messages for another channel and non-PRIVMSG commands", () => {
    const message = parseIrcLine(line);
    expect(message).toBeDefined();
    if (!message) return;
    expect(parseTwitchPrivmsg(message, "elsewhere")).toBeUndefined();
    expect(
      parseTwitchPrivmsg({ ...message, command: "NOTICE" }, "streamer"),
    ).toBeUndefined();
  });
});

describe("TwitchChatIrc", () => {
  it("joins anonymously, reports status and forwards chat", () => {
    const sockets: FakeSocket[] = [];
    const statuses: PlatformStatus[] = [];
    const events: UnifiedChatEvent[] = [];
    const irc = new TwitchChatIrc({
      channel: "#Streamer",
      onEvent: (event) => events.push(event),
      onStatus: (status) => statuses.push(status),
      webSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      now: () => 1_700_000_000_000,
    });

    irc.connect();
    const socket = sockets[0];
    expect(socket?.url).toBe("wss://irc-ws.chat.twitch.tv:443");
    socket?.open();
    expect(socket?.sent).toEqual([
      "CAP REQ :twitch.tv/tags twitch.tv/commands\r\n",
      "PASS SCHMOOPIIE\r\n",
      expect.stringMatching(/^NICK justinfan\d+\r\n$/),
      "JOIN #streamer\r\n",
    ]);
    expect(statuses.at(-1)?.state).toBe("connecting");
    expect(statuses.at(-1)?.channel).toBe("streamer");

    socket?.message(":tmi.twitch.tv 001 justinfan123 :Welcome, GLHF!\r\n");
    expect(irc.isConnected).toBe(true);
    expect(statuses.at(-1)?.subscriptions).toEqual(["twitch-chat-irc"]);
    expect(statuses.at(-1)?.connectedSince).toBe(1_700_000_000_000);

    socket?.message("PING :tmi.twitch.tv\r\n");
    expect(socket?.sent.at(-1)).toBe("PONG :tmi.twitch.tv\r\n");

    socket?.message(
      "@display-name=Viewer;id=msg-2;mod=0;tmi-sent-ts=1700000001000;user-id=1001 :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #streamer :hola\r\n",
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe("twitch:msg-2");
    expect(events[0]?.message.text).toBe("hola");

    irc.disconnect();
    expect(irc.isConnected).toBe(false);
    expect(statuses.at(-1)?.state).toBe("disconnected");
    expect(statuses.at(-1)?.subscriptions).toEqual([]);
    irc.dispose();
  });

  it("reports reconnecting after an unexpected close", () => {
    const sockets: FakeSocket[] = [];
    const statuses: PlatformStatus[] = [];
    const irc = new TwitchChatIrc({
      channel: "streamer",
      onEvent: () => undefined,
      onStatus: (status) => statuses.push(status),
      webSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });

    irc.connect();
    sockets[0]?.open();
    sockets[0]?.message(":tmi.twitch.tv 001 justinfan123 :Welcome, GLHF!\r\n");
    expect(irc.isConnected).toBe(true);

    sockets[0]?.serverClose(1006, "network lost");
    expect(statuses.at(-1)?.state).toBe("reconnecting");
    expect(statuses.at(-1)?.error).toBe("network lost");
    expect(statuses.at(-1)?.reconnectAttempts).toBe(1);
    irc.dispose();
  });
});
