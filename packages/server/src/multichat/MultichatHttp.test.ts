/**
 * Integration tests for the additive multichat HTTP + WebSocket surface.
 * Each test starts a real server on an ephemeral 127.0.0.1 port with fake
 * TikTok connectivity, then drives it with fetch and the global WebSocket.
 */
import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServer from "effect/http/HttpServer";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { createServer, type Server as HttpNodeServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeTikTokWebLayer, fakeWebSocketLayer, chatFrame } from "@tiklive/core/testing";
import { decodeZip, encodeZip } from "./backup.ts";
import * as Server from "../server.ts";
import type { ServerOptions } from "../server.ts";

const fakeTikTok = () => Layer.mergeAll(fakeTikTokWebLayer({ live: true }), fakeWebSocketLayer().layer);

interface Base {
  readonly http: string;
  readonly ws: string;
  readonly port: number;
}

const serverLayer = (httpServer: HttpNodeServer, options: ServerOptions = {}) =>
  Server.layer({ tiktok: fakeTikTok(), serverVersion: "test", ...options }).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => httpServer, {
        port: 0,
        host: "127.0.0.1",
        websocket: { maxPayload: 64 * 1024 },
      }),
    ),
  );

/** Runs `body` against a freshly started server; the server stops when the body finishes. */
const serve = (options: ServerOptions, body: (base: Base) => Promise<void>) => {
  const httpServer = createServer();
  return Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(serverLayer(httpServer, options));
      // Keep-alive connections left open by fetch would otherwise make shutdown wait.
      yield* Effect.addFinalizer(() => Effect.sync(() => httpServer.closeAllConnections()));
      const { address } = Context.get(ctx, HttpServer.HttpServer);
      const port = "port" in address ? address.port : 0;
      yield* Effect.promise(() =>
        body({ http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}`, port }),
      );
    }),
  );
};

type Msg = Record<string, any>;

interface Client {
  readonly messages: Array<Msg>;
  readonly send: (message: unknown) => void;
  readonly waitFor: (predicate: (message: Msg) => boolean, label: string) => Promise<Msg>;
  readonly close: () => void;
}

/** Opens a WebSocket. Resolves to "rejected" if the handshake fails. */
const openSocket = (url: string) =>
  new Promise<Client | "rejected">((resolve) => {
    const ws = new WebSocket(url);
    const messages: Array<Msg> = [];
    const waiters: Array<{ predicate: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as Msg;
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    };
    const client: Client = {
      messages,
      send: (message) => ws.send(typeof message === "string" ? message : JSON.stringify(message)),
      waitFor: (predicate, label) =>
        new Promise<Msg>((resolveWait, rejectWait) => {
          const existing = messages.find(predicate);
          if (existing) return resolveWait(existing);
          const timer = setTimeout(() => rejectWait(new Error(`timed out waiting for ${label}`)), 3000);
          waiters.push({
            predicate,
            resolve: (m) => {
              clearTimeout(timer);
              resolveWait(m);
            },
          });
        }),
      close: () => ws.close(),
    };
    let opened = false;
    ws.onopen = () => {
      opened = true;
      resolve(client);
    };
    ws.onerror = () => {
      if (!opened) resolve("rejected");
    };
    ws.onclose = () => {
      if (!opened) resolve("rejected");
    };
  });

const connect = async (url: string, open: Array<Client>) => {
  const client = await openSocket(url);
  if (client === "rejected") throw new Error(`WebSocket failed to open: ${url}`);
  open.push(client);
  return client;
};

const closeAll = (clients: Array<Client>) => {
  for (const client of clients) client.close();
};

const put = (base: Base, path: string, body: unknown) =>
  fetch(base.http + path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const json = async (response: Response): Promise<Msg> => (await response.json()) as Msg;

const chatSettings = {
  historyLimit: 250,
  autoScroll: false,
  showJoins: false,
  showViewerCounts: true,
  timestamps: false,
  compact: true,
};

const directories: Array<string> = [];
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "tiklive-multichat-http-"));
  directories.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});

describe("multichat status and settings", () => {
  it.live("serves the combined status and persists chat settings with validation", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const status = await json(await fetch(`${base.http}/api/multichat/status`));
      expect(status.tiktok.state).toBe("disconnected");
      expect(status.twitch.state).toBe("disconnected");
      expect(status.obs.state).toBe("disconnected");
      expect(Array.isArray(status.obs.scenes)).toBe(true);
      expect(typeof status.serverTime).toBe("number");

      const defaults = await json(await fetch(`${base.http}/api/multichat/settings`));
      expect(defaults.chat.historyLimit).toBe(1000);
      expect(defaults.chat.autoScroll).toBe(true);
      expect(defaults.obs.url).toBe("ws://127.0.0.1:4455");

      const saved = await put(base, "/api/multichat/settings/chat", chatSettings);
      expect(saved.status).toBe(200);
      expect((await json(saved)).chat).toEqual(chatSettings);

      const reloaded = await json(await fetch(`${base.http}/api/multichat/settings`));
      expect(reloaded.chat).toEqual(chatSettings);

      const invalid = await put(base, "/api/multichat/settings/chat", {
        ...chatSettings,
        historyLimit: 0,
      });
      expect(invalid.status).toBe(400);
      expect(await json(invalid)).toEqual({ error: "Invalid chat settings" });

      const invalidObs = await put(base, "/api/multichat/settings/obs", {
        enabled: true,
        url: "not-a-websocket-url",
        autoConnect: false,
        clearPassword: false,
      });
      expect(invalidObs.status).toBe(400);
      expect(await json(invalidObs)).toEqual({ error: "Invalid OBS settings" });
    }),
  );

  it.live("validates Twitch settings and reports send errors when Twitch is disabled", () =>
    serve({}, async (base) => {
      const invalid = await put(base, "/api/multichat/settings/twitch", {
        clientId: "x".repeat(65),
        channel: "",
        enabled: true,
        autoConnect: false,
      });
      expect(invalid.status).toBe(400);
      expect(await json(invalid)).toEqual({ error: "Invalid Twitch settings" });

      const saved = await put(base, "/api/multichat/settings/twitch", {
        clientId: "",
        channel: "",
        enabled: true,
        autoConnect: false,
      });
      expect(saved.status).toBe(200);

      const send = await fetch(`${base.http}/api/multichat/twitch/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hola" }),
      });
      expect(send.status).toBe(200);
      expect(await json(send)).toEqual({
        ok: false,
        error: "Conecta Twitch antes de enviar mensajes.",
      });

      const empty = await fetch(`${base.http}/api/multichat/twitch/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "" }),
      });
      expect(empty.status).toBe(400);
      expect(await json(empty)).toEqual({ error: "The message must contain 1 to 500 characters" });

      const auth = await fetch(`${base.http}/api/multichat/twitch/auth`, { method: "POST" });
      expect(auth.status).toBe(400);
      expect(await json(auth)).toEqual({ error: "Configura primero el Client ID de Twitch" });
    }),
  );

  it.live("reports OBS disconnected errors and history limits", () =>
    serve({}, async (base) => {
      const scenes = await fetch(`${base.http}/api/multichat/obs/scenes`);
      expect(scenes.status).toBe(400);
      expect(await json(scenes)).toEqual({ error: "OBS está desconectado" });

      const scene = await fetch(`${base.http}/api/multichat/obs/scenes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scene: "Starting soon" }),
      });
      expect(scene.status).toBe(400);
      expect(await json(scene)).toEqual({ error: "OBS está desconectado" });

      const invalidScene = await fetch(`${base.http}/api/multichat/obs/scenes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scene: 42 }),
      });
      expect(invalidScene.status).toBe(400);
      expect(await json(invalidScene)).toEqual({ error: 'Body must be {"scene":"<name>"}' });

      const history = await json(await fetch(`${base.http}/api/multichat/history?limit=25`));
      expect(Array.isArray(history.events)).toBe(true);
      expect(history.status.twitch.state).toBe("disconnected");

      expect((await fetch(`${base.http}/api/multichat/history?limit=0`)).status).toBe(400);
      expect((await fetch(`${base.http}/api/multichat/history?limit=oops`)).status).toBe(400);
    }),
  );
});

describe("unified rules API", () => {
  it.live("saves rules, rejects stale revisions and duplicate ids", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const initial = await json(await fetch(`${base.http}/api/multichat/rules`));
      expect(initial).toEqual({ revision: 0, rules: [] });

      const rule = {
        id: "twitch-follow",
        name: "Twitch follow",
        enabled: true,
        platforms: ["twitch"],
        trigger: { types: ["follow"] },
        steps: [{ kind: "speak", text: "Gracias por seguir" }],
      };
      const saved = await put(base, "/api/multichat/rules", { revision: 0, rules: [rule] });
      expect(saved.status).toBe(200);
      const savedBody = await json(saved);
      expect(savedBody.revision).toBe(1);
      expect(savedBody.rules).toHaveLength(1);
      expect(savedBody.rules[0].id).toBe("twitch-follow");

      const stale = await put(base, "/api/multichat/rules", { revision: 0, rules: [rule] });
      expect(stale.status).toBe(409);
      expect(await json(stale)).toEqual({ error: "Rules changed elsewhere.", revision: 1 });

      const duplicate = await put(base, "/api/multichat/rules", {
        revision: 1,
        rules: [rule, rule],
      });
      expect(duplicate.status).toBe(400);
      expect(await json(duplicate)).toEqual({ error: "Duplicate rule id: twitch-follow" });

      const malformed = await put(base, "/api/multichat/rules", {
        revision: 1,
        rules: [{ ...rule, id: "bad id" }],
      });
      expect(malformed.status).toBe(400);
    }),
  );
});

describe("event catalog", () => {
  it.live("serves events, parameter metadata and amount labels from one source", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const response = await fetch(`${base.http}/api/multichat/event-catalog`);
      expect(response.status).toBe(200);
      const catalog = await json(response);
      expect(catalog.version).toBe(1);
      expect(catalog.events).toHaveLength(16);

      const shared = catalog.events
        .filter((event: Msg) => event.compatibility === "shared")
        .map((event: Msg) => event.id);
      expect(shared.sort()).toEqual(["chat", "chatDelete", "follow", "gift"]);

      const gift = catalog.events.find((event: Msg) => event.id === "gift");
      expect(gift.compatibility).toBe("shared");
      expect(gift.supportedPlatforms).toEqual(["tiktok", "kick", "youtube"]);
      expect(gift.parameters).toContain("giftName");
      expect(gift.parameters).toContain("minCount");

      const chat = catalog.events.find((event: Msg) => event.id === "chat");
      expect(chat.supportedPlatforms).toEqual(["tiktok", "twitch", "kick", "youtube"]);

      const subscribe = catalog.events.find((event: Msg) => event.id === "subscribe");
      expect(subscribe.compatibility).toBe("both-specific");
      expect(subscribe.supportedPlatforms).toEqual(["tiktok", "twitch", "kick", "youtube"]);

      expect(catalog.parameters.minAmount).toMatchObject({ type: "number" });
      expect(catalog.parameters.giftName).toMatchObject({ type: "text" });
      expect(catalog.amountLabels.gift.unit).toBe("diamantes de TikTok");
      expect(catalog.amountLabels.viewers.unit).toBe("espectadores");
    }),
  );
});

const simulate = (base: Base, body: unknown) =>
  fetch(`${base.http}/api/multichat/simulate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("unified rule migration", () => {
  it.live("pins legacy empty-platform rules to their platform and bumps the revision", () => {
    const dir = dataDir();
    mkdirSync(join(dir, "multichat"), { recursive: true });
    writeFileSync(
      join(dir, "multichat", "rules.json"),
      JSON.stringify({
        revision: 4,
        rules: [
          {
            id: "legacy-gift",
            name: "Regalo antiguo",
            enabled: true,
            platforms: [],
            trigger: { types: ["gift"] },
            steps: [{ kind: "speak", text: "Regalo" }],
          },
          {
            id: "legacy-subscribe",
            name: "Suscripción antigua",
            enabled: true,
            platforms: [],
            trigger: { types: ["subscribe"] },
            steps: [{ kind: "speak", text: "Suscripción" }],
          },
          {
            id: "legacy-chat",
            name: "Chat antiguo",
            enabled: true,
            platforms: [],
            trigger: { types: ["chat"] },
            steps: [{ kind: "speak", text: "Chat" }],
          },
        ],
      }),
    );
    return serve({ dataDir: dir }, async (base) => {
      const rules = await json(await fetch(`${base.http}/api/multichat/rules`));
      expect(rules.revision).toBe(5);
      expect(rules.rules.find((rule: Msg) => rule.id === "legacy-gift").platforms).toEqual([]);
      expect(rules.rules.find((rule: Msg) => rule.id === "legacy-subscribe").platforms).toEqual(["twitch"]);
      expect(rules.rules.find((rule: Msg) => rule.id === "legacy-chat").platforms).toEqual([]);
    });
  });

  it.live("never runs a both-specific rule on both platforms without an explicit platform", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const subscribeRule = {
        id: "ambiguous-subscribe",
        name: "Suscripción ambigua",
        enabled: true,
        platforms: [],
        trigger: { types: ["subscribe"] },
        steps: [{ kind: "speak", text: "Suscripción" }],
      };
      expect((await put(base, "/api/multichat/rules", { revision: 0, rules: [subscribeRule] })).status).toBe(
        200,
      );

      const tiktok = await json(await simulate(base, { platform: "tiktok", type: "subscribe" }));
      const twitch = await json(await simulate(base, { platform: "twitch", type: "subscribe" }));
      expect(tiktok.matched).toBe(0);
      expect(twitch.matched).toBe(0);

      const explicit = { ...subscribeRule, platforms: ["twitch"] };
      expect((await put(base, "/api/multichat/rules", { revision: 1, rules: [explicit] })).status).toBe(200);
      const twitchMatch = await json(await simulate(base, { platform: "twitch", type: "subscribe" }));
      expect(twitchMatch.matched).toBe(1);
      expect(twitchMatch.actions[0].ruleId).toBe("ambiguous-subscribe");
    }),
  );
});

