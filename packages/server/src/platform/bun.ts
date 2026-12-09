import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import { HttpServer } from "effect/http/HttpServer";
import { BUN_WEBSOCKET_LIMITS } from "./limits.ts";
import * as Server from "../server.ts";

/** The server bound with Bun's HTTP server. */
export const layer = (options: Server.ServerOptions = {}) => {
  const platformLayer = BunHttpServer.layer({
    port: options.port ?? 8080,
    hostname: options.host ?? "127.0.0.1",
    websocket: BUN_WEBSOCKET_LIMITS,
  });

  // Tap the platform layer (which provides HttpServer) to log the ready port
  const platformWithLogging = Layer.tap(platformLayer, (ctx) =>
    Effect.sync(() => {
      const server = Context.get(ctx, HttpServer);
      const address = server.address;
      const port = "port" in address ? address.port : 8080;
      console.log(`TIKLIVE_READY_PORT=${port}`);
      console.log(`Listening on http://127.0.0.1:${port}`);
    }),
  );

  // Provide the platform layer (with logging) to the server layer
  // The server layer is the base, so its output (HTTP router) is the final output
  return Server.layer(options).pipe(Layer.provide(platformWithLogging));
};

export const runMain = BunRuntime.runMain;
