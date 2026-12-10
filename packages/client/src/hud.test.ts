import { describe, expect, it } from "@effect/vitest";
import {
  HUD_BASE_TEMPLATE,
  HUD_DEFAULT_CONFIG,
  HUD_FILTER_KEYS,
  HUD_FILTER_LABELS,
  HUD_POSITION_PRESETS,
  hudEventAllowed,
  hudEventBucket,
  hudPositionForPreset,
  normalizeHudConfig,
} from "./hud.ts";

describe("HUD defaults", () => {
  it("describes every filter", () => {
    expect(HUD_FILTER_KEYS.length).toBe(7);
    for (const key of HUD_FILTER_KEYS) {
      expect(HUD_FILTER_LABELS[key]).toBeTypeOf("string");
      expect(HUD_FILTER_LABELS[key].length).toBeGreaterThan(0);
    }
  });

  it("offers the four corner presets", () => {
    expect(HUD_POSITION_PRESETS.map((preset) => preset.id)).toEqual([
      "topleft",
      "topright",
      "bottomleft",
      "bottomright",
    ]);
  });

  it("starts hidden, floating and fully transparent", () => {
    expect(HUD_DEFAULT_CONFIG.visible).toBe(false);
    expect(HUD_DEFAULT_CONFIG.alwaysOnTop).toBe(true);
    expect(HUD_DEFAULT_CONFIG.autoShowOnMinimize).toBe(true);
    expect(HUD_DEFAULT_CONFIG.clickThrough).toBe(false);
    expect(HUD_DEFAULT_CONFIG.opacity).toBe(0.85);
    expect(HUD_DEFAULT_CONFIG.width).toBe(420);
    expect(HUD_DEFAULT_CONFIG.height).toBe(600);
    expect(HUD_DEFAULT_CONFIG.positionPreset).toBeNull();
    expect(HUD_DEFAULT_CONFIG.customHtml).toBe("");
    expect(HUD_DEFAULT_CONFIG.customCss).toBe("");
    expect(HUD_DEFAULT_CONFIG.customJs).toBe("");
  });

  it("enables every filter by default", () => {
    for (const key of HUD_FILTER_KEYS) {
      expect(HUD_DEFAULT_CONFIG.filters[key]).toBe(true);
    }
  });

  it("ships a base template for every custom block", () => {
    expect(HUD_BASE_TEMPLATE.html.length).toBeGreaterThan(0);
    expect(HUD_BASE_TEMPLATE.css.length).toBeGreaterThan(0);
    expect(HUD_BASE_TEMPLATE.js.length).toBeGreaterThan(0);
  });
});

describe("normalizeHudConfig", () => {
  it("fills a missing payload with the defaults", () => {
    const config = normalizeHudConfig(undefined);
    expect(config.visible).toBe(false);
    expect(config.opacity).toBe(0.85);
    expect(config.filters.chat).toBe(true);
    expect(config.positionPreset).toBeNull();
  });

  it("keeps a valid payload untouched", () => {
    const payload = {
      autoShowOnMinimize: false,
      visible: true,
      x: 12,
      y: 34,
      width: 500,
      height: 700,
      clickThrough: true,
      opacity: 0.4,
      alwaysOnTop: false,
      filters: {
        viewers: false,
        chat: false,
        gifts: true,
        follows: true,
        subscriptions: false,
        shares: true,
        special: false,
      },
      customHtml: "<b>hola</b>",
      customCss: ".x { color: red; }",
      customJs: "console.log(1)",
      positionPreset: "bottomright",
    };
    const config = normalizeHudConfig(payload);
    expect(config).toEqual(payload);
  });

  it("repairs broken numbers and unknown presets", () => {
    const config = normalizeHudConfig({
      x: Number.NaN,
      y: "nope",
      width: 10,
      height: 99999,
      opacity: 5,
      positionPreset: "center",
      filters: { chat: "yes" },
    });
    expect(config.x).toBe(HUD_DEFAULT_CONFIG.x);
    expect(config.y).toBe(HUD_DEFAULT_CONFIG.y);
    expect(config.width).toBe(200);
    expect(config.height).toBe(4000);
    expect(config.opacity).toBe(1);
    expect(config.positionPreset).toBeNull();
    expect(config.filters.chat).toBe(true);
  });
});

