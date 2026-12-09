/**
 * Contracts for the unified multi-platform chat (TikTok, Twitch, Kick, YouTube Live).
 *
 * These types are additive: the original `LiveEvent` and `/ws` protocol are
 * untouched. A `UnifiedEvent` always keeps the platform's original payload in
 * `source`, so no information is lost when it is converted.
 */
import * as Schema from "effect/Schema";
import { MediaUrl, RuleStep, SoundStep } from "./rules.ts";

export const Platform = Schema.Literals(["tiktok", "twitch", "kick", "youtube"]);
export type Platform = typeof Platform.Type;

const Count = Schema.Finite;
const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));

export const UnifiedBadge = Schema.Struct({
  setId: Schema.String,
  id: Schema.String,
  label: Schema.optionalKey(Schema.String),
  imageUrl: Schema.optionalKey(Schema.String),
});
export type UnifiedBadge = typeof UnifiedBadge.Type;

export const UnifiedUser = Schema.Struct({
  platform: Platform,
  /** Stable source id. Never use the display name as an identity. */
  id: Schema.optionalKey(Schema.String),
  /** Platform login/handle, without a leading @. */
  username: Schema.String,
  displayName: Schema.String,
  avatarUrl: Schema.optionalKey(Schema.String),
  /** Chat color as `#rrggbb`, when the platform provides one. */
  color: Schema.optionalKey(Schema.String),
  badges: Schema.Array(UnifiedBadge),
  isModerator: Schema.optionalKey(Schema.Boolean),
  isSubscriber: Schema.optionalKey(Schema.Boolean),
  isBroadcaster: Schema.optionalKey(Schema.Boolean),
  isVip: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether the viewer follows the channel. TikTok reports it per message; Twitch's anonymous
   * chat transport doesn't, so there it stays absent and follower checks treat it as unknown.
   */
  isFollower: Schema.optionalKey(Schema.Boolean),
});
export type UnifiedUser = typeof UnifiedUser.Type;

export const TextFragment = Schema.Struct({
  type: Schema.tag("text"),
  text: Schema.String,
});
export const EmoteFragment = Schema.Struct({
  type: Schema.tag("emote"),
  text: Schema.String,
  id: Schema.String,
  imageUrl: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(Schema.String),
  setId: Schema.optionalKey(Schema.String),
});
export const MentionFragment = Schema.Struct({
  type: Schema.tag("mention"),
  text: Schema.String,
  username: Schema.optionalKey(Schema.String),
  userId: Schema.optionalKey(Schema.String),
});
export const CheermoteFragment = Schema.Struct({
  type: Schema.tag("cheermote"),
  text: Schema.String,
  prefix: Schema.String,
  bits: Count,
  tier: Count,
});
export const UnifiedMessageFragment = Schema.Union([
  TextFragment,
  EmoteFragment,
  MentionFragment,
  CheermoteFragment,
]).pipe(Schema.toTaggedUnion("type"));
export type UnifiedMessageFragment = typeof UnifiedMessageFragment.Type;

export const UnifiedMessage = Schema.Struct({
  text: Schema.String,
  fragments: Schema.Array(UnifiedMessageFragment),
});
export type UnifiedMessage = typeof UnifiedMessage.Type;

export const UnifiedGift = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  imageUrl: Schema.optionalKey(Schema.String),
  /** Coin/diamond value of one unit. For Twitch gift subs this is 0. */
  coins: Count,
  count: Count,
  totalCoins: Count,
  streaking: Schema.Boolean,
  groupId: Schema.optionalKey(Schema.String),
});
export type UnifiedGift = typeof UnifiedGift.Type;

export const UnifiedRecipient = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  displayName: Schema.String,
});
export type UnifiedRecipient = typeof UnifiedRecipient.Type;

const eventBase = {
  /** Globally unique: `${platform}:${source id}`. */
  id: Schema.String,
  platform: Platform,
  /** Unix ms. */
  timestamp: Count,
  user: Schema.optionalKey(UnifiedUser),
  /** The untouched platform event. Kept for rules, debugging and future fields. */
  source: Schema.Unknown,
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  /** True for locally generated test events. Live simulations still flow through the real
   *  pipeline (history, rules, overlays); overlays may use this flag to mark them. */
  simulated: Schema.optionalKey(Schema.Boolean),
};

export const UnifiedChatEvent = Schema.Struct({
  type: Schema.tag("chat"),
  ...eventBase,
  user: UnifiedUser,
  message: UnifiedMessage,
  /** Platform message id, when it differs from `id`. */
  sourceId: Schema.optionalKey(Schema.String),
});
export type UnifiedChatEvent = typeof UnifiedChatEvent.Type;

export const UnifiedChatDeleteEvent = Schema.Struct({
  type: Schema.tag("chatDelete"),
  ...eventBase,
  messageIds: Schema.Array(Schema.String),
  userIds: Schema.Array(Schema.String),
});
export type UnifiedChatDeleteEvent = typeof UnifiedChatDeleteEvent.Type;

export const UnifiedGiftEvent = Schema.Struct({
  type: Schema.tag("gift"),
  ...eventBase,
  user: UnifiedUser,
  gift: UnifiedGift,
  recipient: Schema.optionalKey(UnifiedRecipient),
});
export type UnifiedGiftEvent = typeof UnifiedGiftEvent.Type;

export const UnifiedLikeEvent = Schema.Struct({
  type: Schema.tag("like"),
  ...eventBase,
  user: UnifiedUser,
  count: Count,
  total: Count,
});
export type UnifiedLikeEvent = typeof UnifiedLikeEvent.Type;

export const UnifiedFollowEvent = Schema.Struct({
  type: Schema.tag("follow"),
  ...eventBase,
  user: UnifiedUser,
});
export type UnifiedFollowEvent = typeof UnifiedFollowEvent.Type;

export const UnifiedShareEvent = Schema.Struct({
  type: Schema.tag("share"),
  ...eventBase,
  user: UnifiedUser,
});
export type UnifiedShareEvent = typeof UnifiedShareEvent.Type;

export const UnifiedJoinEvent = Schema.Struct({
  type: Schema.tag("join"),
  ...eventBase,
  user: UnifiedUser,
});
export type UnifiedJoinEvent = typeof UnifiedJoinEvent.Type;

export const UnifiedSubscribeEvent = Schema.Struct({
  type: Schema.tag("subscribe"),
  ...eventBase,
  user: UnifiedUser,
  tier: Schema.optionalKey(Schema.String),
  months: Schema.optionalKey(Count),
  /** Twitch resub messages include a user-written message. */
  message: Schema.optionalKey(Schema.String),
});
export type UnifiedSubscribeEvent = typeof UnifiedSubscribeEvent.Type;

export const UnifiedResubscribeEvent = Schema.Struct({
  type: Schema.tag("resubscribe"),
  ...eventBase,
  user: UnifiedUser,
  tier: Schema.optionalKey(Schema.String),
  /** Months in this streak. */
  months: Count,
  /** Total months subscribed. */
  totalMonths: Count,
  message: Schema.optionalKey(Schema.String),
});
export type UnifiedResubscribeEvent = typeof UnifiedResubscribeEvent.Type;

