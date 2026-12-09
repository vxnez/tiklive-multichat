import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import { HttpServer } from "effect/http/HttpServer";
import { createServer } from "node:http";
import { BoundedWebSocket } from "./boundedWebSocket.ts";
import * as Server from "../server.ts";

/** The server bound with Node's HTTP server. */
export const layer = (
  options: Server.ServerOptions & Pick<NodeHttpServer.Options, "gracefulShutdownTimeout"> = {},
) => {
  const platformLayer = NodeHttpServer.layer(() => createServer(), {
    port: options.port ?? 8080,
    host: options.host ?? "127.0.0.1",
    ...(options.gracefulShutdownTimeout !== undefined
      ? { gracefulShutdownTimeout: options.gracefulShutdownTimeout }
      : {}),
    websocket: { maxPayload: 64 * 1024, WebSocket: BoundedWebSocket },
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

export const runMain = NodeRuntime.runMain;