describe("hudEventBucket", () => {
  it("maps the known event types to their filter", () => {
    expect(hudEventBucket("chat")).toBe("chat");
    expect(hudEventBucket("gift")).toBe("gifts");
    expect(hudEventBucket("giftSubscribe")).toBe("gifts");
    expect(hudEventBucket("bits")).toBe("gifts");
    expect(hudEventBucket("follow")).toBe("follows");
    expect(hudEventBucket("subscribe")).toBe("subscriptions");
    expect(hudEventBucket("resubscribe")).toBe("subscriptions");
    expect(hudEventBucket("share")).toBe("shares");
    expect(hudEventBucket("viewers")).toBe("viewers");
    expect(hudEventBucket("viewerCount")).toBe("viewers");
  });

  it("treats unknown types as special events", () => {
    expect(hudEventBucket("raid")).toBe("special");
    expect(hudEventBucket("whatever")).toBe("special");
  });
});

describe("hudEventAllowed", () => {
  it("lets an event through when its filter is on", () => {
    expect(hudEventAllowed(HUD_DEFAULT_CONFIG.filters, "chat")).toBe(true);
  });

  it("blocks an event when its filter is off", () => {
    const filters = { ...HUD_DEFAULT_CONFIG.filters, chat: false };
    expect(hudEventAllowed(filters, "chat")).toBe(false);
    expect(hudEventAllowed(filters, "gift")).toBe(true);
  });
});

describe("hudPositionForPreset", () => {
  const screen = { width: 1920, height: 1080, hudWidth: 420, hudHeight: 600, margin: 16 };

  it("snaps to each corner", () => {
    expect(hudPositionForPreset("topleft", screen)).toEqual({ x: 16, y: 16 });
    expect(hudPositionForPreset("topright", screen)).toEqual({ x: 1484, y: 16 });
    expect(hudPositionForPreset("bottomleft", screen)).toEqual({ x: 16, y: 464 });
    expect(hudPositionForPreset("bottomright", screen)).toEqual({ x: 1484, y: 464 });
  });

  it("never places the HUD off screen", () => {
    const small = { width: 320, height: 200, hudWidth: 420, hudHeight: 600, margin: 16 };
    const position = hudPositionForPreset("bottomright", small);
    expect(position.x).toBeGreaterThanOrEqual(16);
    expect(position.y).toBeGreaterThanOrEqual(16);
  });
});

describe("HUD contract with the overlay pages", () => {
  const readRepoFile = async (relative: string): Promise<string> => {
    // The specifier is dynamic on purpose: the client package has no Node typings.
    const specifier = "node:fs/promises";
    const fs = (await import(specifier)) as {
      readFile: (path: URL, encoding: string) => Promise<string>;
    };
    return fs.readFile(new URL(`../../../${relative}`, import.meta.url), "utf8");
  };

  it("makes the overlay read the saved configuration", async () => {
    const html = await readRepoFile("examples/overlays/overlays/hud.html");
    expect(html).toContain("hud_get_config");
    expect(html).toContain("hud:config-updated");
    expect(html).toContain("hudCustom");
  });

  it("keeps the dashboard and the overlay on the same commands", async () => {
    const js = await readRepoFile("examples/overlays/app/multichat.js");
    for (const command of [
      "hud_get_config",
      "hud_save_config",
      "hud_refresh",
      "hud_restart",
      "hud_reset_defaults",
    ]) {
      expect(js).toContain(command);
    }
  });

  it("groups the sidebar in accordion categories with Actualizaciones last", async () => {
    const html = await readRepoFile("examples/overlays/multichat.html");
    const inicio = html.indexOf('data-view="inicio"');
    const chat = html.indexOf('data-view="chat"');
    const hud = html.indexOf('data-view="hud"');
    const updatesNav = html.indexOf('data-view="updates"');
    expect(inicio).toBeGreaterThan(-1);
    expect(chat).toBeGreaterThan(inicio);
    expect(hud).toBeGreaterThan(chat);
    expect(updatesNav).toBeGreaterThan(hud);
    // The last main category is the direct access to updates, outside Configuración.
    expect(html).toContain('data-cat="updates"');
    expect(html).toContain('data-cat-view="updates"');
    expect(html).toContain('data-panel="updates"');
    expect(html).toContain("HUD Flotante");
    expect(html).toContain('data-panel="hud"');
  });
});
