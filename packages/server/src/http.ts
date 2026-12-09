/**
 * HTTP + WebSocket surface of the tiklive server: the overlay WebSocket
 * (`/ws`), the REST API (`/api/*`), the client bundle (`/tiklive.js`) and
 * optional static files. See docs/PROTOCOL.md.
 */
import pkg from "../package.json" with { type: "json" };
import { TikTokWeb } from "@tiklive/core";
import {
  ClientMessage,
  ConnectTikTokRequest,
  CreatePollRequest,
  EVENT_CATALOG,
  EVENT_CATALOG_AMOUNT_LABELS,
  EVENT_CATALOG_PARAMETERS,
  ImportMediaRequest,
  MULTICHAT_PROTOCOL_VERSION,
  MultichatClientMessage,
  MultichatServerMessage,
  RenameMediaRequest,
  LIVE_EVENT_TYPES,
  LiveEvent,
  LiveEventType,
  MAX_MEDIA_BYTES,
  normalizeUsername,
  PointsAdjustRequest,
  PointsSettings,
  PROTOCOL_VERSION,
  RedeemRewardRequest,
  SaveAlertSettingsRequest,
  SaveChatSettingsRequest,
  SaveKickSettingsRequest,
  SaveObsSettingsRequest,
  SaveRewardRequest,
  SaveRulesRequest,
  SaveSoundboardPadRequest,
  SaveTtsSettingsRequest,
  SaveTwitchSettingsRequest,
  SaveUnifiedRulesRequest,
  SaveUpdateChannelRequest,
  SaveWheelRequest,
  SaveYouTubeSettingsRequest,
  sanitizeTtsMessage,
  SendTwitchMessageRequest,
  SimulateEventRequest,
  TtsControlRequest,
  type UpdateChannel,
  Username,
  type ErrorCode,
  type LiveEventType as LiveEventTypeT,
  type ServerMessage,
} from "@tiklive/contracts";
import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { MultichatService } from "./multichat/MultichatService.ts";
import { createUpdateService } from "./multichat/updates.ts";
import { createBackupZip, importBackupZip } from "./multichat/backup.ts";
import {
  assembleSource,
  clearOverride,
  isOverlayName,
  overlayNameForPath,
  parseSource,
  readFactorySource,
  readOverride,
  writeOverride,
  type OverlayName,
} from "./multichat/overlayOverrides.ts";
import { PointsStore } from "./points/PointsStore.ts";
import { MediaStore } from "./rules/MediaStore.ts";
import { RuleEngine } from "./rules/RuleEngine.ts";
import { RulesStore } from "./rules/RulesStore.ts";
import { cleanQuery, isAllowedSoundUrl, SoundSearch } from "./rules/SoundSearch.ts";
import { SessionManager } from "./SessionManager.ts";
import { makePublicationEncoder } from "./encodePublication.ts";
import { MAX_TTS_TEXT, PiperTts } from "./tts/PiperTts.ts";

export interface HttpOptions {
  /** Require this token as `Authorization: Bearer` or `?token=` for the API and WebSocket. */
  readonly token?: string;
  /**
   * Custom authorization; overrides `token`. Return true to allow the request.
   * Runs for `/api/*` (except health) and `/ws`.
   */
  readonly authorize?: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<boolean>;
  /**
   * Hostnames the server accepts in the `Host` header, which blocks DNS-rebinding
   * attacks against a server on localhost. Default: localhost, 127.0.0.1, [::1].
   * `"any"` disables the check (use with a token when exposing the server).
   */
  readonly allowedHosts?: ReadonlyArray<string> | "any";
  /**
   * Extra origins allowed to call the API and WebSocket from a browser, e.g.
   * `https://my-overlay-app.example`. Same-origin pages and non-browser clients
   * (OBS, curl, Node) are always allowed.
   */
  readonly allowedOrigins?: ReadonlyArray<string>;
  /** Serve this directory (dashboard, overlays). */
  readonly staticDir?: string;
  /**
   * Directory for persistent user data. When set, customized overlays are read from and
   * written to `<dataDir>/custom-overlays/`, and PUT/DELETE on `/api/overlays/:name/source`
   * are available. Without it the source endpoints are read-only.
   */
  readonly dataDir?: string;
  /** Path to the built browser client, served at `/tiklive.js`. */
  readonly clientBundle?: string;
  /**
   * Files held in memory, keyed by URL path (e.g. "/index.html", "/overlays/chat.html", "/tiklive.js").
   * Used when `staticDir` is not set; `/tiklive.js` falls back to it when `clientBundle` is missing.
   * Directory URLs map to their `index.html`. The filesystem is never read for these.
   */
  readonly assets?: ReadonlyMap<string, Uint8Array>;
  /** Max streamers one WebSocket may follow. Default 20. */
  readonly maxSubscriptionsPerSocket?: number;
  /** Sent in `hello`. Defaults to this package's version. */
  readonly serverVersion?: string;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const STATIC_HEADERS = {
  ...SECURITY_HEADERS,
  "cache-control": "no-cache",
  // Overlays are plain HTML with inline scripts/styles; remote images (avatars, gifts) are allowed.
  // The dashboard's video preview fetches the HLS playlist and segments from TikTok's video CDNs.
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src * data: blob:; media-src * data: blob:; connect-src 'self' ws: wss: https://*.tiktokcdn.com https://*.tiktokcdn-us.com https://*.tiktokcdn-eu.com; frame-ancestors 'self'",
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff2": "font/woff2",
};

/** Uploaded media is immutable (names are random ids), so browsers and OBS may cache it for a year. */
const MEDIA_HEADERS = {
  ...SECURITY_HEADERS,
  "cache-control": "public, max-age=31536000, immutable",
};

/** Largest JSON body accepted by `PUT /api/rules`. */
const MAX_RULES_BODY = 1024 * 1024;
/** Largest JSON body accepted by `POST /api/rules/:id/test`. */
const MAX_TEST_BODY = 16 * 1024;
/** Largest JSON body accepted by `POST /api/media/import`. */
const MAX_IMPORT_BODY = 16 * 1024;
const MAX_RENAME_BODY = 4 * 1024;
/** Largest JSON body accepted by `PUT /api/overlays/:name/source`. */
const MAX_OVERLAY_SOURCE_BODY = 1024 * 1024;
/** Largest `html`/`js` part of an overlay source (css is smaller). */
const MAX_OVERLAY_PART = 768 * 1024;
const MAX_OVERLAY_CSS = 384 * 1024;

const OverlaySourceSave = Schema.Struct({
  html: Schema.String,
  css: Schema.String,
  js: Schema.String,
});
/** Largest JSON body accepted by the points settings and adjust endpoints. */
const MAX_POINTS_BODY = 4 * 1024;
/** Largest `.zip` accepted by `POST /api/backup/import`. */
const MAX_BACKUP_BODY = 64 * 1024 * 1024;

const MEDIA_STATUS = { unsupported: 415, tooLarge: 413, disabled: 503, io: 500 } as const;
const TTS_STATUS = {
  disabled: 503,
  unknownVoice: 404,
  textTooLong: 413,
  emptyText: 400,
  timeout: 504,
  failed: 500,
} as const;

/** Makes simulated msgIds unique even when two arrive in the same millisecond (clients dedupe replays by msgId). */
let simulateSeq = 0;

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: SECURITY_HEADERS });
const jsonError = (status: number, message: string) => json({ error: message }, status);

/**
 * Reads the whole request body, or gives up once it passes `max` bytes, so an oversized upload is
 * never buffered. Node and Bun have different body limits, so this doesn't rely on either.
 */
const readBytes = (
  request: HttpServerRequest.HttpServerRequest,
  max: number,
): Effect.Effect<Uint8Array | "tooLarge" | "unreadable"> =>
  Effect.gen(function* () {
    const declared = request.headers["content-length"];
    if (declared !== undefined && Number(declared) > max) return "tooLarge" as const;
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    let tooLarge = false;
    // Past `max` the rest is read and discarded, up to twice `max`. Stopping at once would destroy the
    // socket before the 413 can be written. Past twice `max` the connection is dropped.
    const stopAt = max * 2;
    const read = yield* Effect.result(
      Stream.runForEachWhile(request.stream, (chunk) =>
        Effect.sync(() => {
          total += chunk.length;
          if (total > max) tooLarge = true;
          else chunks.push(chunk);
          return total <= stopAt;
        }),
      ),
    );
    if (tooLarge) return "tooLarge" as const;
    if (read._tag === "Failure") return "unreadable" as const;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  });

