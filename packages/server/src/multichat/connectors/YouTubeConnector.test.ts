/**
 * YouTube Live Chat connector: InnerTube parsing and polling lifecycle.
 * These tests never touch the network (fake fetch + fake timers).
 */
import type { PlatformStatus, UnifiedEvent } from "@tiklive/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import {
  buildYouTubeEvent,
  extractInnertubeKey,
  extractLiveChatContinuation,
  parseYouTubeLiveChat,
  resolveYouTubeTarget,
  YouTubeConnector,
} from "./YouTubeConnector.ts";

class FakeResponse {
  body: string;
  status: number;
  url: string;

  constructor(body: string, status = 200, url = "") {
    this.body = body;
    this.status = status;
    this.url = url;
  }

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  async text(): Promise<string> {
    return this.body;
  }

  async json(): Promise<unknown> {
    return JSON.parse(this.body) as unknown;
  }

  asResponse(): Response {
    return this as unknown as Response;
  }
}

const PAGE_HTML =
  'window["ytInitialPlayerResponse"] = {"key":"x"}; var y = {"INNERTUBE_API_KEY":"AIza-TEST-KEY_9"};' +
  ' {"continuation":"CONT-INICIAL-0123456789"}';

const textItem = (
  id: string,
  name: string,
  message: string,
  extra: Record<string, unknown> = {},
): unknown => ({
  id,
  timestampUsec: "1730000000000000",
  author: { name: { simpleText: name } },
  authorExternalChannelId: `UC${name}`,
  authorPrimaryContent: {
    channelEndpoint: { browse: { canonicalBaseUrl: `/@${name.toLowerCase()}`, params: name.toLowerCase() } },
  },
  ...extra,
  liveChatTextMessageRenderer: { message: { runs: [{ text: message }] } },
});

describe("resolveYouTubeTarget", () => {
  it("recognizes ids, URLs and handles", () => {
    expect(resolveYouTubeTarget("https://www.youtube.com/watch?v=abcdefghij1&t=12")).toEqual({
      videoId: "abcdefghij1",
    });
    expect(resolveYouTubeTarget("https://youtu.be/abcdefghij1")).toEqual({ videoId: "abcdefghij1" });
    expect(resolveYouTubeTarget("https://www.youtube.com/live/abcdefghij1")).toEqual({
      videoId: "abcdefghij1",
    });
    expect(resolveYouTubeTarget("https://www.youtube.com/live_chat?v=abcdefghij1")).toEqual({
      videoId: "abcdefghij1",
    });
    expect(resolveYouTubeTarget("abcdefghij1")).toEqual({ videoId: "abcdefghij1" });
    expect(resolveYouTubeTarget("https://www.youtube.com/@canal_en_vivo/live")).toEqual({
      handle: "@canal_en_vivo",
    });
    expect(resolveYouTubeTarget("@canal_en_vivo")).toEqual({ handle: "@canal_en_vivo" });
    expect(resolveYouTubeTarget("  ")).toBeUndefined();
    expect(resolveYouTubeTarget("esto no es youtube")).toBeUndefined();
  });
});

describe("extractInnertubeKey / extractLiveChatContinuation", () => {
  it("reads both from the public live_chat HTML", () => {
    expect(extractInnertubeKey(PAGE_HTML)).toBe("AIza-TEST-KEY_9");
    expect(extractLiveChatContinuation(PAGE_HTML)).toBe("CONT-INICIAL-0123456789");
    expect(extractInnertubeKey("<html></html>")).toBeUndefined();
    expect(extractLiveChatContinuation('{"token":"TOKEN-CORTO-0123456789"}')).toBe("TOKEN-CORTO-0123456789");
  });
});