export const UnifiedGiftSubscribeEvent = Schema.Struct({
  type: Schema.tag("giftSubscribe"),
  ...eventBase,
  user: Schema.optionalKey(UnifiedUser),
  /** The viewer who bought the gift subs. */
  gifter: Schema.optionalKey(UnifiedUser),
  recipient: Schema.optionalKey(UnifiedRecipient),
  tier: Schema.optionalKey(Schema.String),
  count: Count,
  isAnonymous: Schema.optionalKey(Schema.Boolean),
});
export type UnifiedGiftSubscribeEvent = typeof UnifiedGiftSubscribeEvent.Type;

export const UnifiedBitsEvent = Schema.Struct({
  type: Schema.tag("bits"),
  ...eventBase,
  user: UnifiedUser,
  bits: Count,
  message: Schema.optionalKey(Schema.String),
});
export type UnifiedBitsEvent = typeof UnifiedBitsEvent.Type;

export const UnifiedRaidEvent = Schema.Struct({
  type: Schema.tag("raid"),
  ...eventBase,
  user: UnifiedUser,
  viewers: Count,
});
export type UnifiedRaidEvent = typeof UnifiedRaidEvent.Type;

export const UnifiedModerationEvent = Schema.Struct({
  type: Schema.tag("moderation"),
  ...eventBase,
  action: Schema.Literals(["delete", "clear", "ban", "timeout", "unknown"]),
  targetUserId: Schema.optionalKey(Schema.String),
  targetDisplayName: Schema.optionalKey(Schema.String),
  messageIds: Schema.Array(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});
export type UnifiedModerationEvent = typeof UnifiedModerationEvent.Type;

export const UnifiedViewerEvent = Schema.Struct({
  type: Schema.tag("viewers"),
  ...eventBase,
  viewers: Count,
});
export type UnifiedViewerEvent = typeof UnifiedViewerEvent.Type;

export const UnifiedStreamEndEvent = Schema.Struct({
  type: Schema.tag("streamEnd"),
  ...eventBase,
  reason: Schema.String,
});
export type UnifiedStreamEndEvent = typeof UnifiedStreamEndEvent.Type;

/** A normalized platform event without a dedicated UI treatment yet (battle, goal, ...). */
export const UnifiedSystemEvent = Schema.Struct({
  type: Schema.tag("system"),
  ...eventBase,
  /** Name of the original platform event, e.g. `battle`. */
  originalType: Schema.String,
  text: Schema.optionalKey(Schema.String),
});
export type UnifiedSystemEvent = typeof UnifiedSystemEvent.Type;

export const UnifiedQuestionEvent = Schema.Struct({
  type: Schema.tag("question"),
  ...eventBase,
  user: UnifiedUser,
  question: Schema.String,
});
export type UnifiedQuestionEvent = typeof UnifiedQuestionEvent.Type;

export const UnifiedEvent = Schema.Union([
  UnifiedChatEvent,
  UnifiedChatDeleteEvent,
  UnifiedGiftEvent,
  UnifiedLikeEvent,
  UnifiedFollowEvent,
  UnifiedShareEvent,
  UnifiedJoinEvent,
  UnifiedSubscribeEvent,
  UnifiedResubscribeEvent,
  UnifiedGiftSubscribeEvent,
  UnifiedBitsEvent,
  UnifiedRaidEvent,
  UnifiedModerationEvent,
  UnifiedViewerEvent,
  UnifiedStreamEndEvent,
  UnifiedSystemEvent,
  UnifiedQuestionEvent,
]).pipe(Schema.toTaggedUnion("type"));
export type UnifiedEvent = typeof UnifiedEvent.Type;

export type UnifiedEventType = UnifiedEvent["type"];
export type UnifiedEventOf<T extends UnifiedEventType> = Extract<UnifiedEvent, { readonly type: T }>;
export const UNIFIED_EVENT_TYPES = UnifiedEvent.discriminants as ReadonlyArray<UnifiedEventType>;
export const UnifiedEventType = Schema.Literals(UNIFIED_EVENT_TYPES);

// ---- connection state ----

export const ConnectionState = Schema.Literals([
  "disconnected",
  "initializing",
  "authenticating",
  "connecting",
  "connected",
  "reconnecting",
  "waiting",
  "error",
  "disabled",
]);
export type ConnectionState = typeof ConnectionState.Type;

export const PlatformAccount = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  displayName: Schema.String,
  avatarUrl: Schema.optionalKey(Schema.String),
});
export type PlatformAccount = typeof PlatformAccount.Type;

export const PlatformStatus = Schema.Struct({
  platform: Platform,
  state: ConnectionState,
  account: Schema.optionalKey(PlatformAccount),
  channel: Schema.optionalKey(Schema.String),
  /** Scopes Twitch granted; empty for TikTok. */
  scopes: Schema.Array(Schema.String),
  /** Active EventSub subscription types, when applicable. */
  subscriptions: Schema.Array(Schema.String),
  connectedSince: Schema.optionalKey(Count),
  lastEventAt: Schema.optionalKey(Count),
  error: Schema.optionalKey(Schema.String),
  warnings: Schema.Array(Schema.String),
  reconnectAttempts: Schema.optionalKey(Count),
});
export type PlatformStatus = typeof PlatformStatus.Type;

export const ObsStatus = Schema.Struct({
  state: Schema.Literals(["disconnected", "connecting", "connected", "error"]),
  url: Schema.optionalKey(Schema.String),
  currentScene: Schema.optionalKey(Schema.String),
  scenes: Schema.Array(Schema.String),
  error: Schema.optionalKey(Schema.String),
  connectedSince: Schema.optionalKey(Count),
});
export type ObsStatus = typeof ObsStatus.Type;

/** Live state of the server-side text-to-speech queue (see `TtsSettings`). */
export const TtsQueueState = Schema.Struct({
  /** Speak steps waiting to be read aloud. */
  pendingCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Text of the reading in progress, if any. */
  speakingText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(600))),
  /** True while the queue is paused by a mute control. */
  muted: Schema.Boolean,
});
export type TtsQueueState = typeof TtsQueueState.Type;

export const MultichatStatus = Schema.Struct({
  tiktok: PlatformStatus,
  twitch: PlatformStatus,
  kick: PlatformStatus,
  youtube: PlatformStatus,
  obs: ObsStatus,
  /** Absent while no TTS queue state has been reported yet. */
  tts: Schema.optionalKey(TtsQueueState),
  serverTime: Count,
});
export type MultichatStatus = typeof MultichatStatus.Type;

// ---- multichat WebSocket protocol ----

export const MULTICHAT_PROTOCOL_VERSION = 1;

export const MultichatSubscribe = Schema.Struct({
  action: Schema.tag("subscribe"),
  /** Replay up to `limit` recent events. Default true. */
  replay: Schema.optionalKey(Schema.Boolean),
  /** Only these event types. Omit for all. */
  types: Schema.optionalKey(Schema.Array(UnifiedEventType)),
  /** Only these platforms. Omit for all. */
  platforms: Schema.optionalKey(Schema.Array(Platform)),
});
export type MultichatSubscribe = typeof MultichatSubscribe.Type;

export const MultichatUnsubscribe = Schema.Struct({
  action: Schema.tag("unsubscribe"),
});
export type MultichatUnsubscribe = typeof MultichatUnsubscribe.Type;

export const MultichatClientMessage = Schema.Union([MultichatSubscribe, MultichatUnsubscribe]).pipe(
  Schema.toTaggedUnion("action"),
);
export type MultichatClientMessage = typeof MultichatClientMessage.Type;