describe("local event simulator", () => {
  it.live("evaluates rules and keeps simulated events out of real history", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const rule = {
        id: "simulate-follow",
        name: "Saludo de follow",
        enabled: true,
        platforms: ["twitch"],
        trigger: { types: ["follow"] },
        steps: [{ kind: "speak", text: "Gracias {nickname}" }],
      };
      const saved = await put(base, "/api/multichat/rules", { revision: 0, rules: [rule] });
      expect(saved.status).toBe(200);

      const follow = await simulate(base, {
        platform: "twitch",
        type: "follow",
        displayName: "Prueba",
        live: false,
      });
      expect(follow.status).toBe(200);
      const result = await json(follow);
      expect(result.event.simulated).toBe(true);
      expect(result.event.platform).toBe("twitch");
      expect(result.matched).toBe(1);
      expect(result.actions[0].ruleId).toBe("simulate-follow");
      expect(result.actions[0].steps[0].text).toBe("Gracias Prueba");

      const tiktok = await simulate(base, {
        platform: "tiktok",
        type: "chat",
        username: "prueba",
        message: "Hola desde TikTok",
        live: false,
      });
      expect(tiktok.status).toBe(200);
      const tiktokResult = await json(tiktok);
      expect(tiktokResult.event.simulated).toBe(true);
      expect(tiktokResult.event.message.text).toBe("Hola desde TikTok");
      expect(tiktokResult.actions).toEqual([]);

      const history = await json(await fetch(`${base.http}/api/multichat/history`));
      expect(history.events).toEqual([]);

      const invalid = await simulate(base, { platform: "twitch", type: "not-an-event" });
      expect(invalid.status).toBe(400);
      expect(await json(invalid)).toEqual({ error: "Body must be a valid simulated event" });
    }),
  );
  it.live("sanitizes only the nickname spoken by TTS", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const rule = {
        id: "tts-nickname",
        name: "TTS nickname",
        enabled: true,
        platforms: ["twitch"],
        trigger: { types: ["follow"] },
        steps: [
          { kind: "speak", text: "{nickname} dice: {comment}" },
          { kind: "media", url: "/media/x.png", text: "{nickname}" },
        ],
      };
      expect((await put(base, "/api/multichat/rules", { revision: 0, rules: [rule] })).status).toBe(200);

      const result = await json(
        await simulate(base, {
          platform: "twitch",
          type: "follow",
          username: "a_na",
          displayName: "★A_na🔥★",
        }),
      );
      expect(result.actions[0].steps[0].text).toBe("Ana dice:");
      expect(result.actions[0].steps[1].text).toBe("★A_na🔥★");
    }),
  );
  it.live("prepends the optional intro sound before rule steps", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const rule = {
        id: "intro-sound",
        name: "Intro",
        enabled: true,
        platforms: ["twitch"],
        trigger: { types: ["follow"] },
        introSound: { kind: "sound", url: "/media/intro.mp3", volume: 0.5 },
        steps: [{ kind: "speak", text: "Hola {nickname}" }],
      };
      expect((await put(base, "/api/multichat/rules", { revision: 0, rules: [rule] })).status).toBe(200);

      const follow = await simulate(base, {
        platform: "twitch",
        type: "follow",
        displayName: "Prueba",
      });
      expect(follow.status).toBe(200);
      const result = await json(follow);
      expect(result.matched).toBe(1);
      expect(result.actions[0].steps).toHaveLength(2);
      expect(result.actions[0].steps[0]).toEqual({
        kind: "sound",
        url: "/media/intro.mp3",
        volume: 0.5,
        intro: true,
      });
      expect(result.actions[0].steps[1]).toMatchObject({ kind: "speak", text: "Hola Prueba" });
    }),
  );
  it.live("applies gift filters on TikTok and shared chat rules on both platforms", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const giftRule = {
        id: "tiktok-gift-filter",
        name: "Regalo filtrado",
        enabled: true,
        platforms: ["tiktok"],
        trigger: {
          types: ["gift"],
          giftName: "rosa",
          minCount: 2,
          maxCount: 5,
          minAmount: 100,
          maxAmount: 500,
          username: "@fan",
        },
        steps: [{ kind: "speak", text: "{nickname} envió {count} {giftName}" }],
      };
      const sharedRule = {
        id: "shared-chat",
        name: "Chat compartido",
        enabled: true,
        platforms: [],
        trigger: { types: ["chat"], keyword: "hola" },
        steps: [{ kind: "speak", text: "Hola {nickname}" }],
      };
      const kickGiftRule = {
        id: "kick-gift",
        name: "Regalo de Kick",
        enabled: true,
        platforms: ["kick", "youtube"],
        trigger: { types: ["gift"], giftName: "rosa", minCount: 2 },
        steps: [{ kind: "speak", text: "{nickname} envió {count} {giftName}" }],
      };
      const saved = await put(base, "/api/multichat/rules", {
        revision: 0,
        rules: [giftRule, sharedRule, kickGiftRule],
      });
      expect(saved.status).toBe(200);

      const gift = await simulate(base, {
        platform: "tiktok",
        type: "gift",
        username: "fan",
        displayName: "Fan",
        giftName: "Rosa",
        giftCount: 3,
        giftCoins: 50,
      });
      const giftResult = await json(gift);
      expect(giftResult.matched).toBe(1);
      expect(giftResult.actions[0].ruleId).toBe("tiktok-gift-filter");
      expect(giftResult.actions[0].steps[0].text).toBe("Fan envió 3 Rosa");

      const cheapGift = await json(
        await simulate(base, {
          platform: "tiktok",
          type: "gift",
          username: "fan",
          displayName: "Fan",
          giftName: "Rosa",
          giftCount: 3,
          giftCoins: 10,
        }),
      );
      expect(cheapGift.matched).toBe(0);

      const wrongGift = await json(
        await simulate(base, {
          platform: "tiktok",
          type: "gift",
          username: "fan",
          displayName: "Fan",
          giftName: "León",
          giftCount: 3,
          giftCoins: 50,
        }),
      );
      expect(wrongGift.matched).toBe(0);

      const wrongPlatform = await json(
        await simulate(base, {
          platform: "twitch",
          type: "gift",
          username: "fan",
          displayName: "Fan",
          giftName: "Rosa",
          giftCount: 3,
          giftCoins: 50,
        }),
      );
      expect(wrongPlatform.matched).toBe(0);

      const tiktokChat = await json(
        await simulate(base, { platform: "tiktok", type: "chat", username: "fan", message: "Hola TikTok" }),
      );
      expect(tiktokChat.matched).toBe(1);
      expect(tiktokChat.actions[0].ruleId).toBe("shared-chat");

      const twitchChat = await json(
        await simulate(base, { platform: "twitch", type: "chat", username: "fan", message: "hola Twitch" }),
      );
      expect(twitchChat.matched).toBe(1);
      expect(twitchChat.actions[0].ruleId).toBe("shared-chat");

      for (const platform of ["kick", "youtube"] as const) {
        const chat = await json(
          await simulate(base, {
            platform,
            type: "chat",
            username: "fan",
            message: "hola desde " + platform,
          }),
        );
        expect(chat.matched).toBe(1);
        expect(chat.actions[0].ruleId).toBe("shared-chat");

        // "Rose" arrives in English from the connector and is localized before rules run.
        const gift = await json(
          await simulate(base, {
            platform,
            type: "gift",
            username: "fan",
            displayName: "Fan",
            giftName: "Rose",
            giftCount: 3,
            giftCoins: 50,
          }),
        );
        expect(gift.event.gift.name).toBe("Rosa");
        expect(gift.matched).toBe(1);
        expect(gift.actions[0].ruleId).toBe("kick-gift");
        expect(gift.actions[0].steps[0].text).toBe("Fan envió 3 Rosa");
      }
    }),
  );

  it.live("live simulations run the full pipeline: rules, WebSocket, history and points", () => {
    const dir = dataDir();
    mkdirSync(join(dir, "multichat"), { recursive: true });
    writeFileSync(
      join(dir, "multichat", "settings.json"),
      JSON.stringify({ version: 1, tiktok: { username: "canal_test" } }),
    );
    return serve({ dataDir: dir }, async (base) => {
      const rule = {
        id: "live-gift",
        name: "Gracias por el regalo",
        enabled: true,
        platforms: ["kick"],
        trigger: { types: ["gift"] },
        steps: [
          { kind: "sound", url: "/media/fanfarra.mp3", volume: 0.8 },
          { kind: "speak", text: "Gracias {nickname}" },
        ],
      };
      expect((await put(base, "/api/multichat/rules", { revision: 0, rules: [rule] })).status).toBe(200);

      const open: Array<Client> = [];
      try {
        const client = await connect(`${base.ws}/ws/multichat?subscribe=1&replay=0`, open);
        const result = await json(
          await simulate(base, {
            platform: "kick",
            type: "gift",
            username: "regalon",
            displayName: "Regalón",
            giftName: "Rosa",
            giftCount: 3,
            giftCoins: 50,
            live: true,
          }),
        );
        expect(result.matched).toBe(1);
        expect(result.actions[0].ruleId).toBe("live-gift");
        expect(result.event.simulated).toBe(true);

        await client.waitFor(
          (m) =>
            m.type === "events" &&
            Array.isArray(m.events) &&
            m.events.some((event: Msg) => event.id === result.event.id),
          "simulated event broadcast over /ws/multichat",
        );
        await client.waitFor(
          (m) => m.type === "action" && m.ruleId === "live-gift",
          "rule action broadcast over /ws/multichat",
        );

        await waitUntil("history contains the simulated event", async () => {
          const history = await json(await fetch(`${base.http}/api/multichat/history?limit=100`));
          return history.events.some(
            (event: Msg) => event.id === result.event.id && event.simulated === true,
          );
        });

        // Rosa x3 a 50 coins = 150 coins; perCoin 10 → 1500 puntos para @regalon.
        await waitUntil("points recorded from the live simulated gift", async () => {
          const board = await json(await fetch(`${base.http}/api/sessions/canal_test/points?platform=kick`));
          return board.viewers.some((viewer: Msg) => viewer.uniqueId === "regalon" && viewer.points === 1500);
        });
      } finally {
        closeAll(open);
      }
    });
  });

  it.live("live chat votes reach the active poll", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const created = await fetch(`${base.http}/api/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          question: "¿Qué juego jugamos?",
          options: [{ label: "Valorant" }, { label: "Minecraft" }],
        }),
      });
      expect(created.status).toBe(200);

      const result = await json(
        await simulate(base, {
          platform: "twitch",
          type: "chat",
          username: "votante",
          displayName: "Votante",
          message: "1",
          live: true,
        }),
      );
      expect(result.event.simulated).toBe(true);

      await waitUntil("the simulated chat becomes a poll vote", async () => {
        const poll = await json(await fetch(`${base.http}/api/poll`));
        return (
          poll.poll !== null &&
          poll.poll.totalVotes === 1 &&
          poll.poll.options.some((option: Msg) => option.key === "1" && option.votes === 1)
        );
      });
    }),
  );
});

describe("multichat WebSocket", () => {
  it.live("sends hello plus a replay snapshot, then live status after a subscribe message", () =>
    serve({}, async (base) => {
      const open: Array<Client> = [];
      try {
        const replay = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
        const hello = await replay.waitFor((m) => m.type === "hello", "hello");
        expect(hello.protocolVersion).toBe(1);
        expect(hello.serverVersion).toBe("test");
        const snapshot = await replay.waitFor((m) => m.type === "snapshot", "snapshot");
        expect(Array.isArray(snapshot.events)).toBe(true);
        expect(snapshot.status.tiktok.state).toBe("disconnected");

        const live = await connect(`${base.ws}/ws/multichat`, open);
        await live.waitFor((m) => m.type === "hello", "hello");
        live.send({ action: "subscribe", types: ["chat"], platforms: ["twitch"], replay: false });
        const status = await live.waitFor((m) => m.type === "status", "status");
        expect(status.status.twitch.state).toBe("disconnected");

        live.send({ action: "nope" });
        const error = await live.waitFor((m) => m.type === "error", "error");
        expect(error.code).toBe("invalid_message");

        live.send({ action: "unsubscribe" });
      } finally {
        closeAll(open);
      }
    }),
  );

  it.live("requires the token on the multichat WebSocket", () =>
    serve({ token: "s3cret" }, async (base) => {
      const open: Array<Client> = [];
      try {
        expect(await openSocket(`${base.ws}/ws/multichat?subscribe=1`)).toBe("rejected");
        expect(await openSocket(`${base.ws}/ws/multichat?subscribe=1&token=wrong`)).toBe("rejected");
        const client = await connect(`${base.ws}/ws/multichat?subscribe=1&token=s3cret`, open);
        const hello = await client.waitFor((m) => m.type === "hello", "hello");
        expect(hello.type).toBe("hello");
        const snapshot = await client.waitFor((m) => m.type === "snapshot", "snapshot");
        expect(Array.isArray(snapshot.events)).toBe(true);
      } finally {
        closeAll(open);
      }
    }),
  );
});

describe("overlay alert control", () => {
  const control = (base: Base, body: unknown, query = "") =>
    fetch(`${base.http}/api/overlays/alerts/control${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it.live("broadcasts skip and clear to every socket, subscribed or not", () =>
    serve({}, async (base) => {
      const open: Array<Client> = [];
      try {
        // An OBS browser source only opens the socket; it never subscribes.
        const plain = await connect(`${base.ws}/ws/multichat`, open);
        await plain.waitFor((m) => m.type === "hello", "hello (plain)");
        const subscribed = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
        await subscribed.waitFor((m) => m.type === "snapshot", "snapshot");

        const skip = await control(base, { action: "skip" });
        expect(skip.status).toBe(200);
        expect(await json(skip)).toEqual({ ok: true, action: "skip" });
        const onPlain = await plain.waitFor((m) => m.type === "overlay.control", "overlay.control (plain)");
        expect(onPlain.target).toBe("alerts");
        expect(onPlain.action).toBe("skip");
        await subscribed.waitFor(
          (m) => m.type === "overlay.control" && m.action === "skip",
          "overlay.control (subscribed)",
        );

        const clear = await control(base, { action: "clear" });
        expect(clear.status).toBe(200);
        await plain.waitFor((m) => m.type === "overlay.control" && m.action === "clear", "clear");
      } finally {
        closeAll(open);
      }
    }),
  );

  it.live("validates the body and method", () =>
    serve({}, async (base) => {
      const badAction = await control(base, { action: "nope" });
      expect(badAction.status).toBe(400);
      expect(await json(badAction)).toEqual({ error: 'Body must be { action: "skip" | "clear" }' });

      const empty = await control(base, {});
      expect(empty.status).toBe(400);

      const wrongType = await fetch(`${base.http}/api/overlays/alerts/control`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "skip",
      });
      expect(wrongType.status).toBe(415);

      const notJson = await fetch(`${base.http}/api/overlays/alerts/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "skip",
      });
      expect(notJson.status).toBe(400);
      expect(await json(notJson)).toEqual({ error: "Body must be JSON" });

      const wrongMethod = await fetch(`${base.http}/api/overlays/alerts/control`);
      expect(wrongMethod.status).toBe(405);
    }),
  );

  it.live("requires the token on both the endpoint and the control socket", () =>
    serve({ token: "s3cret" }, async (base) => {
      const open: Array<Client> = [];
      try {
        expect((await control(base, { action: "skip" })).status).toBe(401);
        const client = await connect(`${base.ws}/ws/multichat?token=s3cret`, open);
        await client.waitFor((m) => m.type === "hello", "hello");

        const ok = await control(base, { action: "clear" }, "?token=s3cret");
        expect(ok.status).toBe(200);
        await client.waitFor(
          (m) => m.type === "overlay.control" && m.action === "clear",
          "authenticated control",
        );
      } finally {
        closeAll(open);
      }
    }),
  );
});

// ---- Fase A: comandos de chat, roles, contadores persistentes y acciones OBS ----

/** Polls a real-time condition; the fake clocks aren't used in these integration tests. */
const waitUntil = async (
  label: string,
  predicate: () => boolean | Promise<boolean>,
  ms = 4000,
): Promise<void> => {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** A minimal OBS WebSocket v5 server: identifies, answers every request with success. */
class FakeObsSocket {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];
  constructor() {
    // A real OBS server greets the client with Hello (op 0) as soon as it opens.
    queueMicrotask(() => {
      this.onopen?.({});
      this.#later({ op: 0, d: { obsWebSocketVersion: "ObsWebSocket/5.0.1", rpcVersion: 1 } });
    });
  }
  send(data: string): void {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    if (message.op === 1) {
      this.#later({ op: 2, d: { negotiatedRpcVersion: 1 } });
      return;
    }
    if (message.op !== 6) return;
    const d = message.d as { requestId: string; requestType: string; requestData?: Record<string, unknown> };
    const responseData =
      d.requestType === "GetSceneList"
        ? { currentProgramSceneName: "Live", scenes: [{ sceneName: "Live" }, { sceneName: "Jugando" }] }
        : d.requestType === "GetSceneItemList"
          ? { sceneItems: [{ sceneItemId: 7, inputName: "Webcam", sceneItemEnabled: true }] }
          : {};
    this.#later({
      op: 7,
      d: {
        requestId: d.requestId,
        requestType: d.requestType,
        requestStatus: { result: true, code: 100 },
        responseData,
      },
    });
  }
  close(): void {
    this.readyState = 3;
  }
  #later(message: unknown): void {
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(message) }));
  }
  requestTypes(): Array<string> {
    return this.sent
      .filter((message) => message.op === 6)
      .map((message) => (message.d as { requestType: string }).requestType);
  }
  requestData(requestType: string): Record<string, unknown> | undefined {
    const found = this.sent
      .filter((message) => message.op === 6)
      .map((message) => message.d as { requestType: string; requestData?: Record<string, unknown> })
      .find((d) => d.requestType === requestType);
    return found?.requestData;
  }
}

const misilesRule = {
  id: "misiles",
  name: "Lanza misiles",
  enabled: true,
  platforms: ["tiktok", "twitch"],
  trigger: { types: ["chat"], command: "!misil" },
  steps: [
    { kind: "counter", op: "increment", key: "misiles" },
    { kind: "speak", text: "{nickname} lanzó {arg1} (conteo {count:misiles})" },
    { kind: "obs", action: "set_scene", sceneName: "Jugando" },
    { kind: "obs", action: "toggle_source", sourceName: "Webcam" },
  ],
};

describe("Fase A rules API", () => {
  it.live("accepts command triggers, roles, counter and OBS steps; rejects malformed ones", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const saved = await put(base, "/api/multichat/rules", {
        revision: 0,
        rules: [
          { ...misilesRule, allowedRoles: ["moderator", "broadcaster"], cooldown: 60, userCooldown: 5 },
        ],
      });
      expect(saved.status).toBe(200);
      const body = await json(saved);
      expect(body.rules[0].trigger.command).toBe("!misil");
      expect(body.rules[0].allowedRoles).toEqual(["moderator", "broadcaster"]);
      expect(body.rules[0].steps.map((step: Msg) => step.kind)).toEqual(["counter", "speak", "obs", "obs"]);

      const noScene = await put(base, "/api/multichat/rules", {
        revision: 1,
        rules: [{ ...misilesRule, steps: [{ kind: "obs", action: "set_scene" }] }],
      });
      expect(noScene.status).toBe(400);

      const badKey = await put(base, "/api/multichat/rules", {
        revision: 1,
        rules: [{ ...misilesRule, steps: [{ kind: "counter", op: "increment", key: "con espacio" }] }],
      });
      expect(badKey.status).toBe(400);

      const badRole = await put(base, "/api/multichat/rules", {
        revision: 1,
        rules: [{ ...misilesRule, allowedRoles: ["superuser"] }],
      });
      expect(badRole.status).toBe(400);

      // The editor preview returns every step kind; the player only sees the renderable ones.
      const preview = await json(
        await simulate(base, {
          platform: "tiktok",
          type: "chat",
          username: "fan",
          displayName: "Fan",
          message: "!misil topo",
          isModerator: true,
          live: false,
        }),
      );
      expect(preview.matched).toBe(1);
      expect(preview.actions[0].steps.map((step: Msg) => step.kind)).toEqual([
        "counter",
        "speak",
        "obs",
        "obs",
      ]);
      expect(preview.actions[0].steps[2]).toMatchObject({ action: "set_scene", sceneName: "Jugando" });
    }),
  );

  it.live("simulates commands with {args}, roles gates matches, and simulations never persist", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const speakOnly = {
        ...misilesRule,
        trigger: { types: ["chat"], command: "play" },
        allowedRoles: ["moderator"],
        steps: [
          { kind: "counter", op: "increment", key: "plays" },
          { kind: "speak", text: "{nickname} pidió {args} — #{count:plays} arg2={arg2}" },
        ],
      };
      expect((await put(base, "/api/multichat/rules", { revision: 0, rules: [speakOnly] })).status).toBe(200);

      const notMod = await json(
        await simulate(base, {
          platform: "twitch",
          type: "chat",
          username: "fan",
          displayName: "Fan",
          message: "!play topo rojo",
          live: false,
        }),
      );
      expect(notMod.matched).toBe(0);

      // The command matches with or without "!", case-insensitively, on the first token only.
      const mod = await json(
        await simulate(base, {
          platform: "twitch",
          type: "chat",
          username: "fan",
          displayName: "Fan",
          message: "PLAY topo rojo",
          isModerator: true,
          live: false,
        }),
      );
      expect(mod.matched).toBe(1);
      expect(mod.actions[0].steps.map((step: Msg) => step.kind)).toEqual(["counter", "speak"]);
      expect(mod.actions[0].steps[1].text).toBe("Fan pidió topo rojo — #1 arg2=rojo");

      const wrongWord = await json(
        await simulate(base, {
          platform: "twitch",
          type: "chat",
          username: "fan",
          displayName: "Fan",
          message: "ve play topo",
          isModerator: true,
          live: false,
        }),
      );
      expect(wrongWord.matched).toBe(0);

      // Simulations preview counters on a scratch copy: nothing reached the store or the disk.
      const counters = await json(await fetch(`${base.http}/api/multichat/counters`));
      expect(counters.counters).toEqual({});
    }),
  );

  it.live("gates by follower and broadcaster roles", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const followerRule = {
        id: "saludo",
        name: "Saludo",
        enabled: true,
        platforms: ["twitch"],
        trigger: { types: ["chat"], command: "hi" },
        allowedRoles: ["follower"],
        steps: [{ kind: "speak", text: "hola" }],
      };
      const casterRule = { ...followerRule, id: "caster", allowedRoles: ["broadcaster"] };
      expect(
        (await put(base, "/api/multichat/rules", { revision: 0, rules: [followerRule, casterRule] })).status,
      ).toBe(200);

      const plain = await json(
        await simulate(base, { platform: "twitch", type: "chat", username: "fan", message: "!hi" }),
      );
      expect(plain.matched).toBe(0);

      const follower = await json(
        await simulate(base, {
          platform: "twitch",
          type: "chat",
          username: "fan",
          message: "!hi",
          isFollower: true,
        }),
      );
      expect(follower.matched).toBe(1);
      expect(follower.actions[0].ruleId).toBe("saludo");

      const caster = await json(
        await simulate(base, {
          platform: "twitch",
          type: "chat",
          username: "fan",
          message: "!hi",
          isBroadcaster: true,
        }),
      );
      expect(caster.matched).toBe(1);
      expect(caster.actions[0].ruleId).toBe("caster");
    }),
  );

  it.live("real events apply counters and OBS actions; the store survives a restart", () =>
    Effect.gen(function* () {
      const dir = dataDir();
      const obsSockets: Array<FakeObsSocket> = [];
      const tiktokFake = fakeWebSocketLayer();
      yield* serve(
        {
          dataDir: dir,
          tiktok: Layer.mergeAll(fakeTikTokWebLayer({ live: true }), tiktokFake.layer),
          obsSocketFactory: () => {
            const socket = new FakeObsSocket();
            obsSockets.push(socket);
            return socket;
          },
        },
        async (base) => {
          expect(
            (await put(base, "/api/multichat/rules", { revision: 0, rules: [misilesRule] })).status,
          ).toBe(200);
          const settings = await put(base, "/api/multichat/settings/obs", {
            enabled: true,
            url: "ws://127.0.0.1:4455",
            autoConnect: true,
            clearPassword: false,
          });
          expect(settings.status).toBe(200);
          await waitUntil("obs socket", () => obsSockets.length > 0);
          await waitUntil("obs connected", () => obsSockets[0]!.requestTypes().includes("GetSceneList"));

          const open: Array<Client> = [];
          try {
            const player = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
            await player.waitFor((m) => m.type === "hello", "hello");

            const connected = await fetch(`${base.http}/api/multichat/tiktok`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ username: "fake" }),
            });
            expect(connected.status).toBe(200);
            await waitUntil("tiktok socket", () => tiktokFake.sockets.length > 0);

            tiktokFake.sockets[0]!.receive(chatFrame("1", "!misil topo", "9101", Date.now()));
            // The player sees the speak step only: counter and OBS steps run on the server.
            const action = await player.waitFor(
              (m) => m.type === "action" && m.ruleId === "misiles",
              "misiles action",
            );
            expect(action.steps.map((step: Msg) => step.kind)).toEqual(["speak"]);
            expect(action.steps[0].text).toBe("Viewer lanzó topo (conteo 1)");

            await waitUntil("counter persisted", async () => {
              const body = await json(await fetch(`${base.http}/api/multichat/counters`));
              return body.counters.misiles === 1;
            });
            await waitUntil("set scene sent", () =>
              obsSockets[0]!.requestTypes().includes("SetCurrentProgramScene"),
            );
            await waitUntil("toggle source sent", () =>
              obsSockets[0]!.requestTypes().includes("SetSceneItemEnabled"),
            );
            expect(obsSockets[0]!.requestData("SetCurrentProgramScene")).toEqual({
              sceneName: "Jugando",
            });
            expect(obsSockets[0]!.requestData("SetSceneItemEnabled")).toEqual({
              sceneName: "Live",
              sceneItemId: 7,
              sceneItemEnabled: false,
            });

            // OBS ran fine: no warning landed in the activity history.
            const history = await json(await fetch(`${base.http}/api/multichat/history?limit=50`));
            expect(
              history.events.some(
                (event: Msg) => event.type === "system" && event.originalType === "rule-warning",
              ),
            ).toBe(false);
          } finally {
            closeAll(open);
          }
        },
      );

      // A fresh server on the same data dir reads the persisted counter back from disk.
      yield* serve({ dataDir: dir }, async (base) => {
        const counters = await json(await fetch(`${base.http}/api/multichat/counters`));
        expect(counters.counters.misiles).toBe(1);
      });
    }),
  );

  it.live("a disconnected OBS warns in the activity log without breaking the action", () =>
    Effect.gen(function* () {
      const tiktokFake = fakeWebSocketLayer();
      yield* serve(
        { dataDir: dataDir(), tiktok: Layer.mergeAll(fakeTikTokWebLayer({ live: true }), tiktokFake.layer) },
        async (base) => {
          // OBS stays disabled in settings: the rule must still run, with a warning in history.
          expect(
            (await put(base, "/api/multichat/rules", { revision: 0, rules: [misilesRule] })).status,
          ).toBe(200);
          const open: Array<Client> = [];
          try {
            const player = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
            await player.waitFor((m) => m.type === "hello", "hello");
            expect(
              (
                await fetch(`${base.http}/api/multichat/tiktok`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ username: "fake" }),
                })
              ).status,
            ).toBe(200);
            await waitUntil("tiktok socket", () => tiktokFake.sockets.length > 0);
            tiktokFake.sockets[0]!.receive(chatFrame("1", "!misil topo", "9102", Date.now()));

            const action = await player.waitFor(
              (m) => m.type === "action" && m.ruleId === "misiles",
              "misiles action with OBS offline",
            );
            expect(action.steps.map((step: Msg) => step.kind)).toEqual(["speak"]);

            await waitUntil("warning logged", async () => {
              const history = await json(await fetch(`${base.http}/api/multichat/history?limit=50`));
              return history.events.some(
                (event: Msg) =>
                  event.type === "system" &&
                  event.originalType === "rule-warning" &&
                  String(event.text).includes("OBS desconectado"),
              );
            });
          } finally {
            closeAll(open);
          }
        },
      );
    }),
  );

  it.live("tts settings merge defaults on disk and control endpoints answer with the queue state", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const fresh = await json(await fetch(`${base.http}/api/multichat/settings`));
      expect(fresh.tts).toEqual({
        enabled: true,
        policy: { maxChars: 180, dedupeWindowSec: 10 },
        profiles: {},
      });
      expect(fresh.alertLanguage).toBe("es-MX");
      expect(fresh.ttsOnlySpanish).toBe(true);

      const next = await json(
        await put(base, "/api/multichat/settings/tts", {
          enabled: true,
          policy: { maxChars: 40, dedupeWindowSec: 5 },
          profiles: { tiktok: { voice: "piper:es", rate: 1.2 } },
        }),
      );
      expect(next.tts.policy.maxChars).toBe(40);
      expect(next.tts.profiles.twitch).toBeUndefined();

      const alerts = await json(
        await put(base, "/api/multichat/settings/alerts", { alertLanguage: "en", ttsOnlySpanish: false }),
      );
      expect(alerts.alertLanguage).toBe("en");
      expect(alerts.ttsOnlySpanish).toBe(false);

      const invalidAlerts = await put(base, "/api/multichat/settings/alerts", {
        alertLanguage: "fr",
        ttsOnlySpanish: true,
      });
      expect(invalidAlerts.status).toBe(400);

      const control = await json(
        await fetch(`${base.http}/api/tts/control`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "skip" }),
        }),
      );
      expect(control.ok).toBe(true);
      expect(control.state).toEqual({ pendingCount: 0, muted: false });

      const bad = await fetch(`${base.http}/api/tts/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "dance" }),
      });
      expect(bad.status).toBe(400);

      const status = await json(await fetch(`${base.http}/api/multichat/status`));
      expect(status.tts).toEqual({ pendingCount: 0, muted: false });
    }),
  );

  it.live("speak steps run through the queue: a repeated text is deduplicated", () =>
    Effect.gen(function* () {
      const tiktokFake = fakeWebSocketLayer();
      yield* serve(
        { dataDir: dataDir(), tiktok: Layer.mergeAll(fakeTikTokWebLayer({ live: true }), tiktokFake.layer) },
        async (base) => {
          expect(
            (
              await put(base, "/api/multichat/rules", {
                revision: 0,
                rules: [
                  {
                    id: "saludo-cola",
                    name: "Saludo en cola",
                    enabled: true,
                    platforms: ["tiktok"],
                    trigger: { types: ["chat"], command: "hola" },
                    steps: [{ kind: "speak", text: "Hola {nickname}" }],
                  },
                ],
              })
            ).status,
          ).toBe(200);

          const open: Array<Client> = [];
          try {
            const player = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
            await player.waitFor((m) => m.type === "hello", "hello");
            expect(
              (
                await fetch(`${base.http}/api/multichat/tiktok`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ username: "fake" }),
                })
              ).status,
            ).toBe(200);
            await waitUntil("tiktok socket", () => tiktokFake.sockets.length > 0);

            tiktokFake.sockets[0]!.receive(chatFrame("1", "!hola", "9201", Date.now()));
            const spoken = await player.waitFor(
              (m) => m.type === "action" && m.ruleId === "saludo-cola",
              "queued speak action",
            );
            expect(spoken.steps.map((step: Msg) => step.kind)).toEqual(["speak"]);
            expect(spoken.steps[0].text).toBe("Hola Viewer");

            // Same user, same normalized text a moment later: the anti-spam window drops it.
            tiktokFake.sockets[0]!.receive(chatFrame("2", "!hola", "9202", Date.now()));
            await new Promise((resolve) => setTimeout(resolve, 250));
            const speaks = player.messages.filter((m) => m.type === "action" && m.ruleId === "saludo-cola");
            expect(speaks.length).toBe(1);
          } finally {
            closeAll(open);
          }
        },
      );
    }),
  );

  it.live("Spanish-only TTS skips pure English while reading Spanish with anglicisms", () =>
    Effect.gen(function* () {
      const tiktokFake = fakeWebSocketLayer();
      yield* serve(
        { dataDir: dataDir(), tiktok: Layer.mergeAll(fakeTikTokWebLayer({ live: true }), tiktokFake.layer) },
        async (base) => {
          expect(
            (
              await put(base, "/api/multichat/rules", {
                revision: 0,
                rules: [
                  {
                    id: "leer-chat",
                    name: "Leer chat",
                    enabled: true,
                    platforms: [],
                    trigger: { types: ["chat"] },
                    steps: [{ kind: "speak", text: "{nickname} dice: {message}" }],
                  },
                ],
              })
            ).status,
          ).toBe(200);

          const open: Array<Client> = [];
          try {
            const player = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
            await player.waitFor((m) => m.type === "hello", "hello");
            await fetch(`${base.http}/api/multichat/tiktok`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ username: "fake" }),
            });
            await waitUntil("tiktok socket", () => tiktokFake.sockets.length > 0);

            tiktokFake.sockets[0]!.receive(
              chatFrame("1", "nice gameplay bro, where are you from?", "9201", Date.now()),
            );
            await new Promise((resolve) => setTimeout(resolve, 250));
            expect(
              player.messages.filter((m) => m.type === "action" && m.ruleId === "leer-chat"),
            ).toHaveLength(0);

            tiktokFake.sockets[0]!.receive(
              chatFrame("2", "bro qué buen stream estuvo ese clutch", "9202", Date.now()),
            );
            const spoken = await player.waitFor(
              (m) => m.type === "action" && m.ruleId === "leer-chat",
              "Spanish spanglish speak action",
            );
            expect(spoken.steps[0].text).toBe("Viewer dice: bro qué buen stream estuvo ese clutch");
          } finally {
            closeAll(open);
          }
        },
      );
    }),
  );

  it.live("soundboard pads persist, play over the websocket and delete", () =>
    Effect.gen(function* () {
      const dir = dataDir();
      yield* serve({ dataDir: dir }, async (base) => {
        const open: Array<Client> = [];
        try {
          const listener = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
          await listener.waitFor((m) => m.type === "hello", "hello");

          const created = await json(
            await fetch(`${base.http}/api/soundboard`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                label: "Boom",
                url: "/media/boom.mp3",
                volume: 80,
                color: "#ff8800",
                category: "fx",
                shortcut: "Ctrl+1",
              }),
            }),
          );
          expect(created.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
          expect(created.volume).toBe(80);

          const invalid = await fetch(`${base.http}/api/soundboard`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ label: "sin fuente", volume: 50 }),
          });
          expect(invalid.status).toBe(400);

          const updated = await json(
            await fetch(`${base.http}/api/soundboard`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: created.id, label: "Boom 2", url: "/media/boom.mp3", volume: 30 }),
            }),
          );
          expect(updated.label).toBe("Boom 2");
          const list = await json(await fetch(`${base.http}/api/soundboard`));
          expect(list.pads.length).toBe(1);

          const played = await json(
            await fetch(`${base.http}/api/soundboard/${created.id}/play`, { method: "POST" }),
          );
          expect(played).toEqual({ ok: true, url: "/media/boom.mp3", volume: 30 });
          const pushed = await listener.waitFor((m) => m.type === "soundboard.play", "soundboard.play");
          expect(pushed.padId).toBe(created.id);
          expect(pushed.url).toBe("/media/boom.mp3");
          expect(pushed.volume).toBe(30);

          expect((await fetch(`${base.http}/api/soundboard/nope/play`, { method: "POST" })).status).toBe(404);
        } finally {
          closeAll(open);
        }
      });

      // The pads live on disk: a fresh server on the same data dir still lists them.
      yield* serve({ dataDir: dir }, async (base) => {
        const list = await json(await fetch(`${base.http}/api/soundboard`));
        expect(list.pads[0]?.label).toBe("Boom 2");
        expect(
          (await fetch(`${base.http}/api/soundboard/${list.pads[0].id}`, { method: "DELETE" })).status,
        ).toBe(200);
        expect(
          (await fetch(`${base.http}/api/soundboard/${list.pads[0].id}`, { method: "DELETE" })).status,
        ).toBe(404);
      });
    }),
  );
});