describe("buildYouTubeEvent", () => {
  const base = { id: "1730000000000000" };
  const author = {
    author: { name: { simpleText: "Ana" } },
    authorExternalChannelId: "UCana",
  };

  it("maps text messages with roles from badges", () => {
    const event = buildYouTubeEvent(
      {
        ...base,
        ...author,
        authorBadges: [{ liveChatAuthorBadgeRenderer: { icon: { iconType: "MODERATOR" } } }],
        liveChatTextMessageRenderer: { message: { runs: [{ text: "hola " }, { text: "mundo" }] } },
      },
      1,
    );
    expect(event?.type).toBe("chat");
    if (event?.type !== "chat") return;
    expect(event.id).toBe("youtube:1730000000000000");
    expect(event.timestamp).toBe(1_730_000_000_000);
    expect(event.message.text).toBe("hola mundo");
    expect(event.user.displayName).toBe("Ana");
    expect(event.user.id).toBe("UCana");
    expect(event.user.isModerator).toBe(true);
    expect(event.user.badges[0]?.setId).toBe("moderator");
  });

  it("maps Super Chats to gifts with parsed amounts", () => {
    const event = buildYouTubeEvent(
      {
        ...base,
        ...author,
        authorBadges: [{ liveChatAuthorBadgeRenderer: { icon: { iconType: "OWNER" } } }],
        liveChatPaidMessageRenderer: {
          purchaseAmount: { simpleText: "$50.00" },
          message: { runs: [{ text: "gran directo" }] },
        },
      },
      1,
    );
    expect(event?.type).toBe("gift");
    if (event?.type !== "gift") return;
    expect(event.gift.id).toBe("super-chat");
    expect(event.gift.coins).toBe(50);
    expect(event.gift.totalCoins).toBe(50);
    expect(event.user.isBroadcaster).toBe(true);
    expect(event.metadata.messageType).toBe("superChat");
  });

  it("maps new members to subscriptions and dedupes edits", () => {
    const event = buildYouTubeEvent(
      {
        id: "1730000000000001#2",
        ...author,
        liveChatMembershipItemRenderer: { headerSubtitleText: { runs: [{ text: "Nivel 3" }] } },
      },
      1,
    );
    expect(event?.type).toBe("subscribe");
    if (event?.type !== "subscribe") return;
    expect(event.id).toBe("youtube:1730000000000001");
    expect(event.tier).toBe("Nivel 3");
    expect(event.user.isSubscriber).toBe(true);
  });

  it("ignores renderers without a known message", () => {
    expect(
      buildYouTubeEvent({ ...base, ...author, liveChatTickerPaidMessageItemRenderer: {} }, 1),
    ).toBeUndefined();
  });
});

describe("parseYouTubeLiveChat", () => {
  it("collects events plus polling hints", () => {
    const parsed = parseYouTubeLiveChat(
      {
        timeoutMs: 1_500,
        continuation: "CONT-SIGUIENTE-0123456789",
        messages: [textItem("1730000000000000", "Ana", "primera")],
      },
      () => 1,
    );
    expect(parsed.events).toHaveLength(1);
    expect(parsed.continuation).toBe("CONT-SIGUIENTE-0123456789");
    expect(parsed.timeoutMs).toBe(1_500);
    expect(parsed.ended).toBe(false);
  });

  it("flags ended chats", () => {
    const parsed = parseYouTubeLiveChat({ invalidContinuation: {}, messages: [] }, () => 1);
    expect(parsed.ended).toBe(true);
    expect(parsed.events).toHaveLength(0);
  });
});