export const MultichatHello = Schema.Struct({
  type: Schema.tag("hello"),
  protocolVersion: Count,
  serverVersion: Schema.String,
});
export const MultichatSnapshot = Schema.Struct({
  type: Schema.tag("snapshot"),
  events: Schema.Array(UnifiedEvent),
  status: MultichatStatus,
});
export const MultichatEvents = Schema.Struct({
  type: Schema.tag("events"),
  events: Schema.Array(UnifiedEvent),
});
export const MultichatStatusMessage = Schema.Struct({
  type: Schema.tag("status"),
  status: MultichatStatus,
});
export const MultichatActionMessage = Schema.Struct({
  type: Schema.tag("action"),
  source: Platform,
  ruleId: Schema.String,
  ruleName: Schema.String,
  eventId: Schema.String,
  steps: Schema.Array(RuleStep),
});
export const MultichatErrorMessage = Schema.Struct({
  type: Schema.tag("error"),
  code: Schema.String,
  message: Schema.String,
});
/** Real-time control for an overlay page (e.g. skip or clear the alerts queue). */
export const MultichatOverlayControl = Schema.Struct({
  type: Schema.tag("overlay.control"),
  /** `alerts` is the alerts overlay; `tts` is the speak pipeline in the actions overlay. */
  target: Schema.Literals(["alerts", "tts"]),
  action: Schema.Literals(["skip", "clear", "mute", "unmute"]),
});
export type MultichatOverlayControl = typeof MultichatOverlayControl.Type;
export type TtsControlAction = (typeof MultichatOverlayControl.Type)["action"];

/** Body of `POST /api/tts/control`. */
export const TtsControlRequest = Schema.Struct({
  action: Schema.Literals(["skip", "clear", "mute", "unmute"]),
});
export type TtsControlRequest = typeof TtsControlRequest.Type;

/** Pushed to every overlay when a soundboard pad is triggered (`POST /api/soundboard/:id/play`). */
export const MultichatSoundboardPlay = Schema.Struct({
  type: Schema.tag("soundboard.play"),
  padId: Schema.String,
  label: Schema.String,
  /** Resolved playback URL (a `/media/...` path or an absolute http(s) URL). */
  url: Schema.String,
  /** Playback volume, 0-100. The overlay maps it to `Audio.volume`. */
  volume: Count,
});
export type MultichatSoundboardPlay = typeof MultichatSoundboardPlay.Type;

// ---- live interactivity: poll + wheel wire messages ----

/** One option of a chat poll, with its running vote count. */
export const PollOption = Schema.Struct({
  /** Vote key: "1".."6" or a short keyword. Chat votes match it case-insensitively. */
  key: Schema.String,
  label: Schema.String,
  votes: Count,
});
export type PollOption = typeof PollOption.Type;

/** State of the current (or last closed) poll. `poll.update` with `null` clears the overlay. */
export const PollState = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  options: Schema.Array(PollOption),
  status: Schema.Literals(["open", "closed"]),
  /** Epoch ms when the poll started. */
  startedAt: Schema.Number,
  /** Epoch ms of the scheduled auto-close, when one was requested. */
  endsAt: Schema.optionalKey(Schema.Number),
  /** Winning option key once closed (first option wins ties). */
  winnerKey: Schema.optionalKey(Schema.String),
  /** One vote per user, so this equals the number of voters. */
  totalVotes: Count,
});
export type PollState = typeof PollState.Type;

/** Broadcast on every poll change (votes are throttled server-side). */
export const MultichatPollUpdate = Schema.Struct({
  type: Schema.tag("poll.update"),
  poll: Schema.NullOr(PollState),
});
export type MultichatPollUpdate = typeof MultichatPollUpdate.Type;

/** One slice of the prize wheel, persisted in `<dataDir>/multichat/wheel.json`. */
export const WheelSegment = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
  /** Relative integer weight; the server picks winners proportionally. */
  weight: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  /** Slice color as `#rrggbb`. */
  color: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  /** Unified rule fired when the slice wins. */
  ruleId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/))),
  /** Sentence spoken through the TTS pipeline when the slice wins. */
  tts: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
export type WheelSegment = typeof WheelSegment.Type;

/** A server-decided wheel result. `angleDeg` is deterministic so every overlay instance
 *  stops with the same slice under the pointer (pointer at 12 o'clock, clockwise rotation). */
export const WheelSpin = Schema.Struct({
  spinId: Schema.String,
  /** Winning segment id. */
  winnerId: Schema.String,
  /** Winner index into `segments`. */
  winnerIndex: Count,
  /** Final rest rotation in degrees, 0-360: rotate the wheel clockwise by this so the
   *  winner's slice center sits under the top pointer. */
  angleDeg: Schema.Number,
  /** Suggested animation duration in ms; the server runs the slice's action after it. */
  durationMs: Schema.Number,
  startedAt: Schema.Number,
  /** Platform the spin belongs to. The resulting activity event is logged there. */
  platform: Schema.optionalKey(Platform),
  /** Segment snapshot at spin time, so late joiners render the same wheel. */
  segments: Schema.Array(WheelSegment),
});
export type WheelSpin = typeof WheelSpin.Type;

/** Broadcast when `POST /api/wheel/spin` runs; overlays animate, then show the winner. */
export const MultichatWheelSpin = Schema.Struct({
  type: Schema.tag("wheel.spin"),
  spin: WheelSpin,
});
export type MultichatWheelSpin = typeof MultichatWheelSpin.Type;

export const MultichatServerMessage = Schema.Union([
  MultichatHello,
  MultichatSnapshot,
  MultichatEvents,
  MultichatStatusMessage,
  MultichatActionMessage,
  MultichatOverlayControl,
  MultichatSoundboardPlay,
  MultichatPollUpdate,
  MultichatWheelSpin,
  MultichatErrorMessage,
]).pipe(Schema.toTaggedUnion("type"));
export type MultichatServerMessage = typeof MultichatServerMessage.Type;

// ---- settings ----

export const TwitchSettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** Public OAuth client id. Never a client secret. */
  clientId: Schema.String,
  /** Channel login to read chat from. Defaults to the authorized account. */
  channel: Schema.String,
  autoConnect: Schema.Boolean,
});
export type TwitchSettings = typeof TwitchSettings.Type;

export const TikTokSettings = Schema.Struct({
  enabled: Schema.Boolean,
  username: Schema.String,
  autoConnect: Schema.Boolean,
});
export type TikTokSettings = typeof TikTokSettings.Type;

export const KickSettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** Channel slug, e.g. "adinross" for kick.com/adinross. */
  channel: Schema.String,
  autoConnect: Schema.Boolean,
});
export type KickSettings = typeof KickSettings.Type;

export const YouTubeSettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** Video id, live stream URL (watch?v= / youtu.be / .../live) or @handle — resolved on connect. */
  source: Schema.String,
  autoConnect: Schema.Boolean,
});
export type YouTubeSettings = typeof YouTubeSettings.Type;

export const ChatSettings = Schema.Struct({
  historyLimit: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 5_000 })),
  autoScroll: Schema.Boolean,
  showJoins: Schema.Boolean,
  showViewerCounts: Schema.Boolean,
  timestamps: Schema.Boolean,
  compact: Schema.Boolean,
});
export type ChatSettings = typeof ChatSettings.Type;