describe("Fase C interactivity", () => {
  const post = (base: Base, path: string, body?: unknown) =>
    fetch(`${base.http}${path}`, {
      method: "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it.live("poll lifecycle: create, vote from chat with revotes, close with winner, clear", () =>
    Effect.gen(function* () {
      const tiktokFake = fakeWebSocketLayer();
      yield* serve(
        { dataDir: dataDir(), tiktok: Layer.mergeAll(fakeTikTokWebLayer({ live: true }), tiktokFake.layer) },
        async (base) => {
          const open: Array<Client> = [];
          try {
            const player = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
            await player.waitFor((m) => m.type === "hello", "hello");
            expect((await json(await fetch(`${base.http}/api/poll`))).poll).toBeNull();

            // Only two to six options are accepted.
            expect(
              (await post(base, "/api/poll", { question: "x", options: [{ label: "solo" }] })).status,
            ).toBe(400);

            const created = await json(
              await post(base, "/api/poll", {
                question: "¿Qué juego?",
                options: [{ label: "A" }, { label: "B" }, { label: "C" }],
                durationSec: 300,
              }),
            );
            expect(created.poll.options.map((o: Msg) => o.key)).toEqual(["1", "2", "3"]);
            const pushed = await player.waitFor(
              (m) => m.type === "poll.update" && m.poll !== null,
              "poll created",
            );
            expect(pushed.poll.id).toBe(created.poll.id);
            expect(pushed.poll.status).toBe("open");

            const connected = await post(base, "/api/multichat/tiktok", { username: "fake" });
            expect(connected.status).toBe(200);
            await waitUntil("tiktok socket", () => tiktokFake.sockets.length > 0);

            // Every fake frame comes from viewer id "42": voting twice moves the single vote.
            tiktokFake.sockets[0]!.receive(chatFrame("1", "2", "9101", Date.now()));
            await waitUntil("first vote", async () => {
              const state = await json(await fetch(`${base.http}/api/poll`));
              return state.poll?.totalVotes === 1;
            });
            tiktokFake.sockets[0]!.receive(chatFrame("2", "!poll 3", "9102", Date.now()));
            tiktokFake.sockets[0]!.receive(chatFrame("3", "hola", "9103", Date.now()));
            await waitUntil("revote", async () => {
              const state = await json(await fetch(`${base.http}/api/poll`));
              return state.poll?.totalVotes === 1 && state.poll.options[2].votes === 1;
            });
            const beforeClose = await json(await fetch(`${base.http}/api/poll`));
            expect(beforeClose.poll.options[1].votes).toBe(0);

            const closed = await json(await post(base, "/api/poll/close"));
            expect(closed.poll.status).toBe("closed");
            expect(closed.poll.winnerKey).toBe("3");
            await player.waitFor(
              (m) => m.type === "poll.update" && m.poll !== null && m.poll.status === "closed",
              "closed pushed",
            );
            const announced = await player.waitFor(
              (m) =>
                m.type === "events" &&
                m.events.some((e: Msg) => e.type === "system" && e.originalType === "poll-result"),
              "winner announcement",
            );
            expect(JSON.stringify(announced)).toContain("ganó");

            // A new poll replaces the closed one; DELETE hides it again.
            const second = await json(
              await post(base, "/api/poll", {
                question: "Otra",
                options: [{ label: "Sí" }, { label: "No" }],
              }),
            );
            expect(second.poll.status).toBe("open");
            expect(await json(await fetch(`${base.http}/api/poll`, { method: "DELETE" }))).toEqual({
              ok: true,
            });
            expect((await json(await fetch(`${base.http}/api/poll`))).poll).toBeNull();
            await player.waitFor((m) => m.type === "poll.update" && m.poll === null, "poll cleared");
          } finally {
            closeAll(open);
          }
        },
      );
    }),
  );

  it.live("wheel: config persists across restarts and spins broadcast a synced result", () =>
    Effect.gen(function* () {
      const dir = dataDir();
      yield* serve({ dataDir: dir }, async (base) => {
        const open: Array<Client> = [];
        try {
          const player = await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
          await player.waitFor((m) => m.type === "hello", "hello");
          expect((await json(await fetch(`${base.http}/api/wheel`))).segments).toEqual([]);
          expect((await post(base, "/api/wheel/spin")).status).toBe(400);

          const tooMany = await put(base, "/api/wheel", {
            segments: Array.from({ length: 25 }, (_, index) => ({
              label: `s${index}`,
              weight: 1,
              color: "#e5484d",
            })),
          });
          expect(tooMany.status).toBe(400);

          const saved = await json(
            await put(base, "/api/wheel", {
              segments: [
                { label: "Abrazo", weight: 1, color: "#30a46c" },
                { label: "Reto", weight: 3, color: "#e5484d", tts: "¡Reto!", ruleId: "regla-dado" },
              ],
            }),
          );
          expect(saved.segments.every((s: Msg) => /^[A-Za-z0-9_-]{1,64}$/.test(s.id))).toBe(true);

          const spun = await json(await post(base, "/api/wheel/spin"));
          expect(spun.spin.durationMs).toBe(5000);
          expect(spun.spin.angleDeg).toBeGreaterThanOrEqual(0);
          expect(spun.spin.angleDeg).toBeLessThan(360);
          expect(spun.spin.winnerIndex).toBeGreaterThanOrEqual(0);
          expect(spun.spin.winnerIndex).toBeLessThan(2);
          expect(spun.spin.winnerId).toBe(saved.segments[spun.spin.winnerIndex].id);
          expect(spun.spin.segments.map((s: Msg) => s.label)).toEqual(["Abrazo", "Reto"]);

          const pushed = await player.waitFor((m) => m.type === "wheel.spin", "wheel.spin");
          expect(pushed.spin.spinId).toBe(spun.spin.spinId);
          expect(pushed.spin.angleDeg).toBe(spun.spin.angleDeg);
        } finally {
          closeAll(open);
        }
      });

      // Segments live on disk: a fresh server on the same data dir still lists them.
      yield* serve({ dataDir: dir }, async (base) => {
        const list = await json(await fetch(`${base.http}/api/wheel`));
        expect(list.segments.map((s: Msg) => s.label)).toEqual(["Abrazo", "Reto"]);
        expect(list.segments[1].ruleId).toBe("regla-dado");
      });
    }),
  );

  it.live("rewards shop: CRUD, atomic debit, cooldown, chat redemptions and persistence", () =>
    Effect.gen(function* () {
      const tiktokFake = fakeWebSocketLayer();
      const dir = dataDir();
      yield* serve(
        { dataDir: dir, tiktok: Layer.mergeAll(fakeTikTokWebLayer({ live: true }), tiktokFake.layer) },
        async (base) => {
          const open: Array<Client> = [];
          try {
            await connect(`${base.ws}/ws/multichat?subscribe=1`, open);
            const connected = await post(base, "/api/multichat/tiktok", { username: "fake" });
            expect(connected.status).toBe(200);
            await waitUntil("tiktok socket", () => tiktokFake.sockets.length > 0);
            // The fake chat user has id "42"; chatting registers it on the points board.
            tiktokFake.sockets[0]!.receive(chatFrame("1", "bienvenido", "9101", Date.now()));
            await waitUntil(
              "viewer registered",
              async () => (await fetch(`${base.http}/api/sessions/fake/points/42`)).status === 200,
            );
            const seeded = await json(
              await fetch(`${base.http}/api/sessions/fake/points/42`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ set: 500 }),
              }),
            );
            expect(seeded.points).toBe(500);

            expect((await json(await fetch(`${base.http}/api/rewards`))).rewards).toEqual([]);
            const saved = await json(
              await post(base, "/api/rewards", {
                title: "Elegir canción",
                cost: 200,
                keyword: "cancion",
                cooldownSec: 30,
                enabled: true,
              }),
            );
            expect(saved.reward.cost).toBe(200);
            const id: string = saved.reward.id;

            // Titles clash case- and space-insensitively.
            expect((await post(base, "/api/rewards", { title: "  elegir CANCIÓN ", cost: 10 })).status).toBe(
              400,
            );

            const redeemed = await json(
              await post(base, `/api/rewards/${id}/redeem`, { userId: "42", nickname: "Viewer" }),
            );
            expect(redeemed.ok).toBe(true);
            expect(redeemed.remaining).toBe(300);
            const board = await json(await fetch(`${base.http}/api/sessions/fake/points/42`));
            expect(board.points).toBe(300);

            const blocked = await json(await post(base, `/api/rewards/${id}/redeem`, { userId: "42" }));
            expect(blocked.ok).toBe(false);
            expect(blocked.reason).toBe("cooldown");
            expect(blocked.retrySec).toBeGreaterThan(0);

            // A chat command redeems a second reward without a cooldown.
            const second = await json(
              await post(base, "/api/rewards", {
                title: "Baile",
                cost: 100,
                command: "baile",
                cooldownSec: 0,
                enabled: true,
              }),
            );
            tiktokFake.sockets[0]!.receive(chatFrame("2", "!baile", "9102", Date.now()));
            await waitUntil("chat redemption", async () => {
              const shop = await json(await fetch(`${base.http}/api/rewards`));
              return shop.history.some((h: Msg) => h.rewardId === second.reward.id && h.source === "chat");
            });
            const afterChat = await json(await fetch(`${base.http}/api/sessions/fake/points/42`));
            expect(afterChat.points).toBe(200);

            expect((await fetch(`${base.http}/api/rewards/${id}`, { method: "DELETE" })).status).toBe(200);
            expect((await fetch(`${base.http}/api/rewards/inval!d`, { method: "DELETE" })).status).toBe(400);
            expect((await fetch(`${base.http}/api/rewards/deadbeef`, { method: "DELETE" })).status).toBe(404);

            const shop = await json(await fetch(`${base.http}/api/rewards`));
            expect(shop.rewards.map((r: Msg) => r.title)).toEqual(["Baile"]);
            expect(shop.history.length).toBe(2);
          } finally {
            closeAll(open);
          }
        },
      );

      // The shop and its history live on disk across restarts.
      yield* serve({ dataDir: dir }, async (base) => {
        const shop = await json(await fetch(`${base.http}/api/rewards`));
        expect(shop.rewards.map((r: Msg) => r.title)).toEqual(["Baile"]);
        expect(shop.history.length).toBe(2);
      });
    }),
  );
});