const isJsonRequest = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers["content-type"]?.toLowerCase().startsWith("application/json") === true;

type JsonBody =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly response: HttpServerResponse.HttpServerResponse };

/** The request's JSON body, or the error response to send: 415, 413, 400. */
const readJson = (request: HttpServerRequest.HttpServerRequest, max: number): Effect.Effect<JsonBody> =>
  Effect.gen(function* () {
    const fail = (status: number, message: string): JsonBody => ({
      ok: false,
      response: jsonError(status, message),
    });
    if (!isJsonRequest(request)) return fail(415, "Content-Type must be application/json");
    const bytes = yield* readBytes(request, max);
    if (bytes === "tooLarge") return fail(413, "Body too large");
    if (bytes === "unreadable") return fail(400, "Could not read the body");
    try {
      return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
    } catch {
      return fail(400, "Body must be JSON");
    }
  });

/** The first problem in a schema error, as one short line. */
const firstProblem = (message: string) => {
  const [first = "", second = ""] = message.split("\n");
  const at = second.trim();
  const line = at.startsWith("at ") ? `${first.trim()} ${at}` : first.trim();
  return line.slice(0, 300) || "Invalid rules";
};

/** Decodes a header value that is percent-encoded. Falls back to `fallback` when it isn't valid. */
const decodeHeader = (raw: string | undefined, fallback: string) => {
  if (raw === undefined) return fallback;
  try {
    return decodeURIComponent(raw) || fallback;
  } catch {
    return fallback;
  }
};