export const ObsSettings = Schema.Struct({
  enabled: Schema.Boolean,
  url: Schema.String,
  /** The password itself is stored in the encrypted secret store, never here. */
  hasPassword: Schema.Boolean,
  autoConnect: Schema.Boolean,
});
export type ObsSettings = typeof ObsSettings.Type;

// ---- TTS queue policy and per-platform voice profiles ----

/**
 * Platforms a voice profile can be configured for. All four connectors
 * (`tiktok`, `twitch`, `kick`, `youtube`) emit events into the TTS queue.
 */
export const TtsPlatform = Schema.Literals(["tiktok", "twitch", "kick", "youtube"]);
export type TtsPlatform = typeof TtsPlatform.Type;

/** Anti-spam policy applied by the server-side speak queue. */
export const TtsQueuePolicy = Schema.Struct({
  /** Maximum characters read aloud per message. Longer text is cut at a word boundary. */
  maxChars: Schema.Int.check(Schema.isBetween({ minimum: 20, maximum: 600 })),
  /** Identical text arriving within this window is ignored. 0 disables deduplication. */
  dedupeWindowSec: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3600 })),
  /** Minimum seconds between readings from the same user. Absent or 0 means no limit. */
  ratePerUserSec: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3600 }))),
});
export type TtsQueuePolicy = typeof TtsQueuePolicy.Type;

/**
 * Default Piper/browser voice parameters applied per platform. A profile field only fills
 * a speak step that doesn't set its own value, so explicit rule choices always win.
 */
export const TtsVoiceProfile = Schema.Struct({
  /** Piper voice id (`piper:...`) or browser voice name. */
  voice: Schema.optionalKey(Text(200)),
  rate: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 2 }))),
  pitch: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
  volume: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
});
export type TtsVoiceProfile = typeof TtsVoiceProfile.Type;

export const TtsVoiceProfiles = Schema.Struct({
  tiktok: Schema.optionalKey(TtsVoiceProfile),
  twitch: Schema.optionalKey(TtsVoiceProfile),
  kick: Schema.optionalKey(TtsVoiceProfile),
  youtube: Schema.optionalKey(TtsVoiceProfile),
});
export type TtsVoiceProfiles = typeof TtsVoiceProfiles.Type;

export const TtsSettings = Schema.Struct({
  /** When false, speak steps play immediately like before (no queue, no filters). */
  enabled: Schema.Boolean,
  policy: TtsQueuePolicy,
  profiles: TtsVoiceProfiles,
});
export type TtsSettings = typeof TtsSettings.Type;

/** Language used for alert texts and localized gift names. */
export const AlertLanguage = Schema.Literals(["es-MX", "en"]);
export type AlertLanguage = typeof AlertLanguage.Type;

/** Release channel the in-app updater follows: stable tags (`v*`) or canary pre-releases. */
export const UpdateChannel = Schema.Literals(["stable", "canary"]);
export type UpdateChannel = typeof UpdateChannel.Type;

export const MultichatSettings = Schema.Struct({
  version: Schema.Int,
  /** Language for visible alert texts and gift names. */
  alertLanguage: AlertLanguage,
  /** When true, speak steps skip comments that are not mostly Spanish. */
  ttsOnlySpanish: Schema.Boolean,
  /** Release channel used by the in-app updater (Configuración → Actualizaciones). */
  updateChannel: UpdateChannel,
  tiktok: TikTokSettings,
  twitch: TwitchSettings,
  kick: KickSettings,
  youtube: YouTubeSettings,
  chat: ChatSettings,
  obs: ObsSettings,
  tts: TtsSettings,
});
export type MultichatSettings = typeof MultichatSettings.Type;

export const DEFAULT_MULTICHAT_SETTINGS: MultichatSettings = {
  version: 1,
  alertLanguage: "es-MX",
  ttsOnlySpanish: true,
  updateChannel: "stable",
  tiktok: { enabled: true, username: "", autoConnect: false },
  twitch: { enabled: true, clientId: "", channel: "", autoConnect: false },
  kick: { enabled: true, channel: "", autoConnect: false },
  youtube: { enabled: true, source: "", autoConnect: false },
  chat: {
    historyLimit: 1000,
    autoScroll: true,
    showJoins: true,
    showViewerCounts: false,
    timestamps: true,
    compact: false,
  },
  obs: { enabled: false, url: "ws://127.0.0.1:4455", hasPassword: false, autoConnect: false },
  tts: {
    enabled: true,
    policy: { maxChars: 180, dedupeWindowSec: 10 },
    profiles: {},
  },
};

export const SaveTtsSettingsRequest = TtsSettings;
export type SaveTtsSettingsRequest = typeof SaveTtsSettingsRequest.Type;

export const SaveAlertSettingsRequest = Schema.Struct({
  alertLanguage: AlertLanguage,
  ttsOnlySpanish: Schema.Boolean,
});
export type SaveAlertSettingsRequest = typeof SaveAlertSettingsRequest.Type;

export const SaveUpdateChannelRequest = Schema.Struct({
  channel: UpdateChannel,
});
export type SaveUpdateChannelRequest = typeof SaveUpdateChannelRequest.Type;

