/**
 * Shared configuration helpers for the floating HUD overlay (`hud-overlay`).
 *
 * The desktop shell (Tauri) owns the persisted configuration (`hud-config.json`) and the
 * overlay page reads it through the `hud_get_config` command. Both sides speak the
 * camelCase shape described here, so the dashboard, the overlay page and the shell agree
 * on one contract.
 *
 * @module
 */

/** Filters that decide what the HUD overlay is allowed to show. */
export interface HudFilters {
  /** Show the per-platform viewer counters. */
  viewers: boolean;
  /** Show chat messages. */
  chat: boolean;
  /** Show gifts, gift subscriptions and bits. */
  gifts: boolean;
  /** Show follows. */
  follows: boolean;
  /** Show subscriptions. */
  subscriptions: boolean;
  /** Show shares. */
  shares: boolean;
  /** Show everything else (raids, joins, likes, questions, stream end...). */
  special: boolean;
}

/** Corner the HUD snaps to when the user picks a preset. */
export type HudPositionPreset = "topleft" | "topright" | "bottomleft" | "bottomright";

/** Full HUD configuration, as persisted by the desktop shell. */
export interface HudConfig {
  /** Show the HUD automatically when the main window is minimized. */
  autoShowOnMinimize: boolean;
  /** Whether the HUD window is currently open. */
  visible: boolean;
  /** Horizontal position of the HUD window, in screen pixels. */
  x: number;
  /** Vertical position of the HUD window, in screen pixels. */
  y: number;
  /** Width of the HUD window, in screen pixels. */
  width: number;
  /** Height of the HUD window, in screen pixels. */
  height: number;
  /** Let clicks pass through the HUD (mouse events reach the windows behind it). */
  clickThrough: boolean;
  /** Background opacity of the HUD, from 0.05 to 1. */
  opacity: number;
  /** Keep the HUD above every other window. */
  alwaysOnTop: boolean;
  /** Which kinds of events reach the HUD. */
  filters: HudFilters;
  /** Extra HTML injected into the HUD. */
  customHtml: string;
  /** Extra CSS applied to the HUD. */
  customCss: string;
  /** Extra JavaScript executed by the HUD. */
  customJs: string;
  /** Corner preset the window was last snapped to, if any. */
  positionPreset: HudPositionPreset | null;
}

/** Every filter the HUD understands. */
export const HUD_FILTER_KEYS = [
  "viewers",
  "chat",
  "gifts",
  "follows",
  "subscriptions",
  "shares",
  "special",
] as const;

/** Name of a single HUD filter. */
export type HudFilterKey = (typeof HUD_FILTER_KEYS)[number];

/** Spanish label of every HUD filter, as shown in the dashboard. */
export const HUD_FILTER_LABELS: Readonly<Record<HudFilterKey, string>> = {
  viewers: "Espectadores por plataforma",
  chat: "Mensajes de chat",
  gifts: "Regalos",
  follows: "Follows",
  subscriptions: "Suscripciones",
  shares: "Compartidos",
  special: "Eventos especiales",
};

/** The corner presets offered by the dashboard, with their Spanish labels. */
export const HUD_POSITION_PRESETS: ReadonlyArray<{ id: HudPositionPreset; label: string }> = [
  { id: "topleft", label: "Superior izquierda" },
  { id: "topright", label: "Superior derecha" },
  { id: "bottomleft", label: "Inferior izquierda" },
  { id: "bottomright", label: "Inferior derecha" },
];

/** Default HUD configuration. Mirrors the defaults of the desktop shell. */
export const HUD_DEFAULT_CONFIG: HudConfig = {
  autoShowOnMinimize: true,
  visible: false,
  x: 100,
  y: 100,
  width: 420,
  height: 600,
  clickThrough: false,
  opacity: 0.85,
  alwaysOnTop: true,
  filters: {
    viewers: true,
    chat: true,
    gifts: true,
    follows: true,
    subscriptions: true,
    shares: true,
    special: true,
  },
  customHtml: "",
  customCss: "",
  customJs: "",
  positionPreset: null,
};

/**
 * Starter template offered by the "Restaurar plantilla base" button of the dashboard.
 *
 * It is a small, self-contained block the user can adapt: the HUD keeps working with
 * empty custom blocks, this is just a starting point for the customization.
 */
export const HUD_BASE_TEMPLATE: Readonly<{ html: string; css: string; js: string }> = {
  html: `<!-- HTML personalizado: se inserta dentro del HUD, bajo el feed. -->
<div class="hud-custom-block">
  <span class="hud-custom-label">Zona personalizada</span>
</div>
`,
  css: `/* CSS personalizado: usa las variables del overlay (--accent, --surface, --text). */
.hud-custom-block {
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  font-size: 12px;
  color: var(--text);
}
`,
  js: `// JS personalizado: se inyecta como script inline, aislado.
// Un error solo se registra en la consola: no rompe el HUD ni el WebSocket.
// API disponible: window.hudApi { config, viewers, feed, onEvent }.
window.hudApi?.onEvent?.((event) => {
  console.log("[hud] evento", event.type);
});
`,
};