describe("Fase D connectors and backup", () => {
  it.live("status and settings expose the Kick and YouTube connectors", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const status = await json(await fetch(`${base.http}/api/multichat/status`));
      expect(status.kick.platform).toBe("kick");
      expect(status.kick.state).toBe("disconnected");
      expect(Array.isArray(status.kick.warnings)).toBe(true);
      expect(status.youtube.platform).toBe("youtube");
      expect(status.youtube.state).toBe("disconnected");

      const defaults = await json(await fetch(`${base.http}/api/multichat/settings`));
      expect(defaults.kick).toEqual({ enabled: true, channel: "", autoConnect: false });
      expect(defaults.youtube).toEqual({ enabled: true, source: "", autoConnect: false });

      const savedKick = await json(
        await put(base, "/api/multichat/settings/kick", {
          channel: "https://kick.com/Streamer",
          enabled: true,
          autoConnect: false,
        }),
      );
      expect(savedKick.kick.channel).toBe("streamer");

      const badKick = await put(base, "/api/multichat/settings/kick", {
        channel: "x".repeat(101),
        enabled: true,
        autoConnect: false,
      });
      expect(badKick.status).toBe(400);
      expect(await json(badKick)).toEqual({ error: "Invalid Kick settings" });

      const savedYouTube = await json(
        await put(base, "/api/multichat/settings/youtube", {
          source: "https://youtu.be/abcdefghij1",
          enabled: true,
          autoConnect: false,
        }),
      );
      expect(savedYouTube.youtube.source).toBe("https://youtu.be/abcdefghij1");

      const badYouTube = await put(base, "/api/multichat/settings/youtube", {
        source: "x".repeat(301),
        enabled: true,
        autoConnect: false,
      });
      expect(badYouTube.status).toBe(400);
      expect(await json(badYouTube)).toEqual({ error: "Invalid YouTube settings" });
    }),
  );

  it.live("connector control endpoints validate platform and inputs", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const unknown = await fetch(`${base.http}/api/multichat/connectors/twitch/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(unknown.status).toBe(404);
      expect(await json(unknown)).toEqual({ error: "Conector desconocido. Usa kick o youtube." });

      // No channel configured and none provided: fail cleanly, without touching Kick.
      const noChannel = await fetch(`${base.http}/api/multichat/connectors/kick/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(noChannel.status).toBe(400);
      expect((await json(noChannel)).error).toContain("Indica el canal de Kick");

      const noSource = await fetch(`${base.http}/api/multichat/connectors/youtube/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(noSource.status).toBe(400);
      expect((await json(noSource)).error).toContain("Indica la URL");

      const disconnect = await fetch(`${base.http}/api/multichat/connectors/kick/disconnect`, {
        method: "POST",
      });
      expect(disconnect.status).toBe(200);
      const body = await json(disconnect);
      expect(body.ok).toBe(true);
      expect(body.status.kick.state).toBe("disconnected");
    }),
  );

  it.live(
    "exports and imports the portable backup zip with hot reload",
    () =>
      serve({ dataDir: dataDir() }, async (base) => {
        // Persist a chat setting first so the backup has real content.
        expect(
          (await put(base, "/api/multichat/settings/chat", { ...chatSettings, historyLimit: 300 })).status,
        ).toBe(200);

        const exported = await fetch(`${base.http}/api/backup/export`);
        expect(exported.status).toBe(200);
        expect(exported.headers.get("content-type")).toBe("application/zip");
        expect(exported.headers.get("content-disposition")).toMatch(
          /filename="tiklive-backup-\d{4}-\d{2}-\d{2}\.zip"/,
        );
        const bytes = new Uint8Array(await exported.arrayBuffer());
        expect(bytes[0]).toBe(0x50);
        expect(bytes[1]).toBe(0x4b);
        const entries = decodeZip(bytes);
        expect(entries.has("manifest.json")).toBe(true);
        expect(entries.has("multichat/settings.json")).toBe(true);
        const manifest = JSON.parse(
          new TextDecoder().decode(entries.get("manifest.json") ?? new Uint8Array()),
        );
        expect(manifest.app).toBe("tiklive");
        expect(manifest.schemaVersion).toBe(1);

        const imported = await fetch(`${base.http}/api/backup/import`, {
          method: "POST",
          headers: { "content-type": "application/zip" },
          body: bytes,
        });
        expect(imported.status).toBe(200);
        const importBody = await json(imported);
        expect(importBody.ok).toBe(true);
        expect(Array.isArray(importBody.files)).toBe(true);
        expect(importBody.files.length).toBeGreaterThanOrEqual(1);

        // Re-importing a crafted backup must hot-reload the live settings.
        const swapped = encodeZip([
          {
            name: "manifest.json",
            data: new TextEncoder().encode(
              `${JSON.stringify({ schemaVersion: 1, app: "tiklive", createdAt: new Date().toISOString(), counts: { files: 1, bytes: 1, sections: { multichat: 1 } } })}\n`,
            ),
          },
          {
            name: "multichat/settings.json",
            data: new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                twitch: { enabled: true, clientId: "", channel: "restaurado", autoConnect: false },
              }),
            ),
          },
        ]);
        const second = await fetch(`${base.http}/api/backup/import`, {
          method: "POST",
          headers: { "content-type": "application/zip" },
          body: new Blob([swapped]),
        });
        expect(second.status).toBe(200);
        const settingsAfter = await json(await fetch(`${base.http}/api/multichat/settings`));
        expect(settingsAfter.twitch.channel).toBe("restaurado");
        expect(settingsAfter.chat.historyLimit).toBe(1000);
      }),
    { timeout: 30_000 },
  );

  it.live("backup endpoints reject malformed or unsafe requests", () =>
    serve({ dataDir: dataDir() }, async (base) => {
      const notZip = await fetch(`${base.http}/api/backup/import`, {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      expect(notZip.status).toBe(400);

      const slip = encodeZip([
        {
          name: "manifest.json",
          data: new TextEncoder().encode(
            JSON.stringify({
              schemaVersion: 1,
              app: "tiklive",
              createdAt: "",
              counts: { files: 1, bytes: 1, sections: {} },
            }),
          ),
        },
        { name: "../escape.txt", data: new TextEncoder().encode("pwned") },
      ]);
      const rejected = await fetch(`${base.http}/api/backup/import`, {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: new Blob([slip]),
      });
      expect(rejected.status).toBe(400);
      expect((await json(rejected)).error).toMatch(/Ruta insegura/);
    }),
  );

  it.live("export requires a data directory", () =>
    serve({}, async (base) => {
      const missing = await fetch(`${base.http}/api/backup/export`);
      expect(missing.status).toBe(400);
      expect((await json(missing)).error).toContain("dataDir");
    }),
  );
});
