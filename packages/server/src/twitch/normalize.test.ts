/**
 * Normalization of Twitch EventSub notifications into `UnifiedEvent`.
 * These tests use recorded payload shapes, never the network.
 */
import { describe, expect, it } from "@effect/vitest";
import { normalizeTwitchNotification } from "./normalize.ts";

const subscription = (type: string) => ({ id: "sub-1", type, version: "1" });
const metadata = (id: string, timestamp = "2026-01-02T03:04:05.000Z") => ({
  message_id: id,
  message_timestamp: timestamp,
});

const chatter = {
  chatter_user_id: "1001",
  chatter_user_login: "viewer",
  chatter_user_name: "Viewer",
  color: "#FF0000",
  badges: [
    { set_id: "moderator", id: "1" },
    { set_id: "subscriber", id: "12", info: "12" },
  ],
  is_moderator: true,
  is_subscriber: true,
  message_id: "msg-9",
  message: {
    text: "Kappa hello @friend",
    fragments: [
      { type: "text", text: "Kappa hello " },
      { type: "emote", text: "Kappa", emote: { id: "25", emote_set_id: "0", owner_id: "0" } },
      { type: "text", text: " " },
      { type: "mention", text: "@friend", mention: { user_id: "2002", user_login: "friend" } },
    ],
  },
};

describe("normalizeTwitchNotification", () => {
  it("maps chat messages with user, badges and fragments", () => {
    const event = normalizeTwitchNotification(
      subscription("channel.chat.message"),
      chatter,
      metadata("meta-1"),
      undefined,
      1_700_000_000_000,
    );
    expect(event).toBeDefined();
    expect(event?.id).toBe("twitch:meta-1");
    expect(event?.type).toBe("chat");
    if (event?.type !== "chat") return;
    expect(event.user.id).toBe("1001");
    expect(event.user.username).toBe("viewer");
    expect(event.user.color).toBe("#FF0000");
    expect(event.user.isModerator).toBe(true);
    expect(event.user.badges.map((badge) => badge.setId)).toEqual(["moderator", "subscriber"]);
    expect(event.message.text).toBe("Kappa hello @friend");
    expect(event.message.fragments.map((fragment) => fragment.type)).toEqual([
      "text",
      "emote",
      "text",
      "mention",
    ]);
    const emote = event.message.fragments.find((fragment) => fragment.type === "emote");
    expect(emote?.type === "emote" ? emote.imageUrl : undefined).toContain("/25/");
    expect(event.source).toBe(chatter);
  });

  it("marks the broadcaster when ids match", () => {
    const event = normalizeTwitchNotification(
      subscription("channel.chat.message"),
      { ...chatter, broadcaster_user_id: "1001" },
      metadata("meta-2"),
      undefined,
      1_700_000_000_000,
    );
    expect(event?.type === "chat" ? event.user.isBroadcaster : undefined).toBe(true);
  });

  it("maps deletes, follows, cheers, subs, gift subs and raids", () => {
    const deleted = normalizeTwitchNotification(
      subscription("channel.chat.message_delete"),
      { target_user_id: "77", target_user_login: "bad", target_user_name: "Bad", message_id: "m-1" },
      metadata("meta-3"),
      undefined,
      1_700_000_000_000,
    );
    expect(deleted?.type).toBe("chatDelete");
    if (deleted?.type === "chatDelete") {
      expect(deleted.messageIds).toEqual(["m-1"]);
      expect(deleted.userIds).toEqual(["77"]);
    }

    const follow = normalizeTwitchNotification(
      subscription("channel.follow"),
      {
        user_id: "88",
        user_login: "newbie",
        user_name: "Newbie",
        broadcaster_user_id: "1",
        broadcaster_user_login: "streamer",
        broadcaster_user_name: "Streamer",
      },
      metadata("meta-4"),
      undefined,
      1_700_000_000_000,
    );
    expect(follow?.type).toBe("follow");

    const cheer = normalizeTwitchNotification(
      subscription("channel.cheer"),
      {
        user_id: "89",
        user_login: "cheerer",
        user_name: "Cheerer",
        bits: 500,
        message: "cheer500",
        is_anonymous: false,
      },
      metadata("meta-5"),
      undefined,
      1_700_000_000_000,
    );
    expect(cheer?.type).toBe("bits");
    if (cheer?.type === "bits") {
      expect(cheer.bits).toBe(500);
      expect(cheer.message).toBe("cheer500");
    }

    const gift = normalizeTwitchNotification(
      subscription("channel.subscription.gift"),
      {
        user_id: "90",
        user_login: "gifter",
        user_name: "Gifter",
        total: 5,
        tier: "2000",
        is_anonymous: false,
      },
      metadata("meta-6"),
      undefined,
      1_700_000_000_000,
    );
    expect(gift?.type).toBe("giftSubscribe");
    if (gift?.type === "giftSubscribe") {
      expect(gift.count).toBe(5);
      expect(gift.tier).toBe("Tier 2");
    }

    const raid = normalizeTwitchNotification(
      subscription("channel.raid"),
      {
        from_broadcaster_user_id: "91",
        from_broadcaster_user_login: "raider",
        from_broadcaster_user_name: "Raider",
        viewers: 42,
      },
      metadata("meta-7"),
      undefined,
      1_700_000_000_000,
    );
    expect(raid?.type).toBe("raid");
    if (raid?.type === "raid") expect(raid.viewers).toBe(42);
  });

  it("keeps unknown subscriptions visible as system events", () => {
    const event = normalizeTwitchNotification(
      subscription("channel.goal.progress"),
      { goal: {} },
      metadata("meta-8"),
      undefined,
      1_700_000_000_000,
    );
    expect(event?.type).toBe("system");
    if (event?.type === "system") expect(event.originalType).toBe("channel.goal.progress");
  });

  it("does not duplicate when the same notification is normalized twice", () => {
    const first = normalizeTwitchNotification(
      subscription("channel.follow"),
      {
        user_id: "88",
        user_login: "newbie",
        user_name: "Newbie",
        broadcaster_user_id: "1",
        broadcaster_user_login: "streamer",
        broadcaster_user_name: "Streamer",
      },
      metadata("same-id"),
      undefined,
      1_700_000_000_000,
    );
    const second = normalizeTwitchNotification(
      subscription("channel.follow"),
      { user_id: "88", user_login: "newbie", user_name: "Newbie" },
      metadata("same-id"),
      undefined,
      1_700_000_000_000,
    );
    expect(first?.id).toBe(second?.id);
  });
});