export const SaveTwitchSettingsRequest = Schema.Struct({
  clientId: Schema.String.check(Schema.isMaxLength(64)),
  channel: Schema.String.check(Schema.isMaxLength(64)),
  autoConnect: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type SaveTwitchSettingsRequest = typeof SaveTwitchSettingsRequest.Type;

export const SaveKickSettingsRequest = Schema.Struct({
  channel: Schema.String.check(Schema.isMaxLength(100)),
  autoConnect: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type SaveKickSettingsRequest = typeof SaveKickSettingsRequest.Type;

export const SaveYouTubeSettingsRequest = Schema.Struct({
  source: Schema.String.check(Schema.isMaxLength(300)),
  autoConnect: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type SaveYouTubeSettingsRequest = typeof SaveYouTubeSettingsRequest.Type;

export const SaveObsSettingsRequest = Schema.Struct({
  enabled: Schema.Boolean,
  url: Schema.String.check(
    Schema.isMaxLength(512),
    Schema.isPattern(/^wss?:\/\/[^\s]+$/i, { expected: "a ws:// or wss:// URL" }),
  ),
  /** New password. Omit to keep the saved one. */
  password: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  clearPassword: Schema.optionalKey(Schema.Boolean),
  autoConnect: Schema.Boolean,
});
export type SaveObsSettingsRequest = typeof SaveObsSettingsRequest.Type;

export const ConnectTikTokRequest = Schema.Struct({
  username: Schema.String.check(
    Schema.isMaxLength(200),
    Schema.isPattern(/^[A-Za-z0-9._@:/-]+$/, { expected: "a TikTok username or URL" }),
  ),
});
export type ConnectTikTokRequest = typeof ConnectTikTokRequest.Type;

export const SaveChatSettingsRequest = ChatSettings;
export type SaveChatSettingsRequest = typeof SaveChatSettingsRequest.Type;

export const SendTwitchMessageRequest = Schema.Struct({
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
export type SendTwitchMessageRequest = typeof SendTwitchMessageRequest.Type;

export const SendTwitchMessageResult = Schema.Struct({
  ok: Schema.Boolean,
  messageId: Schema.optionalKey(Schema.String),
  /** Twitch accepted the request but dropped the message (e.g. banned words). */
  dropped: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
export type SendTwitchMessageResult = typeof SendTwitchMessageResult.Type;

export const DeviceAuthStart = Schema.Struct({
  userCode: Schema.String,
  verificationUri: Schema.String,
  expiresIn: Count,
  interval: Count,
});
export type DeviceAuthStart = typeof DeviceAuthStart.Type;

export const TwitchAuthState = Schema.Struct({
  status: Schema.Literals(["disconnected", "pending", "connected", "error"]),
  account: Schema.optionalKey(PlatformAccount),
  scopes: Schema.Array(Schema.String),
  /** Pending device-flow details. The UI opens `verificationUri`. */
  userCode: Schema.optionalKey(Schema.String),
  verificationUri: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Count),
  error: Schema.optionalKey(Schema.String),
});
export type TwitchAuthState = typeof TwitchAuthState.Type;

// ---- soundboard ----

const PadId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));
/** F1-F12, or one/two modifiers (Ctrl/Alt/Shift) plus a single key or digit. */
const PadShortcut = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^(?:F(?:[1-9]|1[0-2])|(?:(?:Ctrl|Alt|Shift)\+){1,2}(?:F(?:[1-9]|1[0-2])|[0-9A-Za-z]))$/, {
    expected: "F1-F12 or Ctrl/Alt/Shift combos like Ctrl+1, Alt+Shift+K",
  }),
);

const SoundboardPadFields = Schema.Struct({
  id: PadId,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
  /** MediaStore id. It takes priority over `url` when both are present. */
  mediaId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /** Absolute URL or `/media/...` path, for sounds that don't live in MediaStore. */
  url: Schema.optionalKey(MediaUrl),
  /** Playback volume 0-100. */
  volume: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  /** Tile color as `#rrggbb`. */
  color: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/))),
  category: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  /** Keyboard shortcut the overlay and the desktop app react to. */
  shortcut: Schema.optionalKey(PadShortcut),
});
type SoundboardPadFieldsType = typeof SoundboardPadFields.Type;

/** A soundboard pad persisted in `<dataDir>/multichat/soundboard.json`. */
export const SoundboardPad = SoundboardPadFields.check(
  Schema.makeFilter((pad: SoundboardPadFieldsType) => pad.mediaId !== undefined || pad.url !== undefined, {
    expected: "a soundboard pad needs mediaId or url",
  }),
);
export type SoundboardPad = typeof SoundboardPad.Type;

/** Body of `POST /api/soundboard`. Without `id` the server assigns one. */
const SavePadFields = Schema.Struct({
  ...SoundboardPadFields.fields,
  id: Schema.optionalKey(PadId),
});
type SavePadFieldsType = typeof SavePadFields.Type;

export const SaveSoundboardPadRequest = SavePadFields.check(
  Schema.makeFilter((pad: SavePadFieldsType) => pad.mediaId !== undefined || pad.url !== undefined, {
    expected: "a soundboard pad needs mediaId or url",
  }),
);
export type SaveSoundboardPadRequest = typeof SaveSoundboardPadRequest.Type;

export const SoundboardState = Schema.Struct({ pads: Schema.Array(SoundboardPad) });
export type SoundboardState = typeof SoundboardState.Type;

// ---- live interactivity: HTTP request/response schemas ----

/** Vote keyword: short, no spaces (letters/digits/underscore/dash). */
const PollVoteKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,16}$/, { expected: "a short vote key without spaces" }),
);

/** Body of `POST /api/poll`. Vote keys may be omitted; the server assigns "1".."n". */
export const CreatePollRequest = Schema.Struct({
  question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  options: Schema.Array(
    Schema.Struct({
      key: Schema.optionalKey(PollVoteKey),
      label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    }),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
  /** Auto-close after this many seconds; 0 or omitted keeps the poll open. */
  durationSec: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3600 }))),
});
export type CreatePollRequest = typeof CreatePollRequest.Type;

/** Body of `PUT /api/wheel`. The whole segment list is replaced; 0-24 slices. */
export const SaveWheelRequest = Schema.Struct({
  segments: Schema.Array(
    Schema.Struct({
      ...WheelSegment.fields,
      id: Schema.optionalKey(WheelSegment.fields.id),
    }),
  ).check(Schema.isMaxLength(24)),
});
export type SaveWheelRequest = typeof SaveWheelRequest.Type;

/** A points-shop item, persisted in `<dataDir>/multichat/rewards.json`. */
export const ChannelReward = Schema.Struct({
  id: PadId,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
  /** Points cost, debited atomically from the viewer's balance. */
  cost: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000000 })),
  /** Exact chat command (without `!`) that redeems this reward. */
  command: Schema.optionalKey(PollVoteKey),
  /** Alternative keyword matched after `!canjear` / `!redeem`. */
  keyword: Schema.optionalKey(PollVoteKey),
  /** Per-viewer cooldown in seconds between redemptions. */
  cooldownSec: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86400 })),
  enabled: Schema.Boolean,
  /** Soundboard pad played on redemption. */
  soundboardId: Schema.optionalKey(PadId),
  /** TTS sentence; `{nickname}`, `{title}` and `{cost}` are substituted. */
  ttsTemplate: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  /** Spin the prize wheel when redeemed. */
  spinWheel: Schema.optionalKey(Schema.Boolean),
});
export type ChannelReward = typeof ChannelReward.Type;

/** Body of `POST /api/rewards`. Without `id` the server assigns one. */
export const SaveRewardRequest = Schema.Struct({
  ...ChannelReward.fields,
  id: Schema.optionalKey(PadId),
});
export type SaveRewardRequest = typeof SaveRewardRequest.Type;

/** One redemption, kept in the persisted history (bounded). */
export const RewardRedemption = Schema.Struct({
  id: Schema.String,
  rewardId: PadId,
  rewardTitle: Schema.String,
  userId: Schema.String,
  nickname: Schema.String,
  cost: Count,
  at: Schema.Number,
  source: Schema.Literals(["chat", "manual"]),
});
export type RewardRedemption = typeof RewardRedemption.Type;

