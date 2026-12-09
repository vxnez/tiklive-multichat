/**
 * Composes the tiklive server: routes + sessions + TikTok connectivity.
 * Provide an `HttpServer` (see ./platform/bun.ts and ./platform/node.ts) to run it.
 */
import { LiveConnection, type TikTokWeb } from "@tiklive/core";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { type HttpOptions, routes } from "./http.ts";
import { layer as multichatLayer } from "./multichat/MultichatService.ts";
import type { SecretStorage } from "./multichat/secrets.ts";
import * as PointsStore from "./points/PointsStore.ts";
import * as MediaStore from "./rules/MediaStore.ts";
import { CounterStore } from "./rules/counters.ts";
import * as RuleEngine from "./rules/RuleEngine.ts";
import * as RulesStore from "./rules/RulesStore.ts";
import * as SoundSearch from "./rules/SoundSearch.ts";
import * as SessionManager from "./SessionManager.ts";
import * as PiperTts from "./tts/PiperTts.ts";

export interface ServerOptions extends HttpOptions {
  readonly port?: number;
  /** Interface to bind. Default 127.0.0.1. */
  readonly host?: string;
  readonly sessions?: SessionManager.SessionManagerOptions;
  /** Overrides TikTok connectivity (proxies, tests). Default: global fetch + WebSocket. */
  readonly tiktok?: Layer.Layer<TikTokWeb.TikTokWeb | import("effect/socket/Socket").WebSocketConstructor>;
  readonly userAgent?: string;
  /** Log each HTTP request. Default false. */
  readonly logRequests?: boolean;
  /**
   * Directory for action rules (`rules.json`), uploaded media (`media/`) and viewer points
   * (`points/`). Without it, rules and points live in memory until the server stops and uploads
   * are turned off.
   */
  readonly dataDir?: string;
  /** Credential store adapter. Without it, Twitch tokens live only in memory. */
  readonly secrets?: SecretStorage;
  /** Default public Twitch client id, e.g. from `TWITCH_CLIENT_ID`. */
  readonly twitchClientId?: string;
  /** Folder with the Piper runtime (`piper.exe` and `espeak-ng-data`). */
  readonly piperDir?: string;
  /** Folders scanned for Piper voices (`.onnx` with a sibling `.onnx.json`), in priority order. */
  readonly voicesDirs?: ReadonlyArray<string>;
  /** Overrides the OBS WebSocket transport (tests). Default: global WebSocket. */
  readonly obsSocketFactory?: import("./obs/ObsClient.ts").ObsSocketFactory;
}

/**
 * The server as a Layer that needs an `HttpServer`. `sounds` is the MyInstants search; tests pass a
 * fake. It isn't a ServerOptions field, so it's not part of the public options.
 */
export const layer = (
  options: ServerOptions = {},
  sounds: Layer.Layer<SoundSearch.SoundSearch> = SoundSearch.layer(),
) => {
  const tiktok =
    options.tiktok ?? LiveConnection.layer(options.userAgent ? { userAgent: options.userAgent } : {});
  const rules = options.dataDir ? RulesStore.layerFile(options.dataDir) : RulesStore.layerMemory();
  const media = options.dataDir ? MediaStore.layerFile(options.dataDir) : MediaStore.layerDisabled;
  const points = options.dataDir ? PointsStore.layerFile(options.dataDir) : PointsStore.layerMemory;
  // One counter store shared by the TikTok rule engine and the unified multichat rules.
  const counters = CounterStore.shared(options.dataDir);
  const tts = PiperTts.layer({
    ...(options.piperDir ? { piperDir: options.piperDir } : {}),
    ...(options.voicesDirs ? { voicesDirs: options.voicesDirs } : {}),
  });
  // One engine instance, shared by the sessions and the router (layers are memoized by identity).
  // The engine sends webhook steps with the global fetch.
  const engine = RuleEngine.layerWith(counters).pipe(
    Layer.provide(Layer.mergeAll(rules, FetchHttpClient.layer)),
  );
  const sessionsBase = SessionManager.layer(options.sessions).pipe(
    Layer.provide(Layer.mergeAll(tiktok, engine, points)),
  );
  // Multichat observes the existing SessionManager; it never creates a second
  // TikTok connection. `provideMerge` exposes both services to the router.
  const sessions = multichatLayer({
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.twitchClientId ? { twitchClientId: options.twitchClientId } : {}),
    ...(options.obsSocketFactory ? { obsSocketFactory: options.obsSocketFactory } : {}),
    counters,
  }).pipe(Layer.provideMerge(Layer.mergeAll(sessionsBase, points)));

  return HttpRouter.serve(routes(options), { disableLogger: !options.logRequests }).pipe(
    Layer.provide(Layer.mergeAll(sessions, engine, rules, media, points, tiktok, sounds, tts)),
  );
};
