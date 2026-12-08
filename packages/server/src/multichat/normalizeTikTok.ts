/**
 * Maps the original TikTok `LiveEvent` union into the shared chat model while
 * preserving the full original event in `source`.
 */
import type {
  LiveEvent,
  LiveUser,
  UnifiedBadge,
  UnifiedEvent,
  UnifiedUser,
} from "@tiklive/contracts";

function badgesOf(user: LiveUser): ReadonlyArray<UnifiedBadge> {
  const badges: Array<UnifiedBadge> = [];
  if (user.isModerator) badges.push({ setId: "moderator", id: "1", label: "Moderador" });
  if (user.isSubscriber) badges.push({ setId: "subscriber", id: "1", label: "Suscriptor" });
  if (user.isFollower) badges.push({ setId: "follower", id: "1", label: "Seguidor" });
  if (user.isGifter) badges.push({ setId: "gifter", id: "1", label: "Gifter" });
  if (user.gifterLevel !== undefined)
    badges.push({ setId: "gifter-level", id: String(user.gifterLevel), label: `Nv ${user.gifterLevel}` });
  return badges;
}

export function userFromTikTok(user: LiveUser): UnifiedUser {
  return {
    platform: "tiktok",
    id: user.userId,
    username: user.uniqueId,
    displayName: user.nickname,
    avatarUrl: user.profilePictureUrl,
    badges: badgesOf(user),
    ...(user.isModerator ? { isModerator: true } : {}),
    ...(user.isSubscriber ? { isSubscriber: true } : {}),
    // followStatus "friend" counts as a follower (mutual), same as the TikTok rule audience.
    ...(user.isFollower === true || user.followStatus === "follower" || user.followStatus === "friend"
      ? { isFollower: true }
      : {}),
  };
}

let synthetic = 0;

/** Converts one TikTok event. `seq` makes ids unique even when TikTok omits msgId. */
export function normalizeTikTokEvent(event: LiveEvent): UnifiedEvent {
  const sourceId = event.msgId ?? `${event.type}-${event.timestamp}-${++synthetic}`;
  const base = {
    id: `tiktok:${sourceId}`,
    platform: "tiktok" as const,
    timestamp: event.timestamp,
    source: event,
    metadata: {
      originalType: event.type,
      ...(event.msgId ? { sourceMessageId: event.msgId } : {}),
    },
  };
  switch (event.type) {
    case "chat":
      return {
        ...base,
        type: "chat",
        user: userFromTikTok(event.user),
        message: {
          text: event.comment,
          fragments:
            event.emotes.length > 0
              ? event.emotes.map((emote) => ({
                  type: "emote" as const,
                  text: emote.emoteId,
                  id: emote.emoteId,
                  imageUrl: emote.imageUrl,
                }))
              : [{ type: "text" as const, text: event.comment }],
        },
        sourceId,
      };
    case "chatDelete":
      return {
        ...base,
        type: "chatDelete",
        messageIds: event.msgIds,
        userIds: event.userIds,
      };
    case "gift":
      return {
        ...base,
        type: "gift",
        user: userFromTikTok(event.user),
        gift: {
          id: String(event.giftId),
          name: event.giftName,
          imageUrl: event.giftImageUrl,
          coins: event.diamondCount,
          count: event.repeatCount,
          totalCoins: event.totalDiamonds,
          streaking: event.streaking,
          groupId: event.groupId,
        },
        ...(event.receiver
          ? { recipient: { id: event.receiver.userId, displayName: event.receiver.nickname } }
          : {}),
        metadata: { ...base.metadata, totalDiamonds: event.totalDiamonds },
      };
    case "like":
      return {
        ...base,
        type: "like",
        user: userFromTikTok(event.user),
        count: event.likeCount,
        total: event.totalLikeCount,
      };
    case "follow":
      return { ...base, type: "follow", user: userFromTikTok(event.user) };
    case "share":
      return { ...base, type: "share", user: userFromTikTok(event.user) };
    case "join":
      return { ...base, type: "join", user: userFromTikTok(event.user) };
    case "subscribe":
      return {
        ...base,
        type: "subscribe",
        user: userFromTikTok(event.user),
        months: event.subMonth,
      };
    case "question":
      return {
        ...base,
        type: "question",
        user: userFromTikTok(event.user),
        question: event.question,
      };
    case "viewers":
      return { ...base, type: "viewers", viewers: event.viewerCount };
    case "streamEnd":
      return { ...base, type: "streamEnd", reason: event.reason };
    case "emote":
      return {
        ...base,
        type: "system",
        originalType: "emote",
        user: userFromTikTok(event.user),
        text: event.emotes.map((emote) => emote.emoteId).join(" "),
      };
    case "battle":
    case "battleScore":
    case "goal":
      return {
        ...base,
        type: "system",
        originalType: event.type,
      };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