/** Body of `POST /api/rewards/:id/redeem` (manual test redemption). */
export const RedeemRewardRequest = Schema.Struct({
  userId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  nickname: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type RedeemRewardRequest = typeof RedeemRewardRequest.Type;

/** Response of `GET /api/rewards`. */
export const RewardShopState = Schema.Struct({
  rewards: Schema.Array(ChannelReward),
  history: Schema.Array(RewardRedemption),
});
export type RewardShopState = typeof RewardShopState.Type;

// ---- unified rules (TikTok + Twitch, server-side OBS actions) ----

const TriggerText = Schema.String.check(Schema.isMaxLength(100));

export const UnifiedRuleTrigger = Schema.Struct({
  /** Empty means every normalized event type below. */
  types: Schema.Array(UnifiedEventType),
  /** Keyword filter for chat/bits messages. Case-insensitive. */
  keyword: Schema.optionalKey(TriggerText),
  /**
   * Command filter: the message's first word must equal this (ignoring case and a leading `!`),
   * so `dance` matches `!dance 3 roses`. Combine with `keyword` only if both must pass.
   * Fill texts with `{args}`, `{arg1}` and `{arg2}` for what follows the command word.
   */
  command: Schema.optionalKey(TriggerText),
  /** Minimum message length in characters, for text events. */
  minLength: Schema.optionalKey(Count),
  /** Maximum message length in characters, for text events. */
  maxLength: Schema.optionalKey(Count),
  /** Minimum word count, for text events. */
  minWords: Schema.optionalKey(Count),
  /** Maximum word count, for text events. */
  maxWords: Schema.optionalKey(Count),
  /** Minimum normalized amount: gift value, bits, raid viewers or months. */
  minAmount: Schema.optionalKey(Count),
  /** Maximum normalized amount, for the same units as minAmount. */
  maxAmount: Schema.optionalKey(Count),
  /** Minimum gift quantity, for gift events. */
  minCount: Schema.optionalKey(Count),
  /** Maximum gift quantity, for gift events. */
  maxCount: Schema.optionalKey(Count),
  /** Only this gift/sub tier, when relevant. */
  tier: Schema.optionalKey(Schema.String),
  /** Only this gift name, case-insensitive, when the platform provides one. */
  giftName: Schema.optionalKey(TriggerText),
  /** Only events from this platform username, case-insensitive. */
  username: Schema.optionalKey(TriggerText),
  /** Only actions by moderators. */
  moderatorsOnly: Schema.optionalKey(Schema.Boolean),
});
export type UnifiedRuleTrigger = typeof UnifiedRuleTrigger.Type;

/**
 * Who may trigger a unified rule. `everyone` always passes; the rest are checked against the
 * viewer's flags. An empty or absent list means everyone. A viewer passes when any listed
 * role matches. `follower` only counts when the platform reports it (Twitch anonymous chat
 * doesn't, so those viewers never pass a follower-only rule).
 */
export const UnifiedRuleRole = Schema.Literals([
  "everyone",
  "follower",
  "subscriber",
  "moderator",
  "broadcaster",
]);
export type UnifiedRuleRole = typeof UnifiedRuleRole.Type;

export const UnifiedRule = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
  name: Text(100),
  enabled: Schema.Boolean,
  /** Empty means both platforms. */
  platforms: Schema.Array(Platform),
  /** When set, only viewers with one of these roles trigger the rule. Absent or empty means everyone. */
  allowedRoles: Schema.optionalKey(Schema.Array(UnifiedRuleRole)),
  trigger: UnifiedRuleTrigger,
  steps: Schema.Array(RuleStep).check(Schema.isMaxLength(10)),
  /** Optional sound played completely before the rule's steps. */
  introSound: Schema.optionalKey(SoundStep),
  cooldown: Schema.optionalKey(Count),
  userCooldown: Schema.optionalKey(Count),
});
export type UnifiedRule = typeof UnifiedRule.Type;

export const UnifiedRuleSet = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rules: Schema.Array(UnifiedRule).check(Schema.isMaxLength(200)),
});
export type UnifiedRuleSet = typeof UnifiedRuleSet.Type;

export const SaveUnifiedRulesRequest = UnifiedRuleSet;
export type SaveUnifiedRulesRequest = typeof SaveUnifiedRulesRequest.Type;

export const DEFAULT_UNIFIED_RULES: UnifiedRuleSet = { revision: 0, rules: [] };

// ---- local event simulator ----
// Test events bypass the live history and never touch points or real statistics.
// The UI shows them with a "MODO DE PRUEBA" marker so they cannot be confused
// with a live platform event.

const SimulationInt = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));

export const SimulateEventRequest = Schema.Struct({
  platform: Platform,
  type: UnifiedEventType,
  username: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  displayName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
  message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  giftName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
  giftCount: Schema.optionalKey(SimulationInt(10_000)),
  giftCoins: Schema.optionalKey(SimulationInt(1_000_000_000)),
  bits: Schema.optionalKey(SimulationInt(1_000_000)),
  count: Schema.optionalKey(SimulationInt(1_000_000)),
  total: Schema.optionalKey(SimulationInt(1_000_000_000)),
  months: Schema.optionalKey(SimulationInt(1_000)),
  viewers: Schema.optionalKey(SimulationInt(1_000_000)),
  tier: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(50))),
  isModerator: Schema.optionalKey(Schema.Boolean),
  isSubscriber: Schema.optionalKey(Schema.Boolean),
  isFollower: Schema.optionalKey(Schema.Boolean),
  isBroadcaster: Schema.optionalKey(Schema.Boolean),
  /** Only evaluate this rule, for the per-rule test button. Implies an isolated preview. */
  ruleId: Schema.optionalKey(Schema.String),
  /**
   * Live simulation mode. Default true: the event goes through the real pipeline
   * (hub history + `/ws/multichat` broadcast, rule side effects like sounds, TTS, OBS and
   * webhooks, poll votes and points). Set false for an isolated preview that only returns
   * the rendered actions. Always isolated when `ruleId` is present.
   */
  live: Schema.optionalKey(Schema.Boolean),
});
export type SimulateEventRequest = typeof SimulateEventRequest.Type;

export const SimulatedAction = Schema.Struct({
  source: Platform,
  ruleId: Schema.String,
  ruleName: Schema.String,
  eventId: Schema.String,
  steps: Schema.Array(RuleStep),
  timestamp: Count,
});
export type SimulatedAction = typeof SimulatedAction.Type;

