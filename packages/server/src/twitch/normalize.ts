/**
 * Converts Twitch EventSub notifications into the shared `UnifiedEvent` model.
 * Every converter keeps the original `event` object in `source`.
 */
import type {
  PlatformAccount,
  UnifiedBadge,
  UnifiedEvent,
  UnifiedMessageFragment,
  UnifiedUser,
} from "@tiklive/contracts";

type Obj = Record<string, unknown>;

const obj = (value: unknown): Obj | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const arr = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const nonEmpty = (value: string | undefined): string | undefined =>
  value !== undefined && value.length > 0 ? value : undefined;

function timestampOf(value: unknown, fallback: number): number {
  const parsed = str(value) ? Date.parse(str(value)!) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

type UserPrefix = "chatter" | "user" | "from_broadcaster" | "broadcaster" | "target_user" | "moderator";

function userFromEvent(event: Obj, prefix: UserPrefix): UnifiedUser | undefined {
  const key = (field: string) =>
    prefix === "user"
      ? field
      : prefix === "target_user"
        ? `target_${field}`
        : prefix === "moderator"
          ? `moderator_${field}`
          : `${prefix}_${field}`;
  const id = str(event[key("user_id")]);
  const username = str(event[key("user_login")]);
  const displayName = str(event[key("user_name")]);
  if (!username || !displayName) return undefined;
  const color = nonEmpty(str(event.color));
  const badges = badgesOf(event.badges);
  return {
    platform: "twitch",
    ...(id ? { id } : {}),
    username,
    displayName,
    badges,
    ...(color ? { color } : {}),
    ...(bool(event.is_moderator) === true ? { isModerator: true } : {}),
    ...(bool(event.is_subscriber) === true ? { isSubscriber: true } : {}),
    ...(bool(event.broadcaster) === true ? { isBroadcaster: true } : {}),
  };
}

function badgesOf(value: unknown): ReadonlyArray<UnifiedBadge> {
  return arr(value).flatMap((entry) => {
    const badge = obj(entry);
    const setId = str(badge?.set_id);
    const id = str(badge?.id);
    if (!setId || !id) return [];
    const info = str(badge?.info);
    return [
      {
        setId,
        id,
        label: info ?? (id === "1" ? setId : `${setId} ${id}`),
      },
    ];
  });
}

function fragmentsOf(value: unknown, fallbackText: string): ReadonlyArray<UnifiedMessageFragment> {
  const fragments: Array<UnifiedMessageFragment> = [];
  for (const entry of arr(value)) {
    const fragment = obj(entry);
    const type = str(fragment?.type);
    const text = str(fragment?.text) ?? "";
    if (type === "text") {
      if (text) fragments.push({ type: "text", text });
      continue;
    }
    if (type === "emote") {
      const emote = obj(fragment?.emote);
      const id = str(emote?.id);
      if (!id) {
        if (text) fragments.push({ type: "text", text });
        continue;
      }
      const ownerId = str(emote?.owner_id);
      const setId = str(emote?.emote_set_id);
      fragments.push({
        type: "emote",
        text: text || "emote",
        id,
        imageUrl: `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/2.0`,
        ...(ownerId ? { ownerId } : {}),
        ...(setId ? { setId } : {}),
      });
      continue;
    }
    if (type === "cheermote") {
      const cheermote = obj(fragment?.cheermote);
      const prefix = str(cheermote?.prefix);
      const bits = num(cheermote?.bits);
      const tier = num(cheermote?.tier);
      if (prefix && bits !== undefined) {
        fragments.push({
          type: "cheermote",
          text: text || `${prefix}${bits}`,
          prefix,
          bits,
          tier: tier ?? 1,
        });
        continue;
      }
    }
    if (type === "mention") {
      const mention = obj(fragment?.mention);
      const username = str(mention?.user_login);
      const userId = str(mention?.user_id);
      fragments.push({
        type: "mention",
        text: text || `@${username ?? "user"}`,
        ...(username ? { username } : {}),
        ...(userId ? { userId } : {}),
      });
      continue;
    }
    if (text) fragments.push({ type: "text", text });
  }
  if (fragments.length === 0 && fallbackText) fragments.push({ type: "text", text: fallbackText });
  return fragments;
}

function giftTier(value: unknown): string | undefined {
  const tier = str(value);
  if (!tier) return undefined;
  return tier.startsWith("1000")
    ? "Tier 1"
    : tier.startsWith("2000")
      ? "Tier 2"
      : tier.startsWith("3000")
        ? "Tier 3"
        : tier;
}

export interface TwitchEventContext {
  readonly subscriptionType: string;
  readonly subscriptionId: string;
  readonly messageId: string;
  readonly receivedAt: number;
}

/**
 * Returns a normalized event for a Twitch notification. Unknown EventSub types
 * still produce a `system` event so future subscriptions are visible instead of
 * being silently discarded.
 */
export function normalizeTwitchNotification(
  subscription: Obj,
  event: Obj,
  metadata: Obj,
  account: PlatformAccount | undefined,
  now = Date.now(),
): UnifiedEvent | undefined {
  const type = str(subscription.type) ?? "unknown";
  const subscriptionId = str(subscription.id) ?? "subscription";
  const messageId = str(metadata.message_id) ?? str(event.message_id) ?? `${subscriptionId}-${now}`;
  const timestamp = timestampOf(metadata.message_timestamp, now);
  const ctx: TwitchEventContext = {
    subscriptionType: type,
    subscriptionId,
    messageId,
    receivedAt: now,
  };
  const base = {
    id: `twitch:${messageId}`,
    platform: "twitch" as const,
    timestamp,
    metadata: {
      subscriptionType: ctx.subscriptionType,
      subscriptionId: ctx.subscriptionId,
      eventMessageId: messageId,
    },
  };
  const broadcaster = userFromEvent(event, "broadcaster");

  switch (type) {
    case "channel.chat.message": {
      const user = userFromEvent(event, "chatter");
      if (!user) return undefined;
      const message = obj(event.message);
      const text = str(message?.text) ?? "";
      const sourceMessageId = str(event.message_id) ?? messageId;
      const messageType = str(event.message_type);
      return {
        ...base,
        type: "chat",
        user: {
          ...user,
          ...(str(event.broadcaster_user_id) !== undefined && str(event.broadcaster_user_id) === user.id
            ? { isBroadcaster: true }
            : {}),
        },
        message: { text, fragments: fragmentsOf(message?.fragments, text) },
        sourceId: sourceMessageId,
        source: event,
        metadata: {
          ...base.metadata,
          messageType: messageType ?? "text",
          ...(str(event.channel_points_custom_reward_id)
            ? { channelPointsRewardId: str(event.channel_points_custom_reward_id) }
            : {}),
          ...(obj(event.cheer) ? { bits: num(obj(event.cheer)?.bits) ?? 0 } : {}),
        },
      };
    }
    case "channel.chat.message_delete": {
      const target = userFromEvent(event, "target_user");
      const messageIds = [str(event.message_id)].filter((id): id is string => Boolean(id));
      return {
        ...base,
        type: "chatDelete",
        messageIds,
        userIds: target?.id ? [target.id] : [],
        source: event,
      };
    }
    case "channel.chat.clear_user_messages": {
      const target = userFromEvent(event, "target_user");
      return {
        ...base,
        type: "chatDelete",
        messageIds: [],
        userIds: target?.id ? [target.id] : [],
        source: event,
      };
    }
    case "channel.chat.clear":
      return { ...base, type: "chatDelete", messageIds: [], userIds: [], source: event };
    case "channel.follow": {
      const user = userFromEvent(event, "user");
      if (!user) return undefined;
      return { ...base, type: "follow", user, source: event };
    }
    case "channel.cheer": {
      const anonymous = bool(event.is_anonymous) === true;
      const user =
        anonymous || !str(event.user_id)
          ? {
              platform: "twitch" as const,
              username: "anonymous",
              displayName: "Anónimo",
              badges: [],
            }
          : userFromEvent(event, "user");
      if (!user) return undefined;
      const bits = num(event.bits) ?? 0;
      const message = str(event.message);
      return {
        ...base,
        type: "bits",
        user,
        bits,
        ...(message ? { message } : {}),
        source: event,
        metadata: { ...base.metadata, anonymous },
      };
    }
    case "channel.subscribe": {
      const user = userFromEvent(event, "user");
      if (!user) return undefined;
      const tier = giftTier(event.tier);
      return {
        ...base,
        type: "subscribe",
        user,
        ...(tier ? { tier } : {}),
        months: 1,
        source: event,
        metadata: { ...base.metadata, isGift: bool(event.is_gift) === true },
      };
    }
    case "channel.subscription.message": {
      const user = userFromEvent(event, "user");
      if (!user) return undefined;
      const message = obj(event.message);
      const text = str(message?.text);
      const tier = giftTier(event.tier);
      return {
        ...base,
        type: "resubscribe",
        user,
        ...(tier ? { tier } : {}),
        months: num(event.streak_months) ?? num(event.duration_months) ?? 1,
        totalMonths: num(event.cumulative_months) ?? num(event.duration_months) ?? 1,
        ...(text ? { message: text } : {}),
        source: event,
      };
    }
    case "channel.subscription.gift": {
      const gifter = userFromEvent(event, "user");
      const anonymous = bool(event.is_anonymous) === true;
      const count = num(event.total) ?? 1;
      const tier = giftTier(event.tier);
      return {
        ...base,
        type: "giftSubscribe",
        ...(gifter && !anonymous ? { user: gifter, gifter } : {}),
        count,
        ...(tier ? { tier } : {}),
        isAnonymous: anonymous,
        source: event,
        metadata: { ...base.metadata, cumulativeTotal: num(event.cumulative_total) ?? 0 },
      };
    }
    case "channel.raid": {
      const user = userFromEvent(event, "from_broadcaster");
      if (!user) return undefined;
      return {
        ...base,
        type: "raid",
        user,
        viewers: num(event.viewers) ?? 0,
        source: event,
      };
    }
    case "channel.moderate": {
      const moderator = userFromEvent(event, "moderator");
      const target = userFromEvent(event, "target_user");
      const action = str(event.action) ?? "unknown";
      return {
        ...base,
        type: "moderation",
        action:
          action === "ban"
            ? "ban"
            : action === "timeout"
              ? "timeout"
              : action === "delete"
                ? "delete"
                : "unknown",
        ...(target?.id ? { targetUserId: target.id } : {}),
        ...(target?.displayName ? { targetDisplayName: target.displayName } : {}),
        messageIds: [],
        ...(moderator ? { user: moderator } : {}),
        source: event,
        metadata: { ...base.metadata, action, reason: str(event.reason) ?? "" },
      };
    }
    default: {
      const originalType = type.split(".").at(-1) ?? type;
      if (originalType === "stream.offline" || originalType === "stream.online") {
        return {
          ...base,
          type: "streamEnd",
          reason: originalType === "stream.offline" ? "offline" : "online",
          source: event,
          metadata: { ...base.metadata, stream: originalType },
        };
      }
      return {
        ...base,
        type: "system",
        originalType: type,
        ...(broadcaster ? { user: broadcaster } : {}),
        source: event,
      };
    }
  }
}

export function twitchAccountFromUser(account: PlatformAccount): PlatformAccount {
  return account;
}