export const routes = (options: HttpOptions = {}) => {
  const encodePublication = makePublicationEncoder();
  const updater = createUpdateService(options.serverVersion ?? pkg.version);
  const maxSubscriptions = options.maxSubscriptionsPerSocket ?? 20;
  const allowedHosts = options.allowedHosts ?? LOOPBACK_HOSTS;
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const staticRoot = options.staticDir ? resolve(options.staticDir) : undefined;
  const dataDir = options.dataDir;
  const assets = options.assets;

  /** Host/Origin checks. Returns an error response, or undefined when the request may proceed. */
  const checkRequest = (request: HttpServerRequest.HttpServerRequest, url: URL) => {
    const host = request.headers.host ?? "";
    if (allowedHosts !== "any") {
      const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
      if (!allowedHosts.includes(hostname.toLowerCase())) return jsonError(403, "Host not allowed");
    }
    const origin = request.headers.origin;
    if (origin && origin !== `${url.protocol}//${host}` && !allowedOrigins.has(origin)) {
      return jsonError(403, "Origin not allowed");
    }
    return undefined;
  };

  const authorized = (request: HttpServerRequest.HttpServerRequest, url: URL): Effect.Effect<boolean> => {
    if (options.authorize) return options.authorize(request);
    const expected = options.token;
    if (!expected) return Effect.succeed(true);
    const header = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const given = Buffer.from(header ?? url.searchParams.get("token") ?? "");
    const wanted = Buffer.from(expected);
    return Effect.succeed(given.length === wanted.length && timingSafeEqual(given, wanted));
  };

  const requestUrl = (request: HttpServerRequest.HttpServerRequest) =>
    Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, "http://localhost"));

  /** Wraps a handler with Host/Origin checks and authorization. */
  const guarded =
    <E, R>(
      handler: (
        request: HttpServerRequest.HttpServerRequest,
        url: URL,
      ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    ) =>
    (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        const url = requestUrl(request);
        const rejected = checkRequest(request, url);
        if (rejected) return rejected;
        if (!(yield* authorized(request, url))) return jsonError(401, "Unauthorized");
        return yield* handler(request, url);
      });

  const parseUsername = (raw: string) => {
    const name = normalizeUsername(decodeURIComponent(raw));
    return Schema.is(Username)(name) ? name : undefined;
  };

  // ---- REST ----

  const health = HttpRouter.add("GET", "/api/health", json({ ok: true, protocolVersion: PROTOCOL_VERSION }));

  const listSessions = HttpRouter.add(
    "GET",
    "/api/sessions",
    guarded(() =>
      Effect.gen(function* () {
        const manager = yield* SessionManager;
        return json({ sessions: yield* manager.list });
      }),
    ),
  );

  const sessionRoute = HttpRouter.add(
    "*",
    "/api/sessions/:username",
    guarded((request) =>
      Effect.gen(function* () {
        const manager = yield* SessionManager;
        const params = yield* HttpRouter.params;
        const username = parseUsername(params.username ?? "");
        if (!username) return jsonError(400, "Invalid username");
        switch (request.method) {
          case "GET": {
            const session = yield* manager.get(username);
            if (Option.isNone(session)) return jsonError(404, `No session for @${username}`);
            return json(yield* session.value.status);
          }
          case "PUT":
          case "POST": {
            const session = yield* manager.watch(username);
            return json({ ...(yield* session.status), watching: true });
          }
          case "DELETE":
            yield* manager.unwatch(username);
            return json({ ok: true });
          default:
            return jsonError(405, "Method not allowed");
        }
      }),
    ),
  );

  const simulateRoute = HttpRouter.add(
    "POST",
    "/api/sessions/:username/simulate",
    guarded((request) =>
      Effect.gen(function* () {
        const manager = yield* SessionManager;
        const params = yield* HttpRouter.params;
        const username = parseUsername(params.username ?? "");
        if (!username) return jsonError(400, "Invalid username");
        if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
          return jsonError(415, "Content-Type must be application/json");
        }
        const session = yield* manager.get(username);
        if (Option.isNone(session)) return jsonError(404, `No session for @${username}`);
        const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
        if (text.length > 64 * 1024) return jsonError(413, "Body too large");
        let body: unknown;
        try {
          body = JSON.parse(text || "{}");
        } catch {
          return jsonError(400, "Body must be JSON");
        }
        const now = Date.now();
        const candidate =
          body && typeof body === "object"
            ? { timestamp: now, msgId: `sim-${now}-${++simulateSeq}`, ...body }
            : body;
        const decoded = Schema.decodeUnknownExit(LiveEvent)(candidate);
        if (decoded._tag === "Failure") {
          return jsonError(
            400,
            `Invalid event. "type" must be one of: ${LIVE_EVENT_TYPES.join(", ")}, with that event's fields`,
          );
        }
        yield* session.value.inject(decoded.value);
        return json({ ok: true, event: decoded.value });
      }),
    ),
  );

  // ---- Actions: rules and media library ----

  const rulesRoute = HttpRouter.add(
    "*",
    "/api/rules",
    guarded((request) =>
      Effect.gen(function* () {
        const store = yield* RulesStore;
        switch (request.method) {
          case "GET":
            return json(yield* store.get);
          case "PUT": {
            const parsed = yield* readJson(request, MAX_RULES_BODY);
            if (!parsed.ok) return parsed.response;
            const decoded = Schema.decodeUnknownExit(SaveRulesRequest)(parsed.value);
            if (decoded._tag === "Failure") {
              const problem = Exit.findErrorOption(decoded);
              return jsonError(
                400,
                Option.isSome(problem) ? firstProblem(problem.value.message) : "Invalid rules",
              );
            }
            const seen = new Set<string>();
            for (const rule of decoded.value.rules) {
              if (seen.has(rule.id)) return jsonError(400, `Duplicate rule id: ${rule.id}`);
              seen.add(rule.id);
            }
            return yield* store.replace(decoded.value.revision, decoded.value.rules).pipe(
              Effect.map((saved) => json(saved)),
              Effect.catchTags({
                RevisionConflict: (error) =>
                  Effect.succeed(json({ error: error.message, revision: error.current }, 409)),
                RulesWriteError: (error) => Effect.succeed(jsonError(500, error.message)),
              }),
            );
          }
          default:
            return jsonError(405, "Method not allowed");
        }
      }),
    ),
  );

  const ruleTestRoute = HttpRouter.add(
    "*",
    "/api/rules/:id/test",
    guarded((request) =>
      Effect.gen(function* () {
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, MAX_TEST_BODY);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(Schema.Struct({ username: Schema.String }))(parsed.value);
        if (body._tag === "Failure") return jsonError(400, 'Body must be {"username": "<streamer>"}');
        const username = normalizeUsername(body.value.username);
        if (!Schema.is(Username)(username)) return jsonError(400, "Invalid username");

        const manager = yield* SessionManager;
        const session = yield* manager.get(username);
        if (Option.isNone(session)) {
          return jsonError(
            404,
            `No session for @${username}. Open the dashboard or the actions player first.`,
          );
        }
        const params = yield* HttpRouter.params;
        const id = params.id ?? "";
        const engine = yield* RuleEngine;
        const action = yield* engine.test(username, id);
        if (Option.isNone(action)) return jsonError(404, `No action with id ${id}`);
        yield* session.value.emitAction(action.value);
        return json({ ok: true, action: action.value });
      }),
    ),
  );

  const mediaRoute = HttpRouter.add(
    "*",
    "/api/media",
    guarded((request) =>
      Effect.gen(function* () {
        const media = yield* MediaStore;
        switch (request.method) {
          case "GET":
            return json({ media: yield* media.list });
          case "POST": {
            const bytes = yield* readBytes(request, MAX_MEDIA_BYTES);
            if (bytes === "tooLarge") return jsonError(413, "File is over 25 MB.");
            if (bytes === "unreadable") return jsonError(400, "Could not read the upload");
            const name = decodeHeader(request.headers["x-file-name"], "file");
            return yield* media.add(name, request.headers["content-type"] ?? "", bytes).pipe(
              Effect.map((item) => json(item, 201)),
              Effect.catchTag("MediaError", (error) =>
                Effect.succeed(jsonError(MEDIA_STATUS[error.reason], error.message)),
              ),
            );
          }
          default:
            return jsonError(405, "Method not allowed");
        }
      }),
    ),
  );

  const mediaItemRoute = HttpRouter.add(
    "*",
    "/api/media/:id",
    guarded((request) =>
      Effect.gen(function* () {
        const media = yield* MediaStore;
        const params = yield* HttpRouter.params;
        const id = params.id ?? "";
        switch (request.method) {
          case "PATCH": {
            const parsed = yield* readJson(request, MAX_RENAME_BODY);
            if (!parsed.ok) return parsed.response;
            const body = Schema.decodeUnknownExit(RenameMediaRequest)(parsed.value);
            if (body._tag === "Failure")
              return jsonError(400, 'Body must be {"name": "<1 to 200 characters>"}');
            return yield* media.rename(id, body.value.name).pipe(
              Effect.map((item) =>
                Option.isSome(item) ? json(item.value) : jsonError(404, `No media with id ${id}`),
              ),
              Effect.catchTag("MediaError", (error) =>
                Effect.succeed(jsonError(MEDIA_STATUS[error.reason], error.message)),
              ),
            );
          }
          case "DELETE":
            if (!(yield* media.remove(id))) return jsonError(404, `No media with id ${id}`);
            return json({ ok: true });
          default:
            return jsonError(405, "Method not allowed");
        }
      }),
    ),
  );

  // Not guarded: OBS and plain <img>/<audio>/<video> tags can't send headers, like the static files.
  const mediaFileRoute = HttpRouter.add("GET", "/media/:file", () =>
    Effect.gen(function* () {
      const media = yield* MediaStore;
      const params = yield* HttpRouter.params;
      const found = yield* media.resolve(params.file ?? "");
      if (Option.isNone(found)) return jsonError(404, "Not found");
      return yield* HttpServerResponse.file(found.value.path, {
        contentType: found.value.contentType,
        headers: MEDIA_HEADERS,
      }).pipe(Effect.orElseSucceed(() => jsonError(404, "Not found")));
    }),
  );

  // ---- Local TTS (Piper) ----
  // The overlay plays `/api/tts/speak` with <audio>, so the token may arrive in the query string.

  const ttsVoicesRoute = HttpRouter.add(
    "GET",
    "/api/tts/voices",
    guarded(() =>
      Effect.gen(function* () {
        const tts = yield* PiperTts;
        return json(yield* tts.status);
      }),
    ),
  );

  const ttsSpeakRoute = HttpRouter.add(
    "GET",
    "/api/tts/speak",
    guarded((_request, url) =>
      Effect.gen(function* () {
        const tts = yield* PiperTts;
        const voice = (url.searchParams.get("voice") ?? "").trim();
        const text = (url.searchParams.get("text") ?? "").trim();
        const rawRate = Number(url.searchParams.get("rate") ?? "1");
        const rate = Number.isFinite(rawRate) ? Math.min(2, Math.max(0.5, rawRate)) : 1;
        if (!voice) return jsonError(400, "Missing voice");
        if (!text) return jsonError(400, "Missing text");
        if ([...text].length > MAX_TTS_TEXT) {
          return jsonError(413, `Text is over ${MAX_TTS_TEXT} characters.`);
        }
        // Last line of defence before Piper: even a direct caller can't make it read emoji,
        // code points or decorative symbols. The queue already sends sanitized text.
        const spoken = sanitizeTtsMessage(text);
        if (!spoken) return jsonError(400, "Missing text");
        return yield* tts.synthesize(voice, spoken, 1 / rate).pipe(
          Effect.map((wav) =>
            HttpServerResponse.uint8Array(wav, {
              contentType: "audio/wav",
              headers: { ...SECURITY_HEADERS, "cache-control": "no-store" },
            }),
          ),
          Effect.catchTag("TtsError", (error) =>
            Effect.succeed(jsonError(TTS_STATUS[error.reason], error.message)),
          ),
        );
      }),
    ),
  );

  // ---- TTS queue real-time control ----

  const ttsControlRoute = HttpRouter.add(
    "POST",
    "/api/tts/control",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        const parsed = yield* readJson(request, 4 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(TtsControlRequest)(parsed.value);
        if (body._tag === "Failure") {
          return jsonError(400, 'Body must be { action: "skip" | "clear" | "mute" | "unmute" }');
        }
        const state = yield* service.ttsControl(body.value.action);
        return json({ ok: true, state });
      }),
    ),
  );

  const alertSettingsRoute = HttpRouter.add(
    "PUT",
    "/api/multichat/settings/alerts",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 4 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveAlertSettingsRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid alert settings");
        const service = yield* MultichatService;
        return yield* serviceResult(service.saveAlertSettings(body.value));
      }),
    ),
  );

  const ttsSettingsRoute = HttpRouter.add(
    "PUT",
    "/api/multichat/settings/tts",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveTtsSettingsRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid TTS settings");
        const service = yield* MultichatService;
        return yield* serviceResult(service.saveTtsSettings(body.value));
      }),
    ),
  );

  // ---- Soundboard ----
  // Pads persist in `<dataDir>/multichat/soundboard.json`; playing one pushes a
  // `soundboard.play` message to every multichat socket so overlays react instantly.

  const soundboardRoute = HttpRouter.add(
    "*",
    "/api/soundboard",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "GET") return json({ pads: yield* service.getSoundboard });
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, 16 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveSoundboardPadRequest)(parsed.value);
        if (body._tag === "Failure") {
          const problem = Exit.findErrorOption(body);
          return jsonError(400, Option.isSome(problem) ? firstProblem(problem.value.message) : "Invalid pad");
        }
        return yield* serviceResult(service.saveSoundboardPad(body.value));
      }),
    ),
  );

  const soundboardItemRoute = HttpRouter.add(
    "*",
    "/api/soundboard/:id",
    guarded((request) =>
      Effect.gen(function* () {
        if (request.method !== "DELETE") return jsonError(405, "Method not allowed");
        const params = yield* HttpRouter.params;
        const id = params.id ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return jsonError(400, "Invalid pad id");
        const service = yield* MultichatService;
        const removed = yield* service.removeSoundboardPad(id);
        return removed ? json({ ok: true }) : jsonError(404, "Pad not found");
      }),
    ),
  );

  const soundboardPlayRoute = HttpRouter.add(
    "POST",
    "/api/soundboard/:id/play",
    guarded(() =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const id = params.id ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return jsonError(400, "Invalid pad id");
        const service = yield* MultichatService;
        const pad = (yield* service.getSoundboard).find((candidate) => candidate.id === id);
        if (pad === undefined) return jsonError(404, "Pad not found");
        let url = pad.url ?? "";
        if (pad.mediaId !== undefined) {
          const media = yield* MediaStore;
          const item = (yield* media.list).find((candidate) => candidate.id === pad.mediaId);
          if (item === undefined) return jsonError(404, "Pad media is no longer available");
          url = item.url;
        }
        if (url === "") return jsonError(400, "Pad has no playable source");
        service.hub.emitSoundboard({
          type: "soundboard.play",
          padId: pad.id,
          label: pad.label,
          url,
          volume: pad.volume,
        });
        return json({ ok: true, url, volume: pad.volume });
      }),
    ),
  );

  // ---- Live interactivity: poll, wheel, rewards shop ----
  // State is owned by MultichatService (poll in memory; wheel/rewards persisted in
  // `<dataDir>/multichat/`); every change is broadcast to `/ws/multichat` clients.

  const pollRoute = HttpRouter.add(
    "*",
    "/api/poll",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "GET") return json({ poll: yield* service.getPoll });
        if (request.method === "DELETE") {
          yield* service.clearPoll;
          return json({ ok: true });
        }
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, 16 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(CreatePollRequest)(parsed.value);
        if (body._tag === "Failure") {
          const problem = Exit.findErrorOption(body);
          return jsonError(
            400,
            Option.isSome(problem) ? firstProblem(problem.value.message) : "Invalid poll",
          );
        }
        return yield* serviceResult(Effect.map(service.createPoll(body.value), (poll) => ({ poll })));
      }),
    ),
  );

  const pollCloseRoute = HttpRouter.add(
    "POST",
    "/api/poll/close",
    guarded(() =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        return json({ poll: yield* service.closePoll });
      }),
    ),
  );

  const wheelRoute = HttpRouter.add(
    "*",
    "/api/wheel",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "GET") return json({ segments: yield* service.getWheel });
        if (request.method !== "PUT" && request.method !== "POST")
          return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, 32 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveWheelRequest)(parsed.value);
        if (body._tag === "Failure") {
          const problem = Exit.findErrorOption(body);
          return jsonError(
            400,
            Option.isSome(problem) ? firstProblem(problem.value.message) : "Invalid wheel",
          );
        }
        return yield* serviceResult(Effect.map(service.saveWheel(body.value), (segments) => ({ segments })));
      }),
    ),
  );

  const wheelSpinRoute = HttpRouter.add(
    "POST",
    "/api/wheel/spin",
    guarded((_request, url) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        const platform = url.searchParams.get("platform");
        const spin = yield* serviceResult(
          Effect.map(service.spinWheel(platform === "twitch" ? "twitch" : undefined), (spin) => ({ spin })),
        );
        return spin;
      }),
    ),
  );

  const rewardsRoute = HttpRouter.add(
    "*",
    "/api/rewards",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "GET") return json(yield* service.getRewardShop);
        if (request.method !== "PUT" && request.method !== "POST")
          return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, 16 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveRewardRequest)(parsed.value);
        if (body._tag === "Failure") {
          const problem = Exit.findErrorOption(body);
          return jsonError(
            400,
            Option.isSome(problem) ? firstProblem(problem.value.message) : "Invalid reward",
          );
        }
        return yield* serviceResult(Effect.map(service.saveReward(body.value), (reward) => ({ reward })));
      }),
    ),
  );

  const rewardItemRoute = HttpRouter.add(
    "*",
    "/api/rewards/:id",
    guarded((request) =>
      Effect.gen(function* () {
        if (request.method !== "DELETE") return jsonError(405, "Method not allowed");
        const params = yield* HttpRouter.params;
        const id = params.id ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return jsonError(400, "Invalid reward id");
        const service = yield* MultichatService;
        const removed = yield* service.deleteReward(id);
        return removed ? json({ ok: true }) : jsonError(404, "Reward not found");
      }),
    ),
  );

  const rewardRedeemRoute = HttpRouter.add(
    "POST",
    "/api/rewards/:id/redeem",
    guarded((request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const id = params.id ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return jsonError(400, "Invalid reward id");
        const parsed = yield* readJson(request, 4 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(RedeemRewardRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid redemption body");
        const service = yield* MultichatService;
        const user = {
          id: body.value.userId ?? "dashboard",
          nickname: body.value.nickname ?? "dashboard",
        };
        return yield* serviceResult(
          Effect.map(service.redeemReward(id, user, "manual"), (outcome) => outcome),
        );
      }),
    ),
  );

  // ---- Viewer points ----
  // Points belong to the streamer, not to a running session, so these work whether or not they're live.

  /** A whole number from a query parameter in [min, max]. Absent means `fallback`. Undefined when invalid. */
  const pageNumber = (raw: string | null, fallback: number, min: number, max: number) => {
    if (raw === null) return fallback;
    if (!/^\d+$/.test(raw)) return undefined;
    const value = Number(raw);
    return value >= min && value <= max ? value : undefined;
  };

  const pointsRoute = HttpRouter.add(
    "*",
    "/api/sessions/:username/points",
    guarded((request, url) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const username = parseUsername(params.username ?? "");
        if (!username) return jsonError(400, "Invalid username");
        const points = yield* PointsStore;
        const platform = url.searchParams.get("platform") as import("@tiklive/contracts").Platform | null;
        const validPlatforms = ["tiktok", "twitch", "kick", "youtube"] as const;
        if (platform && !validPlatforms.includes(platform)) {
          return jsonError(400, "Invalid platform. Must be one of: tiktok, twitch, kick, youtube");
        }
        switch (request.method) {
          case "GET": {
            const limit = pageNumber(url.searchParams.get("limit"), 50, 1, 200);
            const offset = pageNumber(url.searchParams.get("offset"), 0, 0, 1_000_000_000);
            if (limit === undefined || offset === undefined) {
              return jsonError(400, "limit must be 1 to 200, and offset a whole number of 0 or more");
            }
            const query = url.searchParams.get("q") ?? "";
            if (query.length > 100) return jsonError(400, "q must be 100 characters or fewer");
            const page: import("./points/PointsStore.ts").LeaderboardPage = platform
              ? { limit, offset, query, platform }
              : { limit, offset, query };
            return json(yield* points.leaderboard(username, page));
          }
          case "DELETE":
            return yield* points.reset(username, platform ?? undefined).pipe(
              Effect.as(json({ ok: true })),
              Effect.catchTag("PointsWriteError", (error) => Effect.succeed(jsonError(500, error.message))),
            );
          default:
            return jsonError(405, "Method not allowed");
        }
      }),
    ),
  );

  // Registered as its own route so `settings` is matched here, not as a viewer id.
  const pointsSettingsRoute = HttpRouter.add(
    "*",
    "/api/sessions/:username/points/settings",
    guarded((request) =>
      Effect.gen(function* () {
        if (request.method !== "PUT") return jsonError(405, "Method not allowed");
        const params = yield* HttpRouter.params;
        const username = parseUsername(params.username ?? "");
        if (!username) return jsonError(400, "Invalid username");
        const parsed = yield* readJson(request, MAX_POINTS_BODY);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(PointsSettings)(parsed.value);
        if (body._tag === "Failure") {
          const problem = Exit.findErrorOption(body);
          return jsonError(
            400,
            Option.isSome(problem) ? firstProblem(problem.value.message) : "Invalid settings",
          );
        }
        const points = yield* PointsStore;
        return yield* points.updateSettings(username, body.value).pipe(
          Effect.map((saved) => json(saved)),
          Effect.catchTag("PointsWriteError", (error) => Effect.succeed(jsonError(500, error.message))),
        );
      }),
    ),
  );

  const pointsViewerRoute = HttpRouter.add(
    "*",
    "/api/sessions/:username/points/:userId",
    guarded((request, url) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const username = parseUsername(params.username ?? "");
        if (!username) return jsonError(400, "Invalid username");
        const userId = params.userId ?? "";
        const platform = url.searchParams.get("platform") as import("@tiklive/contracts").Platform | null;
        const validPlatforms = ["tiktok", "twitch", "kick", "youtube"] as const;
        if (platform && !validPlatforms.includes(platform)) {
          return jsonError(400, "Invalid platform. Must be one of: tiktok, twitch, kick, youtube");
        }
        const points = yield* PointsStore;
        const platformParam = platform ?? "tiktok";
        switch (request.method) {
          case "GET": {
            const viewer = yield* points.get(username, userId, platformParam);
            return Option.isSome(viewer)
              ? json(viewer.value)
              : jsonError(404, `No points for viewer ${userId} on @${username} (${platformParam})`);
          }
          case "PATCH": {
            const parsed = yield* readJson(request, MAX_POINTS_BODY);
            if (!parsed.ok) return parsed.response;
            const bad = 'Body must be {"delta": <whole number>} or {"set": <whole number>}';
            const body = Schema.decodeUnknownExit(PointsAdjustRequest)(parsed.value);
            if (body._tag === "Failure") return jsonError(400, bad);
            const { delta, set } = body.value;
            if ((delta === undefined) === (set === undefined)) return jsonError(400, bad);
            const change = delta !== undefined ? { delta } : { set: set! };
            return yield* points.adjust(username, userId, change, platformParam).pipe(
              Effect.map((viewer) =>
                Option.isSome(viewer)
                  ? json(viewer.value)
                  : jsonError(404, `No points for viewer ${userId} on @${username} (${platformParam})`),
              ),
              Effect.catchTag("PointsWriteError", (error) => Effect.succeed(jsonError(500, error.message))),
            );
          }
          default:
            return jsonError(405, "Method not allowed");
        }
      }),
    ),
  );

  // ---- Multichat: settings, Twitch, OBS, unified rules ----
  // These routes are additive. The original per-streamer routes above still serve
  // the classic dashboard and overlays.

  const serviceResult = <A>(effect: Effect.Effect<A, Error>) =>
    effect.pipe(
      Effect.map((value) => json(value)),
      Effect.catch((error) => Effect.succeed(jsonError(400, error.message))),
    );

  const multichatStatusRoute = HttpRouter.add(
    "GET",
    "/api/multichat/status",
    guarded(() =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        return json(service.status);
      }),
    ),
  );

  const multichatEventCatalogRoute = HttpRouter.add(
    "GET",
    "/api/multichat/event-catalog",
    guarded(() =>
      Effect.succeed(
        json({
          ...EVENT_CATALOG,
          parameters: EVENT_CATALOG_PARAMETERS,
          amountLabels: EVENT_CATALOG_AMOUNT_LABELS,
        }),
      ),
    ),
  );

  const multichatSettingsRoute = HttpRouter.add(
    "GET",
    "/api/multichat/settings",
    guarded(() =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        return json(yield* service.getSettings);
      }),
    ),
  );

  const twitchSettingsRoute = HttpRouter.add(
    "PUT",
    "/api/multichat/settings/twitch",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveTwitchSettingsRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid Twitch settings");
        const service = yield* MultichatService;
        return yield* serviceResult(service.saveTwitchSettings(body.value));
      }),
    ),
  );

  const chatSettingsRoute = HttpRouter.add(
    "PUT",
    "/api/multichat/settings/chat",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveChatSettingsRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid chat settings");
        const service = yield* MultichatService;
        return yield* serviceResult(service.saveChatSettings(body.value));
      }),
    ),
  );

  const obsSettingsRoute = HttpRouter.add(
    "PUT",
    "/api/multichat/settings/obs",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveObsSettingsRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid OBS settings");
        const service = yield* MultichatService;
        return yield* serviceResult(service.saveObsSettings(body.value));
      }),
    ),
  );

  const tiktokRoute = HttpRouter.add(
    "*",
    "/api/multichat/tiktok",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "DELETE") {
          yield* service.disconnectTikTok;
          return json({ ok: true, status: service.status });
        }
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(ConnectTikTokRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid TikTok username");
        return yield* serviceResult(service.connectTikTok(body.value.username));
      }),
    ),
  );

  const twitchSessionRoute = HttpRouter.add(
    "*",
    "/api/multichat/twitch",
    guarded((request) =>
      Effect.gen(function* () {
        if (request.method === "DELETE") {
          const service = yield* MultichatService;
          yield* service.disconnectTwitch;
          return json({ ok: true, status: service.status });
        }
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const service = yield* MultichatService;
        return yield* serviceResult(service.connectTwitch);
      }),
    ),
  );

  const kickSettingsRoute = HttpRouter.add(
    "PUT",
    "/api/multichat/settings/kick",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveKickSettingsRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid Kick settings");
        const service = yield* MultichatService;
        return yield* serviceResult(service.saveKickSettings(body.value));
      }),
    ),
  );

  const youtubeSettingsRoute = HttpRouter.add(
    "PUT",
    "/api/multichat/settings/youtube",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveYouTubeSettingsRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid YouTube settings");
        const service = yield* MultichatService;
        return yield* serviceResult(service.saveYouTubeSettings(body.value));
      }),
    ),
  );

  // Kick and YouTube share one pair of control endpoints. TikTok and Twitch keep
  // their own routes above.
  const connectorConnectRoute = HttpRouter.add(
    "POST",
    "/api/multichat/connectors/:platform/connect",
    guarded((request) =>
      Effect.gen(function* () {
        const platform = (yield* HttpRouter.params).platform ?? "";
        if (platform !== "kick" && platform !== "youtube") {
          return jsonError(404, "Conector desconocido. Usa kick o youtube.");
        }
        const parsed = yield* readJson(request, 8 * 1024);
        if (!parsed.ok) return parsed.response;
        const value = parsed.value as { readonly channel?: unknown; readonly source?: unknown };
        const service = yield* MultichatService;
        if (platform === "kick") {
          const channel = typeof value.channel === "string" ? value.channel : undefined;
          return yield* serviceResult(service.connectKick(channel));
        }
        const source = typeof value.source === "string" ? value.source : undefined;
        return yield* serviceResult(service.connectYouTube(source));
      }),
    ),
  );

  const connectorDisconnectRoute = HttpRouter.add(
    "POST",
    "/api/multichat/connectors/:platform/disconnect",
    guarded((request) =>
      Effect.gen(function* () {
        const platform = (yield* HttpRouter.params).platform ?? "";
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const service = yield* MultichatService;
        if (platform === "kick") {
          yield* service.disconnectKick;
          return json({ ok: true, status: service.status });
        }
        if (platform === "youtube") {
          yield* service.disconnectYouTube;
          return json({ ok: true, status: service.status });
        }
        return jsonError(404, "Conector desconocido. Usa kick o youtube.");
      }),
    ),
  );

  // ---- Portable backup (.zip export / import) ----

  const backupExportRoute = HttpRouter.add(
    "GET",
    "/api/backup/export",
    guarded(() =>
      Effect.gen(function* () {
        if (!dataDir) return jsonError(400, "El servidor necesita un dataDir para exportar respaldos.");
        return yield* Effect.tryPromise(() => createBackupZip(dataDir)).pipe(
          Effect.map((backup) =>
            HttpServerResponse.uint8Array(backup.bytes, {
              contentType: "application/zip",
              headers: {
                ...SECURITY_HEADERS,
                "content-disposition": `attachment; filename="${backup.fileName}"`,
                "cache-control": "no-store",
              },
            }),
          ),
          Effect.catch(() => Effect.succeed(jsonError(500, "No se pudo crear el respaldo."))),
        );
      }),
    ),
  );

  const backupImportRoute = HttpRouter.add(
    "POST",
    "/api/backup/import",
    guarded((request) =>
      Effect.gen(function* () {
        if (!dataDir) return jsonError(400, "El servidor necesita un dataDir para importar respaldos.");
        const bytes = yield* readBytes(request, MAX_BACKUP_BODY);
        if (bytes === "tooLarge") return jsonError(413, "El respaldo supera el tamaño máximo (64 MB).");
        if (bytes === "unreadable") return jsonError(400, "No se pudo leer el archivo subido.");
        const service = yield* MultichatService;
        return yield* Effect.tryPromise({
          try: () => importBackupZip(dataDir, bytes),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(
          Effect.flatMap((result) =>
            Effect.match(service.reloadFromDisk, {
              onFailure: () =>
                json({
                  ok: true,
                  restored: result.restored.length,
                  files: result.restored,
                  manifest: result.manifest,
                  reloadError: "Archivos restaurados; algunos ajustes se aplicarán al reiniciar el servidor.",
                }),
              onSuccess: () =>
                json({
                  ok: true,
                  restored: result.restored.length,
                  files: result.restored,
                  manifest: result.manifest,
                }),
            }),
          ),
          Effect.catch((error) => Effect.succeed(jsonError(400, error.message))),
        );
      }),
    ),
  );

  const twitchAuthRoute = HttpRouter.add(
    "*",
    "/api/multichat/twitch/auth",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "GET") return json(yield* service.twitchAuthState);
        if (request.method === "DELETE") {
          yield* service.logoutTwitch;
          return json({ ok: true });
        }
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        return yield* serviceResult(service.startTwitchAuth);
      }),
    ),
  );

  const twitchMessagesRoute = HttpRouter.add(
    "POST",
    "/api/multichat/twitch/messages",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 4 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SendTwitchMessageRequest)(parsed.value);
        if (body._tag === "Failure") {
          return jsonError(400, "The message must contain 1 to 500 characters");
        }
        const service = yield* MultichatService;
        return yield* serviceResult(service.sendTwitchMessage(body.value));
      }),
    ),
  );

  const obsRoute = HttpRouter.add(
    "*",
    "/api/multichat/obs",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "DELETE") {
          yield* service.disconnectObs;
          return json({ ok: true, status: service.status });
        }
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        yield* serviceResult(service.connectObs);
        return json({ ok: true, status: service.status });
      }),
    ),
  );

  const obsScenesRoute = HttpRouter.add(
    "*",
    "/api/multichat/obs/scenes",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "GET") {
          return yield* serviceResult(service.refreshObsScenes);
        }
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, 4 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(Schema.Struct({ scene: Schema.String }))(parsed.value);
        if (body._tag === "Failure") return jsonError(400, 'Body must be {"scene":"<name>"}');
        const changed = yield* Effect.result(service.setObsScene(body.value.scene));
        if (changed._tag === "Failure") return jsonError(400, changed.failure.message);
        return json({ ok: true, status: service.status });
      }),
    ),
  );

  const multichatRulesRoute = HttpRouter.add(
    "*",
    "/api/multichat/rules",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        if (request.method === "GET") return json(yield* service.getRules);
        if (request.method !== "PUT") return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, 1024 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveUnifiedRulesRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Invalid unified rules");
        const seen = new Set<string>();
        for (const rule of body.value.rules) {
          if (seen.has(rule.id)) return jsonError(400, `Duplicate rule id: ${rule.id}`);
          seen.add(rule.id);
        }
        const current = yield* service.getRules;
        if (current.revision !== body.value.revision) {
          return json({ error: "Rules changed elsewhere.", revision: current.revision }, 409);
        }
        return yield* serviceResult(service.saveRules(body.value.revision, body.value.rules));
      }),
    ),
  );

  const multichatCountersRoute = HttpRouter.add(
    "GET",
    "/api/multichat/counters",
    guarded(() =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        return json({ counters: yield* service.getCounters });
      }),
    ),
  );

  const multichatHistoryRoute = HttpRouter.add(
    "GET",
    "/api/multichat/history",
    guarded((_request, url) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        const limit = pageNumber(url.searchParams.get("limit"), 100, 1, 1000);
        if (limit === undefined) return jsonError(400, "limit must be 1 to 1000");
        return json({
          events: service.hub.history.slice(-limit),
          status: service.status,
        });
      }),
    ),
  );

  const multichatSimulateRoute = HttpRouter.add(
    "POST",
    "/api/multichat/simulate",
    guarded((request) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        const parsed = yield* readJson(request, 16 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SimulateEventRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, "Body must be a valid simulated event");
        return yield* serviceResult(service.simulateEvent(body.value));
      }),
    ),
  );

  // ---- Updates (Configuración → Actualizaciones) ----
  // GitHub release checks and installer downloads run in the Bun/Node server; running the
  // installer is the Tauri shell's job (command `install_update_package`). See docs/PROTOCOL.md.

  const updateChannelFrom = (url: URL, fallback: UpdateChannel): UpdateChannel | undefined => {
    const raw = url.searchParams.get("channel");
    if (raw === null || raw === "") return fallback;
    return raw === "stable" || raw === "canary" ? raw : undefined;
  };

  const updatesCheckRoute = HttpRouter.add(
    "GET",
    "/api/updates/check",
    guarded((_request, url) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        const settings = yield* service.getSettings;
        const channel = updateChannelFrom(url, settings.updateChannel);
        if (!channel) return jsonError(400, "channel must be stable or canary");
        return json(yield* Effect.promise(() => updater.check(channel)));
      }),
    ),
  );

  const updatesChannelRoute = HttpRouter.add(
    "PUT",
    "/api/updates/channel",
    guarded((request) =>
      Effect.gen(function* () {
        const parsed = yield* readJson(request, 4 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(SaveUpdateChannelRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, 'Body must be { channel: "stable" | "canary" }');
        const service = yield* MultichatService;
        const settings = yield* service.saveUpdateChannel(body.value.channel);
        return json({ ok: true, updateChannel: settings.updateChannel });
      }),
    ),
  );

  const updatesInstallRoute = HttpRouter.add(
    "POST",
    "/api/updates/install",
    guarded((_request, url) =>
      Effect.gen(function* () {
        const service = yield* MultichatService;
        const settings = yield* service.getSettings;
        const channel = updateChannelFrom(url, settings.updateChannel);
        if (!channel) return jsonError(400, "channel must be stable or canary");
        if (updater.installing) return jsonError(409, "There is already an update download in progress.");
        updater.startInstall(channel);
        return json({ ok: true, started: true, channel });
      }),
    ),
  );

  const updatesStatusRoute = HttpRouter.add(
    "GET",
    "/api/updates/status",
    guarded(() => Effect.sync(() => json(updater.state))),
  );

  // ---- Overlay real-time control ----
  // The dashboard's "skip / clear" buttons notify every open alerts.html (preview iframe and
  // OBS browser sources) through the multichat hub, independently of event subscriptions.

  const overlayAlertControlRoute = HttpRouter.add(
    "*",
    "/api/overlays/alerts/control",
    guarded((request) =>
      Effect.gen(function* () {
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const service = yield* MultichatService;
        const parsed = yield* readJson(request, 4 * 1024);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(Schema.Struct({ action: Schema.Literals(["skip", "clear"]) }))(
          parsed.value,
        );
        if (body._tag === "Failure") return jsonError(400, 'Body must be { action: "skip" | "clear" }');
        service.hub.emitOverlayControl({
          type: "overlay.control",
          target: "alerts",
          action: body.value.action,
        });
        return json({ ok: true, action: body.value.action });
      }),
    ),
  );

  // ---- Overlay customization ----
  // The dashboard's code editor reads, saves and restores user copies of the four OBS
  // overlays. Overrides live in `<dataDir>/custom-overlays/` and `staticFiles` below serves
  // them in place of the factory documents.

  const overlaySourceRoute = HttpRouter.add(
    "*",
    "/api/overlays/:name/source",
    guarded((request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const raw = decodeHeader(params.name, "");
        if (!isOverlayName(raw)) {
          return jsonError(404, "Unknown overlay. Use chat, alerts, goal or leaderboard.");
        }
        const name: OverlayName = raw;
        switch (request.method) {
          case "GET": {
            const override = dataDir === undefined ? undefined : yield* readOverride(dataDir, name);
            if (override !== undefined) return json({ name, ...override, customized: true });
            const factory = yield* readFactorySource(staticRoot, assets, name);
            if (factory === undefined) return jsonError(404, `No source for overlay ${name}`);
            return json({ name, ...parseSource(factory), customized: false });
          }
          case "PUT": {
            if (dataDir === undefined) {
              return jsonError(503, "Overlay customization needs a data directory (--data-dir).");
            }
            const parsed = yield* readJson(request, MAX_OVERLAY_SOURCE_BODY);
            if (!parsed.ok) return parsed.response;
            const decoded = Schema.decodeUnknownExit(OverlaySourceSave)(parsed.value);
            if (decoded._tag === "Failure") return jsonError(400, "Body must be {html, css, js} strings");
            const { html, css, js } = decoded.value;
            if (html.trim() === "") return jsonError(400, "The HTML must contain the overlay structure");
            if (
              html.length > MAX_OVERLAY_PART ||
              js.length > MAX_OVERLAY_PART ||
              css.length > MAX_OVERLAY_CSS
            ) {
              return jsonError(413, "Overlay source parts are too large");
            }
            return yield* writeOverride(dataDir, name, { html, css, js }).pipe(
              Effect.as(json({ ok: true, name, customized: true })),
              Effect.catch((error) => Effect.succeed(jsonError(500, error.message))),
            );
          }
          case "DELETE": {
            if (dataDir === undefined) {
              return jsonError(503, "Overlay customization needs a data directory (--data-dir).");
            }
            return yield* clearOverride(dataDir, name).pipe(
              Effect.as(json({ ok: true, name, customized: false })),
              Effect.catch((error) => Effect.succeed(jsonError(500, error.message))),
            );
          }
          default:
            return jsonError(405, "Method not allowed");
        }
      }),
    ),
  );

  // ---- Sound search (MyInstants) ----

  const soundSearchRoute = HttpRouter.add(
    "*",
    "/api/sounds/search",
    guarded((request, url) =>
      Effect.gen(function* () {
        if (request.method !== "GET") return jsonError(405, "Method not allowed");
        const query = cleanQuery(url.searchParams.get("q") ?? "");
        if (query === undefined) return jsonError(400, "Type 1 to 100 characters");
        const sounds = yield* SoundSearch;
        return yield* sounds.search(query, Number(url.searchParams.get("page") ?? "1")).pipe(
          Effect.map((found) => json(found)),
          Effect.catchTag("SoundSearchError", (error) => Effect.succeed(jsonError(502, error.message))),
        );
      }),
    ),
  );

  const importRoute = HttpRouter.add(
    "*",
    "/api/media/import",
    guarded((request) =>
      Effect.gen(function* () {
        if (request.method !== "POST") return jsonError(405, "Method not allowed");
        const parsed = yield* readJson(request, MAX_IMPORT_BODY);
        if (!parsed.ok) return parsed.response;
        const body = Schema.decodeUnknownExit(ImportMediaRequest)(parsed.value);
        if (body._tag === "Failure") return jsonError(400, 'Body must be {"url": "<MyInstants sound link>"}');
        const { url, name } = body.value;
        if (!isAllowedSoundUrl(url)) return jsonError(400, "Only MyInstants sound links can be imported");

        const sounds = yield* SoundSearch;
        const downloaded = yield* sounds.download(url).pipe(Effect.result);
        if (downloaded._tag === "Failure") return jsonError(502, downloaded.failure.message);

        const media = yield* MediaStore;
        const file = decodeHeader(
          new URL(url).pathname
            .split("/")
            .pop()
            ?.replace(/\.mp3$/i, ""),
          "sound",
        );
        return yield* media.add(name ?? file, "audio/mpeg", downloaded.success).pipe(
          Effect.map((item) => json(item, 201)),
          Effect.catchTag("MediaError", (error) =>
            Effect.succeed(jsonError(MEDIA_STATUS[error.reason], error.message)),
          ),
        );
      }),
    ),
  );

  // Successful catalog lookups are cached for an hour. Failures are not cached, so the next request retries.
  const giftCatalog = Layer.unwrap(
    Effect.gen(function* () {
      const tiktok = yield* TikTokWeb.TikTokWeb;
      const gifts = yield* Effect.cachedWithTTL(tiktok.getGifts(), (exit) =>
        Exit.isSuccess(exit) ? "1 hour" : 0,
      );
      return HttpRouter.add(
        "GET",
        "/api/gifts",
        guarded(() =>
          gifts.pipe(
            Effect.map((list) => json({ gifts: list })),
            Effect.catchTag("TikTokRequestError", (error) => Effect.succeed(jsonError(502, error.message))),
          ),
        ),
      );
    }),
  );

  // ---- WebSocket ----

  const wsRoute = HttpRouter.add(
    "GET",
    "/ws",
    guarded((request, url) =>
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* SessionManager;
          const socket = yield* request.upgrade;
          const writer = yield* socket.writer;
          const reader = yield* socket.reader;
          const scope = yield* Scope.Scope;
          const send = (message: ServerMessage) => writer.write(JSON.stringify(message)).pipe(Effect.ignore);
          const sendError = (code: ErrorCode, message: string) => send({ type: "error", code, message });
          const subscriptions = new Map<string, Fiber.Fiber<unknown>>();

          const subscribe = (
            raw: string,
            events: ReadonlyArray<LiveEventTypeT> | undefined,
            replay: boolean,
            actions: boolean,
          ) =>
            Effect.gen(function* () {
              const username = normalizeUsername(raw);
              if (!Schema.is(Username)(username))
                return yield* sendError("invalid_username", `Invalid username: ${raw}`);
              if (!subscriptions.has(username) && subscriptions.size >= maxSubscriptions) {
                return yield* sendError(
                  "too_many_subscriptions",
                  `At most ${maxSubscriptions} streamers per connection`,
                );
              }
              const previous = subscriptions.get(username);
              if (previous) yield* Fiber.interrupt(previous);
              const filter = events ? new Set(events) : undefined;
              const wants = (event: LiveEvent) => !filter || filter.has(event.type);

              const fiber = yield* Effect.scoped(
                Effect.gen(function* () {
                  const session = yield* manager.acquire(username);
                  const updates = yield* session.subscribe;
                  yield* send({ type: "status", username, status: yield* session.status });
                  // Only publications retained in this snapshot overlap the queue. Earlier queued events
                  // may have been evicted from history; later publications can reuse an event object or id.
                  let firstSeq = 1;
                  let lastSeq = 0;
                  if (replay) {
                    const snapshot = yield* session.replaySnapshot;
                    firstSeq = snapshot.firstSeq;
                    lastSeq = snapshot.lastSeq;
                    for (const event of snapshot.events) {
                      if (wants(event)) yield* send({ type: "event", username, event, replay: true });
                    }
                  }
                  while (true) {
                    const message = yield* PubSub.take(updates);
                    switch (message._tag) {
                      case "Status":
                        yield* writer.write(encodePublication(username, message)).pipe(Effect.ignore);
                        break;
                      case "Event":
                        if (
                          message.seq >= firstSeq &&
                          message.seq <= lastSeq &&
                          message.event.type !== "like" &&
                          message.event.type !== "viewers"
                        )
                          break;
                        if (wants(message.event))
                          yield* writer.write(encodePublication(username, message)).pipe(Effect.ignore);
                        break;
                      // Actions skip the `events` filter and are never replayed.
                      case "Action":
                        if (actions)
                          yield* writer.write(encodePublication(username, message)).pipe(Effect.ignore);
                        break;
                    }
                  }
                }),
              ).pipe(Effect.forkIn(scope));
              subscriptions.set(username, fiber);
            });

          const unsubscribe = (raw: string) =>
            Effect.suspend(() => {
              const username = normalizeUsername(raw);
              const fiber = subscriptions.get(username);
              subscriptions.delete(username);
              return fiber ? Fiber.interrupt(fiber) : Effect.void;
            });

          const handleText = (text: string) =>
            Effect.gen(function* () {
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch {
                return yield* sendError("invalid_message", "Messages must be JSON");
              }
              const decoded = Schema.decodeUnknownExit(ClientMessage)(parsed);
              if (decoded._tag === "Failure") {
                return yield* sendError("invalid_message", "Unknown or malformed message");
              }
              const message = decoded.value;
              if (message.action === "subscribe") {
                yield* subscribe(
                  message.username,
                  message.events,
                  message.replay ?? false,
                  message.actions ?? false,
                );
              } else {
                yield* unsubscribe(message.username);
              }
            });

          yield* send({
            type: "hello",
            protocolVersion: PROTOCOL_VERSION,
            serverVersion: options.serverVersion ?? pkg.version,
          });

          // Shortcut for overlays: /ws?username=foo&events=chat,gift&replay=1&actions=1
          const shortcut = url.searchParams.get("username");
          if (shortcut) {
            const eventsParam = url.searchParams.get("events");
            const events =
              eventsParam === null
                ? undefined
                : eventsParam.split(",").filter((e): e is LiveEventTypeT => Schema.is(LiveEventType)(e));
            yield* subscribe(
              shortcut,
              events,
              url.searchParams.get("replay") === "1",
              url.searchParams.get("actions") === "1",
            );
          }

          const decoder = new TextDecoder();
          while (true) {
            const chunks = yield* reader.pull.pipe(Effect.orElseSucceed(() => undefined));
            if (!chunks) break;
            for (const chunk of chunks) {
              const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
              if (text.length > 16 * 1024) {
                yield* sendError("invalid_message", "Message too large");
                continue;
              }
              yield* handleText(text);
            }
          }
          return HttpServerResponse.empty();
        }),
      ),
    ),
  );

  // ---- Multichat WebSocket ----
  // Additive endpoint. The original `/ws` continues to serve classic overlays.

  const multichatWsRoute = HttpRouter.add(
    "GET",
    "/ws/multichat",
    guarded((request, url) =>
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* MultichatService;
          const socket = yield* request.upgrade;
          const writer = yield* socket.writer;
          const reader = yield* socket.reader;
          const hub = service.hub;
          const send = (message: MultichatServerMessage) =>
            writer.write(JSON.stringify(message)).pipe(Effect.ignore);
          const sendAsync = (message: MultichatServerMessage) => {
            void Effect.runFork(send(message));
          };
          let cleanups: Array<() => void> = [];
          let statusTimer: ReturnType<typeof setTimeout> | undefined;
          let statusPending = false;

          const clearSubscription = () => {
            for (const cleanup of cleanups) cleanup();
            cleanups = [];
            if (statusTimer) clearTimeout(statusTimer);
            statusTimer = undefined;
            statusPending = false;
          };

          const subscribe = (
            types?: ReadonlyArray<string>,
            platforms?: ReadonlyArray<string>,
            replay = true,
          ) => {
            clearSubscription();
            const typeSet = types && types.length > 0 ? new Set(types) : undefined;
            const platformSet = platforms && platforms.length > 0 ? new Set(platforms) : undefined;
            const wants = (event: (typeof hub.history)[number]) =>
              (!typeSet || typeSet.has(event.type)) && (!platformSet || platformSet.has(event.platform));
            const pushStatus = () => {
              if (statusPending) return;
              statusPending = true;
              statusTimer = setTimeout(() => {
                statusTimer = undefined;
                statusPending = false;
                sendAsync({ type: "status", status: hub.status });
              }, 200);
            };
            cleanups.push(
              hub.onEvents((events) => {
                const filtered = events.filter(wants);
                if (filtered.length > 0) sendAsync({ type: "events", events: filtered });
              }),
            );
            cleanups.push(hub.onStatus(pushStatus));
            cleanups.push(
              hub.onAction((action) => {
                if (platformSet && !platformSet.has(action.source)) return;
                sendAsync({
                  type: "action",
                  source: action.source,
                  ruleId: action.ruleId,
                  ruleName: action.ruleName,
                  eventId: action.eventId,
                  steps: [...action.steps],
                });
              }),
            );
            if (replay) {
              sendAsync({
                type: "snapshot",
                events: hub.history.filter(wants),
                status: hub.status,
              });
            } else {
              sendAsync({ type: "status", status: hub.status });
            }
          };

          yield* send({
            type: "hello",
            protocolVersion: MULTICHAT_PROTOCOL_VERSION,
            serverVersion: options.serverVersion ?? pkg.version,
          });

          // Overlay control messages (skip/clear) reach every connected socket, subscribed
          // or not, so an OBS alerts source reacts without an event subscription.
          const controlCleanup = hub.onOverlayControl(sendAsync);
          const soundboardCleanup = hub.onSoundboard(sendAsync);
          const pollCleanup = hub.onPoll((poll) => sendAsync({ type: "poll.update", poll }));
          const wheelCleanup = hub.onWheel((spin) => sendAsync({ type: "wheel.spin", spin }));

          const shortcut = url.searchParams.get("subscribe");
          if (shortcut === "1") {
            const typesParam = url.searchParams.get("types");
            const platformsParam = url.searchParams.get("platforms");
            subscribe(
              typesParam ? typesParam.split(",") : undefined,
              platformsParam ? platformsParam.split(",") : undefined,
              url.searchParams.get("replay") !== "0",
            );
          }

          const handleText = (text: string) =>
            Effect.gen(function* () {
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch {
                return yield* send({
                  type: "error",
                  code: "invalid_message",
                  message: "Messages must be JSON",
                });
              }
              const decoded = Schema.decodeUnknownExit(MultichatClientMessage)(parsed);
              if (decoded._tag === "Failure") {
                return yield* send({
                  type: "error",
                  code: "invalid_message",
                  message: "Unknown or malformed multichat message",
                });
              }
              if (decoded.value.action === "unsubscribe") {
                clearSubscription();
                return;
              }
              subscribe(decoded.value.types, decoded.value.platforms, decoded.value.replay ?? true);
            });

          const decoder = new TextDecoder();
          while (true) {
            const chunks = yield* reader.pull.pipe(Effect.orElseSucceed(() => undefined));
            if (!chunks) break;
            for (const chunk of chunks) {
              const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
              if (text.length > 32 * 1024) {
                yield* send({ type: "error", code: "invalid_message", message: "Message too large" });
                continue;
              }
              yield* handleText(text);
            }
          }
          controlCleanup();
          soundboardCleanup();
          pollCleanup();
          wheelCleanup();
          clearSubscription();
          return HttpServerResponse.empty();
        }),
      ),
    ),
  );

  // ---- Static files ----

  const clientBundle = HttpRouter.add("GET", "/tiklive.js", () => {
    const path = options.clientBundle;
    if (!path || !existsSync(path)) {
      const bundled = assets?.get("/tiklive.js");
      if (bundled) {
        return Effect.succeed(
          HttpServerResponse.uint8Array(bundled, { contentType: MIME[".js"]!, headers: STATIC_HEADERS }),
        );
      }
      return Effect.succeed(
        HttpServerResponse.text(
          "// tiklive client bundle not built. Run: bun run --filter @tiklive/client build\n",
          {
            status: 404,
            contentType: "text/javascript; charset=utf-8",
            headers: STATIC_HEADERS,
          },
        ),
      );
    }
    return HttpServerResponse.file(path, { contentType: MIME[".js"]!, headers: STATIC_HEADERS }).pipe(
      Effect.orElseSucceed(() => jsonError(500, "Failed to read client bundle")),
    );
  });

  /** Serves an in-memory asset. Only used when no `staticDir` is configured. */
  const assetFile = (pathname: string): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
    if (!assets) return Effect.succeed(jsonError(404, "Not found"));
    const dirIndex = `${pathname.endsWith("/") ? pathname : pathname + "/"}index.html`;
    const key = [pathname, dirIndex].find((candidate) => assets.has(candidate));
    const bytes = key === undefined ? undefined : assets.get(key);
    if (key === undefined || !bytes) return Effect.succeed(jsonError(404, "Not found"));
    return Effect.succeed(
      HttpServerResponse.uint8Array(bytes, {
        contentType: MIME[extname(key)] ?? "application/octet-stream",
        headers: STATIC_HEADERS,
      }),
    );
  };

  /** The factory static handling: in-memory assets, or the static directory. */
  const serveStatic = (pathname: string) => {
    if (!staticRoot) return assetFile(pathname);
    let path: string;
    try {
      path = resolve(join(staticRoot, pathname));
    } catch {
      return Effect.succeed(jsonError(400, "Bad path"));
    }
    if (path !== staticRoot && !path.startsWith(staticRoot + sep))
      return Effect.succeed(jsonError(403, "Forbidden"));
    try {
      if (statSync(path).isDirectory()) path = join(path, "index.html");
    } catch {
      return Effect.succeed(jsonError(404, "Not found"));
    }
    if (!existsSync(path)) return Effect.succeed(jsonError(404, "Not found"));
    return HttpServerResponse.file(path, {
      contentType: MIME[extname(path)] ?? "application/octet-stream",
      headers: STATIC_HEADERS,
    }).pipe(Effect.orElseSucceed(() => jsonError(404, "Not found")));
  };

  const staticFiles = HttpRouter.add("GET", "/*", (request) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(requestUrl(request).pathname);
    } catch {
      return Effect.succeed(jsonError(400, "Bad path"));
    }
    // A customized overlay wins over the factory file; an unreadable or missing override
    // falls back to the original transparently. Query params (?limit=, ?token=…) still work.
    const overlay = dataDir === undefined ? undefined : overlayNameForPath(pathname);
    if (overlay === undefined || dataDir === undefined) return serveStatic(pathname);
    return readOverride(dataDir, overlay).pipe(
      Effect.flatMap((override) =>
        override === undefined
          ? serveStatic(pathname)
          : Effect.succeed(
              HttpServerResponse.text(assembleSource(override), {
                contentType: MIME[".html"]!,
                headers: STATIC_HEADERS,
              }),
            ),
      ),
    );
  });

  return Layer.mergeAll(
    health,
    listSessions,
    sessionRoute,
    simulateRoute,
    rulesRoute,
    ruleTestRoute,
    mediaRoute,
    mediaItemRoute,
    pointsRoute,
    pointsSettingsRoute,
    pointsViewerRoute,
    multichatStatusRoute,
    multichatEventCatalogRoute,
    multichatSettingsRoute,
    twitchSettingsRoute,
    chatSettingsRoute,
    obsSettingsRoute,
    tiktokRoute,
    twitchSessionRoute,
    kickSettingsRoute,
    youtubeSettingsRoute,
    connectorConnectRoute,
    connectorDisconnectRoute,
    backupExportRoute,
    backupImportRoute,
    twitchAuthRoute,
    twitchMessagesRoute,
    obsRoute,
    obsScenesRoute,
    multichatRulesRoute,
    multichatCountersRoute,
    multichatHistoryRoute,
    multichatSimulateRoute,
    updatesCheckRoute,
    updatesChannelRoute,
    updatesInstallRoute,
    updatesStatusRoute,
    overlayAlertControlRoute,
    overlaySourceRoute,
    soundSearchRoute,
    importRoute,
    giftCatalog,
    wsRoute,
    multichatWsRoute,
    mediaFileRoute,
    ttsVoicesRoute,
    ttsSpeakRoute,
    ttsControlRoute,
    ttsSettingsRoute,
    alertSettingsRoute,
    soundboardRoute,
    soundboardItemRoute,
    soundboardPlayRoute,
    pollRoute,
    pollCloseRoute,
    wheelRoute,
    wheelSpinRoute,
    rewardsRoute,
    rewardItemRoute,
    rewardRedeemRoute,
    clientBundle,
    staticFiles,
  );
};