const EVENT_BUCKETS: Readonly<Record<string, HudFilterKey>> = {
  viewers: "viewers",
  viewerCount: "viewers",
  viewersUpdate: "viewers",
  chat: "chat",
  chatDelete: "chat",
  gift: "gifts",
  giftSubscribe: "gifts",
  bits: "gifts",
  follow: "follows",
  subscribe: "subscriptions",
  resubscribe: "subscriptions",
  share: "shares",
};

/**
 * Which filter owns an event type. Unknown types count as special events, so nothing
 * silently disappears from the HUD.
 */
export function hudEventBucket(type: string): HudFilterKey {
  return EVENT_BUCKETS[type] ?? "special";
}

/**
 * Whether an event of the given type passes the configured filters.
 */
export function hudEventAllowed(filters: HudFilters, type: string): boolean {
  return filters[hudEventBucket(type)] !== false;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function isPreset(value: unknown): value is HudPositionPreset {
  return typeof value === "string" && HUD_POSITION_PRESETS.some((preset) => preset.id === value);
}

/**
 * Coerce an arbitrary payload (usually the JSON returned by `hud_get_config`) into a
 * complete, valid {@link HudConfig}. Missing or malformed fields fall back to the
 * defaults, so an old or corrupted `hud-config.json` never breaks the overlay.
 */
export function normalizeHudConfig(raw: unknown): HudConfig {
  const source = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const rawFilters = (
    typeof source.filters === "object" && source.filters !== null ? source.filters : {}
  ) as Record<string, unknown>;
  const filters: HudFilters = {
    viewers: boolOr(rawFilters.viewers, HUD_DEFAULT_CONFIG.filters.viewers),
    chat: boolOr(rawFilters.chat, HUD_DEFAULT_CONFIG.filters.chat),
    gifts: boolOr(rawFilters.gifts, HUD_DEFAULT_CONFIG.filters.gifts),
    follows: boolOr(rawFilters.follows, HUD_DEFAULT_CONFIG.filters.follows),
    subscriptions: boolOr(rawFilters.subscriptions, HUD_DEFAULT_CONFIG.filters.subscriptions),
    shares: boolOr(rawFilters.shares, HUD_DEFAULT_CONFIG.filters.shares),
    special: boolOr(rawFilters.special, HUD_DEFAULT_CONFIG.filters.special),
  };
  return {
    autoShowOnMinimize: boolOr(source.autoShowOnMinimize, HUD_DEFAULT_CONFIG.autoShowOnMinimize),
    visible: boolOr(source.visible, HUD_DEFAULT_CONFIG.visible),
    x: clampNumber(source.x, -10000, 10000, HUD_DEFAULT_CONFIG.x),
    y: clampNumber(source.y, -10000, 10000, HUD_DEFAULT_CONFIG.y),
    width: clampNumber(source.width, 200, 4000, HUD_DEFAULT_CONFIG.width),
    height: clampNumber(source.height, 120, 4000, HUD_DEFAULT_CONFIG.height),
    clickThrough: boolOr(source.clickThrough, HUD_DEFAULT_CONFIG.clickThrough),
    opacity: clampNumber(source.opacity, 0.05, 1, HUD_DEFAULT_CONFIG.opacity),
    alwaysOnTop: boolOr(source.alwaysOnTop, HUD_DEFAULT_CONFIG.alwaysOnTop),
    filters,
    customHtml: textOr(source.customHtml, HUD_DEFAULT_CONFIG.customHtml),
    customCss: textOr(source.customCss, HUD_DEFAULT_CONFIG.customCss),
    customJs: textOr(source.customJs, HUD_DEFAULT_CONFIG.customJs),
    positionPreset: isPreset(source.positionPreset) ? source.positionPreset : null,
  };
}

/** Geometry used to snap the HUD to a corner. */
export interface HudScreen {
  /** Available width of the screen, in pixels. */
  width: number;
  /** Available height of the screen, in pixels. */
  height: number;
  /** Width of the HUD window, in pixels. */
  hudWidth: number;
  /** Height of the HUD window, in pixels. */
  hudHeight: number;
  /** Gap kept between the HUD and the screen edges, in pixels. */
  margin?: number;
}

/**
 * Position of the top-left corner of the HUD when snapped to a corner preset.
 */
export function hudPositionForPreset(preset: HudPositionPreset, screen: HudScreen): { x: number; y: number } {
  const margin = screen.margin ?? 16;
  const right = Math.max(margin, screen.width - screen.hudWidth - margin);
  const bottom = Math.max(margin, screen.height - screen.hudHeight - margin);
  switch (preset) {
    case "topright":
      return { x: right, y: margin };
    case "bottomleft":
      return { x: margin, y: bottom };
    case "bottomright":
      return { x: right, y: bottom };
    case "topleft":
    default:
      return { x: margin, y: margin };
  }
}