export const SimulateEventResult = Schema.Struct({
  event: UnifiedEvent,
  actions: Schema.Array(SimulatedAction),
  matched: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SimulateEventResult = typeof SimulateEventResult.Type;

// ---- centralized event catalog (single source of truth for the rule builder) ----

export type EventCatalogParameterId =
  | "keyword"
  | "command"
  | "username"
  | "minLength"
  | "maxLength"
  | "minWords"
  | "maxWords"
  | "minAmount"
  | "maxAmount"
  | "minCount"
  | "maxCount"
  | "tier"
  | "giftName"
  | "moderatorsOnly";

export type EventCatalogActionKind = "sound" | "speak" | "media" | "obsScene" | "obs" | "counter" | "webhook";

export interface EventCatalogParameter {
  readonly id: EventCatalogParameterId;
  readonly label: string;
  readonly help: string;
  readonly type: "text" | "number" | "checkbox";
  readonly unit?: string;
  readonly placeholder?: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly maxLength?: number;
}

export interface EventCatalogEvent {
  readonly id: UnifiedEventType;
  readonly label: string;
  readonly description: string;
  readonly supportedPlatforms: ReadonlyArray<Platform>;
  /** `shared` means the same normalized semantics on every supported platform. */
  readonly compatibility: "shared" | "both-specific" | Platform;
  readonly parameters: ReadonlyArray<EventCatalogParameterId>;
  readonly actions: ReadonlyArray<EventCatalogActionKind>;
  readonly examples: ReadonlyArray<Record<string, unknown>>;
  readonly limitations: ReadonlyArray<string>;
}

export interface EventCatalog {
  readonly version: 1;
  readonly events: ReadonlyArray<EventCatalogEvent>;
}

const CHAT_PARAMETERS: ReadonlyArray<EventCatalogParameterId> = [
  "keyword",
  "command",
  "username",
  "minLength",
  "maxLength",
  "minWords",
  "maxWords",
  "moderatorsOnly",
];

const TEXT_ACTIONS: ReadonlyArray<EventCatalogActionKind> = [
  "sound",
  "speak",
  "media",
  "obsScene",
  "obs",
  "counter",
  "webhook",
];
const EVENT_ACTIONS: ReadonlyArray<EventCatalogActionKind> = [
  "sound",
  "media",
  "obsScene",
  "obs",
  "counter",
  "webhook",
];

export const EVENT_CATALOG: EventCatalog = {
  version: 1,
  events: [
    {
      id: "chat",
      label: "Mensaje de chat",
      description: "Un espectador envía un mensaje al chat.",
      supportedPlatforms: ["tiktok", "twitch", "kick", "youtube"],
      compatibility: "shared",
      parameters: CHAT_PARAMETERS,
      actions: TEXT_ACTIONS,
      examples: [{ keyword: "hola" }, { minLength: 10, maxLength: 140 }],
      limitations: ["TikTok es de solo lectura: la regla reacciona, no responde en el chat."],
    },
    {
      id: "chatDelete",
      label: "Mensaje eliminado",
      description: "La plataforma elimina un mensaje o limpia el chat.",
      supportedPlatforms: ["tiktok", "twitch"],
      compatibility: "shared",
      parameters: [],
      actions: EVENT_ACTIONS,
      examples: [{}],
      limitations: ["El evento no identifica de forma fiable el texto original en todas las plataformas."],
    },
    {
      id: "follow",
      label: "Nuevo seguidor",
      description: "Un espectador empieza a seguir el canal.",
      supportedPlatforms: ["tiktok", "twitch"],
      compatibility: "shared",
      parameters: ["username"],
      actions: TEXT_ACTIONS,
      examples: [{ username: "espectador" }],
      limitations: [],
    },
    {
      id: "gift",
      label: "Regalo",
      description: "Un espectador envía un regalo o una donación en la transmisión.",
      supportedPlatforms: ["tiktok", "kick", "youtube"],
      compatibility: "shared",
      parameters: ["giftName", "minCount", "maxCount", "minAmount", "maxAmount", "username"],
      actions: TEXT_ACTIONS,
      examples: [{ giftName: "Rosa", minCount: 5 }, { minAmount: 100 }],
      limitations: [
        "El valor usa la unidad que informa cada plataforma (diamantes en TikTok, puntos en Kick, importe en YouTube). No se convierte entre plataformas.",
        "Twitch no tiene un evento de regalo equivalente.",
      ],
    },
    {
      id: "like",
      label: "Likes de TikTok",
      description: "Un espectador envía likes o se acumulan likes en la transmisión.",
      supportedPlatforms: ["tiktok"],
      compatibility: "tiktok",
      parameters: ["minAmount", "maxAmount", "username"],
      actions: TEXT_ACTIONS,
      examples: [{ minAmount: 50 }],
      limitations: ["Twitch, Kick y YouTube no exponen un evento de likes equivalente."],
    },
    {
      id: "share",
      label: "Compartido de TikTok",
      description: "Un espectador comparte la transmisión.",
      supportedPlatforms: ["tiktok"],
      compatibility: "tiktok",
      parameters: ["username"],
      actions: TEXT_ACTIONS,
      examples: [{}],
      limitations: ["Twitch, Kick y YouTube no exponen un evento de compartido equivalente."],
    },
    {
      id: "join",
      label: "Entrada a TikTok LIVE",
      description: "Un espectador entra a la transmisión.",
      supportedPlatforms: ["tiktok"],
      compatibility: "tiktok",
      parameters: ["username"],
      actions: TEXT_ACTIONS,
      examples: [{}],
      limitations: ["Twitch, Kick y YouTube no exponen un evento de entrada equivalente."],
    },
    {
      id: "subscribe",
      label: "Suscripción",
      description: "Un espectador se suscribe o se hace miembro del canal.",
      supportedPlatforms: ["tiktok", "twitch", "kick", "youtube"],
      compatibility: "both-specific",
      parameters: ["tier", "minAmount", "maxAmount", "username"],
      actions: TEXT_ACTIONS,
      examples: [{ tier: "1000", minAmount: 1 }],
      limitations: [
        "Las suscripciones no son equivalentes entre plataformas: TikTok informa meses, Twitch informa tier y meses, Kick informa meses y YouTube informa niveles de membresía.",
        "Por seguridad semántica esta regla nunca se comparte entre plataformas: debes elegir una plataforma concreta.",
      ],
    },
    {
      id: "resubscribe",
      label: "Resuscripción de Twitch",
      description: "Un suscriptor renueva su suscripción y puede dejar un mensaje.",
      supportedPlatforms: ["twitch"],
      compatibility: "twitch",
      parameters: [
        "tier",
        "minAmount",
        "maxAmount",
        "keyword",
        "command",
        "minLength",
        "maxLength",
        "minWords",
        "maxWords",
        "username",
      ],
      actions: TEXT_ACTIONS,
      examples: [{ tier: "2000", minAmount: 3 }],
      limitations: ["TikTok no emite un evento de resuscripción equivalente; Kick y YouTube tampoco."],
    },
    {
      id: "giftSubscribe",
      label: "Suscripciones regaladas",
      description: "Un espectador regala una o varias suscripciones al canal.",
      supportedPlatforms: ["twitch"],
      compatibility: "twitch",
      parameters: ["tier", "minCount", "maxCount", "username"],
      actions: TEXT_ACTIONS,
      examples: [{ tier: "1000", minCount: 5 }],
      limitations: [
        "TikTok no emite un evento de suscripciones regaladas equivalente; Kick y YouTube tampoco.",
      ],
    },
    {
      id: "bits",
      label: "Bits de Twitch",
      description: "Un espectador envía bits en el chat.",
      supportedPlatforms: ["twitch"],
      compatibility: "twitch",
      parameters: ["minAmount", "maxAmount", "username"],
      actions: TEXT_ACTIONS,
      examples: [{ minAmount: 100 }],
      limitations: [
        "TikTok no tiene bits; sus regalos usan otra unidad y no se convierten. Kick y YouTube tampoco usan bits.",
      ],
    },
    {
      id: "raid",
      label: "Raid de Twitch",
      description: "Otro canal trae espectadores con un raid.",
      supportedPlatforms: ["twitch"],
      compatibility: "twitch",
      parameters: ["minAmount", "maxAmount", "username"],
      actions: TEXT_ACTIONS,
      examples: [{ minAmount: 10 }],
      limitations: [
        "TikTok no emite un evento de raid equivalente; Kick y YouTube tampoco en los conectores actuales.",
      ],
    },
    {
      id: "moderation",
      label: "Moderación",
      description: "Se elimina un mensaje, se expulsa o se sanciona a un usuario.",
      supportedPlatforms: ["twitch"],
      compatibility: "twitch",
      parameters: [],
      actions: EVENT_ACTIONS,
      examples: [{}],
      limitations: [
        "El conector actual normaliza moderación, pero no está suscrito a channel.moderate de EventSub.",
      ],
    },
    {
      id: "viewers",
      label: "Espectadores",
      description: "La plataforma informa una actualización del número de espectadores.",
      supportedPlatforms: ["tiktok"],
      compatibility: "tiktok",
      parameters: ["minAmount", "maxAmount"],
      actions: EVENT_ACTIONS,
      examples: [{ minAmount: 100 }],
      limitations: ["Twitch EventSub no emite un evento de contador de espectadores en esta integración."],
    },
    {
      id: "streamEnd",
      label: "Fin de transmisión",
      description: "La plataforma informa el final de la transmisión.",
      supportedPlatforms: ["tiktok"],
      compatibility: "tiktok",
      parameters: [],
      actions: EVENT_ACTIONS,
      examples: [{}],
      limitations: ["La integración de Twitch no está suscrita a stream.offline."],
    },
    {
      id: "question",
      label: "Pregunta de TikTok",
      description: "Un espectador envía una pregunta en TikTok LIVE.",
      supportedPlatforms: ["tiktok"],
      compatibility: "tiktok",
      parameters: CHAT_PARAMETERS,
      actions: TEXT_ACTIONS,
      examples: [{ keyword: "?" }],
      limitations: ["Twitch no emite un evento de pregunta equivalente."],
    },
  ],
};

export const EVENT_CATALOG_PARAMETERS: Readonly<Record<EventCatalogParameterId, EventCatalogParameter>> = {
  keyword: {
    id: "keyword",
    label: "Palabra o frase clave",
    help: "La regla solo se ejecuta si el texto del mensaje contiene esta palabra o frase, sin distinguir mayúsculas.",
    type: "text",
    placeholder: "por ejemplo: hola",
    maxLength: 100,
  },
  command: {
    id: "command",
    label: "Comando (¡exclamación opcional!)",
    help: "La primera palabra del mensaje debe coincidir, sin distinguir mayúsculas y con o sin `!` inicial: `dance` acepta `!dance 3 rosas`. En el texto usa {args} (todo lo que sigue al comando), {arg1} y {arg2} (los dos primeros argumentos).",
    type: "text",
    placeholder: "por ejemplo: !sorteo",
    maxLength: 100,
  },
  username: {
    id: "username",
    label: "Usuario específico",
    help: "Limita la regla a un nombre de usuario. Se compara sin distinguir mayúsculas ni la @ inicial.",
    type: "text",
    placeholder: "opcional",
    maxLength: 100,
  },
  minLength: {
    id: "minLength",
    label: "Longitud mínima del mensaje",
    help: "Cantidad mínima de caracteres del texto. No es cantidad de palabras.",
    type: "number",
    unit: "caracteres",
    min: 0,
    max: 500,
    step: 1,
    placeholder: "Sin mínimo",
  },
  maxLength: {
    id: "maxLength",
    label: "Longitud máxima del mensaje",
    help: "Cantidad máxima de caracteres del texto. No es cantidad de palabras.",
    type: "number",
    unit: "caracteres",
    min: 0,
    max: 500,
    step: 1,
    placeholder: "Sin máximo",
  },
  minWords: {
    id: "minWords",
    label: "Cantidad mínima de palabras",
    help: "Número mínimo de palabras separadas por espacios. Es independiente de la longitud en caracteres.",
    type: "number",
    unit: "palabras",
    min: 0,
    max: 100,
    step: 1,
    placeholder: "Sin mínimo",
  },
  maxWords: {
    id: "maxWords",
    label: "Cantidad máxima de palabras",
    help: "Número máximo de palabras separadas por espacios. Es independiente de la longitud en caracteres.",
    type: "number",
    unit: "palabras",
    min: 0,
    max: 100,
    step: 1,
    placeholder: "Sin máximo",
  },
  minAmount: {
    id: "minAmount",
    label: "Cantidad mínima",
    help: "Umbral mínimo en la unidad real del evento.",
    type: "number",
    min: 0,
    step: 1,
    placeholder: "Sin mínimo",
  },
  maxAmount: {
    id: "maxAmount",
    label: "Cantidad máxima",
    help: "Umbral máximo en la unidad real del evento.",
    type: "number",
    min: 0,
    step: 1,
    placeholder: "Sin máximo",
  },
  minCount: {
    id: "minCount",
    label: "Cantidad mínima de regalos",
    help: "Número mínimo de unidades del regalo o de suscripciones regaladas.",
    type: "number",
    unit: "unidades",
    min: 0,
    step: 1,
    placeholder: "Sin mínimo",
  },
  maxCount: {
    id: "maxCount",
    label: "Cantidad máxima de regalos",
    help: "Número máximo de unidades del regalo o de suscripciones regaladas.",
    type: "number",
    unit: "unidades",
    min: 0,
    step: 1,
    placeholder: "Sin máximo",
  },
  tier: {
    id: "tier",
    label: "Nivel de suscripción de Twitch",
    help: "Tier que informa Twitch, por ejemplo 1000, 2000 o 3000. Déjalo vacío para cualquier nivel.",
    type: "text",
    placeholder: "1000",
    maxLength: 50,
  },
  giftName: {
    id: "giftName",
    label: "Nombre del regalo",
    help: "Nombre exacto o parcial del regalo de TikTok. Se compara sin distinguir mayúsculas.",
    type: "text",
    placeholder: "por ejemplo: Rosa",
    maxLength: 100,
  },
  moderatorsOnly: {
    id: "moderatorsOnly",
    label: "Solo moderadores",
    help: "La regla solo se ejecuta cuando el autor del evento es moderador.",
    type: "checkbox",
  },
};

export const EVENT_CATALOG_AMOUNT_LABELS: Readonly<
  Partial<
    Record<
      UnifiedEventType,
      {
        min: string;
        max: string;
        unit: string;
        help: string;
        countMin?: string;
        countMax?: string;
        countUnit?: string;
        countHelp?: string;
      }
    >
  >
> = {
  gift: {
    min: "Valor acumulado mínimo del regalo",
    max: "Valor acumulado máximo del regalo",
    unit: "diamantes de TikTok",
    help: "TikTok informa el valor en diamantes. No se convierte a moneda ni se compara con bits.",
    countMin: "Cantidad mínima de regalos",
    countMax: "Cantidad máxima de regalos",
    countUnit: "unidades",
    countHelp: "Número de unidades del mismo regalo. No es el valor en diamantes.",
  },
  like: {
    min: "Cantidad mínima de likes",
    max: "Cantidad máxima de likes",
    unit: "likes",
    help: "Cantidad de likes incluida en el evento de TikTok.",
  },
  subscribe: {
    min: "Meses mínimos de suscripción",
    max: "Meses máximos de suscripción",
    unit: "meses",
    help: "Meses que informa la plataforma para la suscripción.",
  },
  resubscribe: {
    min: "Meses mínimos en la racha",
    max: "Meses máximos en la racha",
    unit: "meses",
    help: "Meses de la racha actual que informa Twitch.",
  },
  giftSubscribe: {
    min: "Cantidad mínima de suscripciones regaladas",
    max: "Cantidad máxima de suscripciones regaladas",
    unit: "suscripciones",
    help: "Número de suscripciones regaladas en el evento de Twitch.",
    countMin: "Cantidad mínima de suscripciones regaladas",
    countMax: "Cantidad máxima de suscripciones regaladas",
    countUnit: "suscripciones",
    countHelp: "Número de suscripciones regaladas en el evento de Twitch.",
  },
  bits: {
    min: "Cantidad mínima de bits",
    max: "Cantidad máxima de bits",
    unit: "bits",
    help: "Bits reales enviados en el evento de Twitch.",
  },
  raid: {
    min: "Espectadores mínimos del raid",
    max: "Espectadores máximos del raid",
    unit: "espectadores",
    help: "Número de espectadores que informa Twitch para el raid.",
  },
  viewers: {
    min: "Espectadores mínimos",
    max: "Espectadores máximos",
    unit: "espectadores",
    help: "Contador de espectadores que informa TikTok.",
  },
};