describe("YouTubeConnector", () => {
  it("bootstraps from a videoId, connects and polls at the YouTube cadence", async () => {
    vi.useFakeTimers();
    try {
      const statuses: PlatformStatus[] = [];
      const events: UnifiedEvent[] = [];
      let polls = 0;
      const postBodies: string[] = [];
      const connector = new YouTubeConnector({
        source: "https://www.youtube.com/watch?v=abcdefghij1",
        onEvent: (event) => events.push(event),
        onStatus: (status) => statuses.push(status),
        fetchFn: async (url, init) => {
          if (url.includes("/live_chat?v=abcdefghij1")) return new FakeResponse(PAGE_HTML).asResponse();
          if (url.includes("get_live_chat")) {
            polls += 1;
            postBodies.push(`${url} ${String(init?.body ?? "")}`);
            if (polls === 1) {
              return new FakeResponse(
                JSON.stringify({
                  timeoutMs: 1_500,
                  continuation: "CONT-SIGUIENTE-0123456789",
                  messages: [textItem("1730000000000000", "Ana", "primera")],
                }),
              ).asResponse();
            }
            return new FakeResponse(JSON.stringify({ timeoutMs: 1_500, messages: [] })).asResponse();
          }
          throw new Error(`URL inesperada: ${url}`);
        },
        now: () => 1_700_000_000_000,
      });

      connector.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(connector.isConnected).toBe(true);
      expect(statuses.at(-1)?.subscriptions).toEqual(["youtube:abcdefghij1"]);
      expect(statuses.at(-1)?.connectedSince).toBe(1_700_000_000_000);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(polls).toBe(1);
      expect(events).toHaveLength(1);
      expect(events[0]?.id).toBe("youtube:1730000000000000");
      expect(postBodies[0]).toContain("CONT-INICIAL-0123456789");
      expect(postBodies[0]).toContain("AIza-TEST-KEY_9");

      // Next poll respects the timeoutMs returned by YouTube (1.5 s).
      await vi.advanceTimersByTimeAsync(1_500);
      expect(polls).toBe(2);
      expect(postBodies[1]).toContain("CONT-SIGUIENTE-0123456789");

      connector.disconnect();
      expect(statuses.at(-1)?.state).toBe("disconnected");
      expect(statuses.at(-1)?.subscriptions).toEqual([]);
      connector.dispose();
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it("resolves @handle/live and then the chat page", async () => {
    vi.useFakeTimers();
    try {
      const statuses: PlatformStatus[] = [];
      const seen: string[] = [];
      const connector = new YouTubeConnector({
        source: "@canal_en_vivo",
        onEvent: () => undefined,
        onStatus: (status) => statuses.push(status),
        fetchFn: async (url) => {
          seen.push(url);
          if (url === "https://www.youtube.com/@canal_en_vivo/live") {
            return new FakeResponse("", 200, "https://www.youtube.com/watch?v=abcdefghij1&pp=0").asResponse();
          }
          return new FakeResponse(PAGE_HTML).asResponse();
        },
      });
      connector.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(seen[0]).toBe("https://www.youtube.com/@canal_en_vivo/live");
      expect(connector.isConnected).toBe(true);
      connector.dispose();
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it("reports videos without live chat without crashing", async () => {
    vi.useFakeTimers();
    try {
      const statuses: PlatformStatus[] = [];
      const connector = new YouTubeConnector({
        source: "abcdefghij1",
        onEvent: () => undefined,
        onStatus: (status) => statuses.push(status),
        fetchFn: async () => new FakeResponse("<html>sin chat</html>").asResponse(),
      });
      connector.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(connector.isConnected).toBe(false);
      expect(statuses.at(-1)?.state).toBe("error");
      expect(statuses.at(-1)?.error).toContain("no tiene chat en vivo");
      expect(statuses.at(-1)?.reconnectAttempts).toBe(1);
      connector.dispose();
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it("reopens the session when the continuation expires", async () => {
    vi.useFakeTimers();
    try {
      const statuses: PlatformStatus[] = [];
      const connector = new YouTubeConnector({
        source: "abcdefghij1",
        onEvent: () => undefined,
        onStatus: (status) => statuses.push(status),
        fetchFn: async (url) => {
          if (url.includes("get_live_chat")) return new FakeResponse("", 404).asResponse();
          return new FakeResponse(PAGE_HTML).asResponse();
        },
      });
      connector.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(connector.isConnected).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(statuses.at(-1)?.state).toBe("error");
      expect(statuses.at(-1)?.error).toContain("expiró; reabriendo la sesión");
      connector.dispose();
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it("marks the connector as ended when YouTube stops the chat", async () => {
    vi.useFakeTimers();
    try {
      const statuses: PlatformStatus[] = [];
      const connector = new YouTubeConnector({
        source: "abcdefghij1",
        onEvent: () => undefined,
        onStatus: (status) => statuses.push(status),
        fetchFn: async (url) => {
          if (url.includes("get_live_chat")) {
            return new FakeResponse(JSON.stringify({ invalidContinuation: {}, messages: [] })).asResponse();
          }
          return new FakeResponse(PAGE_HTML).asResponse();
        },
      });
      connector.connect();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(statuses.at(-1)?.state).toBe("error");
      expect(statuses.at(-1)?.error).toContain("El directo de YouTube terminó");
      connector.dispose();
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);
});
