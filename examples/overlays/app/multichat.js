/* TikLive Multichat dashboard. Talks only to the local server. */
(() => {
  "use strict";

  // The desktop shell injects `window.__tikliveTauri` in the windows it builds. The main
  // window comes from the Tauri config and only exposes the global API, so the bridge is
  // rebuilt on top of `window.__TAURI__.core` when it is missing.
  if (!window.__tikliveTauri && window.__TAURI__?.core?.invoke) {
    const platformName = window.__TAURI__.platform?.name;
    window.__tikliveTauri = {
      invoke: (command, args) => window.__TAURI__.core.invoke(command, args),
      platform: platformName === "windows" ? "win32" : platformName === "macos" ? "darwin" : "linux",
    };
  }

  const TOKEN = (() => {
    try {
      const fromUrl = new URLSearchParams(location.search).get("token");
      if (fromUrl) sessionStorage.setItem("tiklive.token", fromUrl);
      return fromUrl || sessionStorage.getItem("tiklive.token") || "";
    } catch {
      return "";
    }
  })();

  const state = {
    settings: null,
    status: null,
    rules: { revision: 0, rules: [] },
    events: [],
    seen: new Set(),
    platform: "all",
    typeFilter: "all",
    search: "",
    autoscroll: true,
    paused: false,
    ws: null,
    wsAttempts: 0,
    serverOnline: false,
    editingRule: null,
    pointsUsername: "",
    pointsSettings: null,
    pointsPlatform: "",
    points: { offset: 0, total: 0, query: "", rows: [] },
    simulation: { active: false, count: 0 },
    voices: [],
    piperVoices: [],
    piperAvailable: false,
    piperError: "",
    ruleHistory: [],
    catalog: null,
    authTimer: null,
    authUri: "",
    updatesPollTimer: null,
    view: "inicio",
    obsPreviewOverlay: "chat",
    overlayCustomized: {},
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const boundedNumber = (raw, min, max, fallback) => {
    const trimmed = String(raw ?? "").trim();
    if (trimmed === "") return fallback;
    const value = Number(trimmed);
    return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  };

  function toast(message, kind = "") {
    const node = el("div", `toast ${kind}`, message);
    $("toasts").appendChild(node);
    setTimeout(() => node.remove(), 5200);
  }

  function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
  }

  function withToken(path) {
    if (!TOKEN) return path;
    const url = new URL(path, location.origin);
    url.searchParams.set("token", TOKEN);
    return url.pathname + url.search;
  }

  async function api(path, options = {}) {
    const response = await fetch(withToken(path), {
      method: options.method || "GET",
      headers: options.body ? { "content-type": "application/json" } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: "no-store",
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!response.ok) {
      const message =
        data && typeof data === "object" && typeof data.error === "string"
          ? data.error
          : `Error ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  const PLATFORM_LABEL = { tiktok: "TikTok", twitch: "Twitch", kick: "Kick", youtube: "YouTube" };

  // ---- Catálogo centralizado de iconos de plataforma (SVG oficial, ver sprite en multichat.html) ----
  const SVG_NS_LOCAL = "http://www.w3.org/2000/svg";
  const PLATFORM_SYMBOL = {
    tiktok: "#icon-tiktok",
    twitch: "#icon-twitch",
    kick: "#icon-kick",
    youtube: "#icon-youtube",
    obs: "#icon-obs",
  };
  function platformIconEl(platform, size = 11) {
    const ref = PLATFORM_SYMBOL[platform];
    if (!ref) return null;
    const svg = document.createElementNS(SVG_NS_LOCAL, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(SVG_NS_LOCAL, "use");
    use.setAttribute("href", ref);
    svg.appendChild(use);
    return svg;
  }
  function platformTagEl(platform, label) {
    const tag = el("span", `platform-tag ${platform}`);
    const icon = platformIconEl(platform);
    if (icon) tag.appendChild(icon);
    tag.appendChild(document.createTextNode(label || PLATFORM_LABEL[platform] || platform));
    return tag;
  }

  const STATE_LABEL = {
    disconnected: "Desconectado",
    initializing: "Iniciando",
    authenticating: "Autenticando",
    connecting: "Conectando",
    connected: "Conectado",
    reconnecting: "Reconectando",
    waiting: "Esperando",
    error: "Error",
    disabled: "Desactivado",
  };

  const VIEW_META = {
    inicio: ["Inicio", "Estado general de tus transmisiones y del servidor local."],
    hud: ["HUD Flotante", "Ventana flotante y transparente con el feed y los espectadores en vivo."],
    chat: ["Multichat", "TikTok, Twitch, Kick y YouTube en una sola línea temporal."],
    alertas: ["Alertas y eventos", "Reglas unificadas y eventos especiales en tiempo real."],
    obs: ["OBS Studio", "Conexión WebSocket, escenas y overlays."],
    stats: ["Estadísticas", "Actividad real recibida durante esta sesión."],
    points: ["Puntos y rankings", "Lealtad de la comunidad de TikTok."],
    interactividad: ["Interactividad", "Encuestas por chat, ruleta de premios y tienda de canjes."],
    config: ["Configuración", "Cuentas, conexiones, chat, apariencia y almacenamiento."],
    updates: ["Actualizaciones", "Compara con GitHub, descarga e instala el instalador de Windows."],
  };

  // ---------- Navigation ----------
  // The sidebar groups sections in collapsible categories. Opening a view also opens
  // its category (accordion: only one category expanded at a time).
  function setCategory(cat, open) {
    const toggle = cat.querySelector(".nav-cat-toggle");
    const items = cat.querySelector(".nav-cat-items");
    cat.classList.toggle("is-open", open);
    if (toggle) toggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (items) items.hidden = !open;
  }

  function syncNavCats(view) {
    const active = document.querySelector(`#nav [data-view="${view}"]`);
    document.querySelectorAll("#nav .nav-cat").forEach((cat) => {
      const owns = Boolean(active && active.closest(".nav-cat") === cat);
      setCategory(cat, owns);
    });
  }

  function showView(view) {
    state.view = view;
    document.querySelectorAll("[data-panel]").forEach((panel) => {
      panel.classList.toggle("is-active", panel.dataset.panel === view);
    });
    document.querySelectorAll("#nav [data-view]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.view === view);
    });
    syncNavCats(view);
    const meta = VIEW_META[view] || VIEW_META.inicio;
    $("view-title").textContent = meta[0];
    $("view-subtitle").textContent = meta[1];
    if (view === "points") loadPoints();
    if (view === "hud") {
      void loadHudConfig();
      startHudSync();
    } else stopHudSync();
    if (view === "interactividad") void loadInteractivity();
    if (view === "obs" && state.status && state.status.obs.state === "connected") loadScenes();
    if (view === "obs") mountOverlayPreview();
    else unloadOverlayPreview();
    if (view === "updates") void renderUpdates();
    else stopUpdatesPoll();
  }

  document.querySelectorAll("#nav [data-view]").forEach((button) => {
    button.addEventListener("click", () => showView(button.dataset.view));
  });
  document.querySelectorAll("#nav .nav-cat-toggle").forEach((toggle) => {
    toggle.addEventListener("click", () => {
      // The updates category doubles as a section link: opening it shows the panel.
      if (toggle.dataset.catView) {
        showView(toggle.dataset.catView);
        return;
      }
      const cat = toggle.closest(".nav-cat");
      if (!cat) return;
      const opening = !cat.classList.contains("is-open");
      document.querySelectorAll("#nav .nav-cat").forEach((other) => setCategory(other, false));
      if (opening) setCategory(cat, true);
    });
  });
  document.querySelectorAll("[data-goto]").forEach((button) => {
    button.addEventListener("click", () => showView(button.dataset.goto));
  });
  document.querySelectorAll("#config-tabs [data-config-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      document.querySelectorAll("#config-tabs [data-config-tab]").forEach((other) => {
        other.classList.toggle("is-active", other === button);
      });
      document.querySelectorAll("[data-config-panel]").forEach((panel) => {
        panel.classList.toggle("is-active", panel.dataset.configPanel === button.dataset.configTab);
      });
      if (button.dataset.configTab === "audio") void refreshAudioDevices();
    });
  });

  // ---------- Status ----------
  function platformState(status) {
    return status && status.state ? status.state : "disconnected";
  }

  function effectiveState(platform, status) {
    if (!status) return "disconnected";
    const enabled = platform === "obs" ? state.settings?.obs?.enabled : state.settings?.[platform]?.enabled;
    if (enabled === false) return "disabled";
    return platformState(status);
  }

  function stateDetail(status, value) {
    const attempt = status?.reconnectAttempts;
    switch (value) {
      case "initializing":
        return "Iniciando el servicio local…";
      case "authenticating":
        return "Esperando autorización de la plataforma…";
      case "connecting":
        return "Estableciendo conexión…";
      case "reconnecting":
        return `Reconectando${attempt ? ` · intento ${attempt}` : ""}…`;
      case "waiting":
        return "Esperando datos de la sesión.";
      case "error":
        return status?.error || "No se pudo establecer la conexión.";
      case "disabled":
        return "Desactivado en Configuración.";
      case "connected":
        return "Sesión activa.";
      default:
        return "Sin conexión.";
    }
  }

  function renderStatus() {
    const status = state.status;
    if (!status) return;
    renderTtsPanel(status);
    const tiktok = status.tiktok || {};
    const twitch = status.twitch || {};
    const kick = status.kick || {};
    const youtube = status.youtube || {};
    const obs = status.obs || {};
    const values = {
      tiktok: effectiveState("tiktok", tiktok),
      twitch: effectiveState("twitch", twitch),
      kick: effectiveState("kick", kick),
      youtube: effectiveState("youtube", youtube),
      obs: effectiveState("obs", obs),
    };

    const pill = (id, value, detail) => {
      const node = $(id);
      node.dataset.state = value;
      node.querySelector(".pill-state").textContent = STATE_LABEL[value] || value;
      node.title = detail;
      const label = node.querySelector(".pill-label")?.textContent || "";
      node.setAttribute("aria-label", `${label}: ${STATE_LABEL[value] || value}. ${detail}`);
    };
    pill("pill-tiktok", values.tiktok, stateDetail(tiktok, values.tiktok));
    pill("pill-twitch", values.twitch, stateDetail(twitch, values.twitch));
    pill("pill-kick", values.kick, stateDetail(kick, values.kick));
    pill("pill-youtube", values.youtube, stateDetail(youtube, values.youtube));
    pill("pill-obs", values.obs, stateDetail(obs, values.obs));

    const card = (prefix, value, note, channel) => {
      const badge = $(`home-${prefix}-state`);
      badge.textContent = STATE_LABEL[value] || value;
      badge.dataset.state = value;
      const channelId = prefix === "obs" ? "home-obs-scene" : `home-${prefix}-channel`;
      $(channelId).textContent = channel || (prefix === "obs" ? "Sin escena" : "Sin canal");
      $(`home-${prefix}-note`).textContent = note;
    };

    const tiktokNote =
      values.tiktok === "disabled"
        ? "TikTok está desactivado en Configuración. No se recibirán eventos hasta activarlo."
        : values.tiktok === "error"
          ? tiktok.error || "No se pudo conectar con TikTok."
          : values.tiktok === "connected"
            ? `Recibiendo eventos${tiktok.channel ? ` de ${tiktok.channel}` : ""}. TikTok es de solo lectura.`
            : values.tiktok === "reconnecting"
              ? `${stateDetail(tiktok, values.tiktok)} TikTok es de solo lectura.`
              : "Conexión de solo lectura. Los mensajes se reciben, no se envían.";
    card(
      "tiktok",
      values.tiktok,
      tiktokNote,
      tiktok.channel ||
        tiktok.account?.displayName ||
        (values.tiktok === "disabled" ? "Desactivado" : "Sin canal"),
    );

    const twitchNote =
      values.twitch === "disabled"
        ? "Twitch está desactivado en Configuración. El envío de chat y EventSub están apagados."
        : values.twitch === "error"
          ? twitch.error || "No se pudo conectar con Twitch."
          : values.twitch === "connected"
            ? twitch.warnings && twitch.warnings.length
              ? twitch.warnings.join(" · ")
              : `EventSub conectado${twitch.subscriptions?.length ? ` · ${twitch.subscriptions.length} suscripciones` : ""}. Envío por Helix disponible.`
            : "EventSub + envío por Helix con tu cuenta autorizada.";
    card(
      "twitch",
      values.twitch,
      twitchNote,
      twitch.channel ||
        twitch.account?.displayName ||
        (values.twitch === "disabled" ? "Desactivado" : "Sin canal"),
    );

    const kickNote =
      values.kick === "disabled"
        ? "Kick está desactivado en Configuración. No se recibirán eventos hasta activarlo."
        : values.kick === "error"
          ? kick.error || "No se pudo conectar con Kick."
          : values.kick === "connected"
            ? kick.warnings && kick.warnings.length
              ? kick.warnings.join(" · ")
              : `Chat de Kick conectado${kick.channel ? ` · ${kick.channel}` : ""}. Solo lectura.`
            : "Chat en vivo por Pusher. Solo lectura: los mensajes se reciben, no se envían.";
    card(
      "kick",
      values.kick,
      kickNote,
      kick.channel || (values.kick === "disabled" ? "Desactivado" : "Sin canal"),
    );

    const youtubeNote =
      values.youtube === "disabled"
        ? "YouTube está desactivado en Configuración. No se recibirán eventos hasta activarlo."
        : values.youtube === "error"
          ? youtube.error || "No se pudo conectar con YouTube."
          : values.youtube === "connected"
            ? `Live Chat conectado${youtube.channel ? ` · ${youtube.channel}` : ""}. Super Chats y miembros incluidos. Solo lectura.`
            : "Live Chat por polling ligero (InnerTube). Incluye Super Chats y miembros.";
    card(
      "youtube",
      values.youtube,
      youtubeNote,
      youtube.channel || (values.youtube === "disabled" ? "Desactivado" : "Sin directo"),
    );

    const obsNote =
      values.obs === "disabled"
        ? "OBS está desactivado en Configuración. Los overlays siguen funcionando en el navegador de OBS."
        : values.obs === "error"
          ? obs.error || "No se pudo conectar con OBS WebSocket."
          : values.obs === "connected"
            ? `WebSocket conectado${obs.currentScene ? ` · escena actual: ${obs.currentScene}` : ""}.`
            : "Control por WebSocket v5. Los overlays siguen usando el navegador de OBS.";
    card(
      "obs",
      values.obs,
      obsNote,
      obs.currentScene || obs.url || (values.obs === "disabled" ? "Desactivado" : "Sin escena"),
    );

    $("obs-state-badge").textContent = STATE_LABEL[values.obs] || values.obs;
    $("obs-state-badge").dataset.state = values.obs;
    $("obs-connection-note").textContent =
      values.obs === "connected"
        ? `Conectado a ${obs.url || "OBS"}${obs.currentScene ? ` · escena actual: ${obs.currentScene}` : ""}`
        : values.obs === "disabled"
          ? "OBS está desactivado. Actívalo en Configuración para controlar escenas."
          : obs.error || "Conecta OBS WebSocket v5 para listar y cambiar escenas.";

    renderIssues();
    renderConnections();
    renderActionButtons(values);
    renderComposeState();
    updateServerBadge();
    renderSimulatorBanner();
    // The overlay URLs embed the connected channel (`username`) and token, so
    // regenerate them whenever the status (and thus the active session) changes.
    renderOverlayLinks();
    if (state.view === "obs") {
      if (values.obs === "connected") {
        renderScenes(obs.scenes || [], obs.currentScene);
        syncObsSceneList();
      } else renderScenes([], undefined);
    }
  }

  function renderActionButtons(values) {
    const busyStates = new Set([
      "disabled",
      "connected",
      "connecting",
      "authenticating",
      "initializing",
      "reconnecting",
    ]);
    for (const platform of ["tiktok", "twitch", "kick", "youtube", "obs"]) {
      const value = values[platform];
      const connectDisabled = busyStates.has(value);
      const disconnectDisabled = value === "disabled" || value === "disconnected";
      document.querySelectorAll(`[data-action="${platform}-connect"]`).forEach((btn) => {
        btn.disabled = connectDisabled;
      });
      document.querySelectorAll(`[data-action="${platform}-disconnect"]`).forEach((btn) => {
        btn.disabled = disconnectDisabled;
      });
    }
    const refreshObs = $("obs-refresh");
    if (refreshObs) refreshObs.disabled = values.obs !== "connected";
  }

  function renderIssues() {
    const list = $("home-issues");
    list.replaceChildren();
    const issues = [];
    const ISSUE_LABEL = { tiktok: "TikTok", twitch: "Twitch", kick: "Kick", youtube: "YouTube" };
    for (const platform of ["tiktok", "twitch", "kick", "youtube"]) {
      const status = state.status?.[platform] || {};
      if (effectiveState(platform, status) === "disabled") continue;
      if (status.error) issues.push({ text: `${ISSUE_LABEL[platform]}: ${status.error}`, error: true });
      for (const warning of status.warnings || []) issues.push({ text: warning, error: false });
    }
    const obs = state.status?.obs || {};
    if (effectiveState("obs", obs) !== "disabled" && obs.error)
      issues.push({ text: `OBS: ${obs.error}`, error: true });
    $("home-issues-count").textContent = String(issues.length);
    if (issues.length === 0) {
      list.appendChild(el("p", "empty", "Todo en orden."));
      return;
    }
    for (const issue of issues.slice(0, 8))
      list.appendChild(el("div", `issue${issue.error ? " error" : ""}`, issue.text));
  }

  function renderConnections() {
    const list = $("connection-list");
    list.replaceChildren();
    const status = state.status || {};
    const rows = [
      ["tiktok", "TikTok", status.tiktok],
      ["twitch", "Twitch", status.twitch],
      ["kick", "Kick", status.kick],
      ["youtube", "YouTube Live", status.youtube],
      [
        "obs",
        "OBS Studio",
        {
          state: status.obs?.state,
          url: status.obs?.url,
          currentScene: status.obs?.currentScene,
          warnings: [],
          scopes: [],
        },
      ],
    ];
    for (const [key, name, platform] of rows) {
      const value = effectiveState(key, platform);
      const row = el("div", "connection");
      const info = el("div");
      info.appendChild(el("strong", "", name));
      const detail =
        value === "connected"
          ? platform.channel || platform.currentScene || platform.url || "Conectado"
          : value === "disabled"
            ? "Desactivado en Configuración"
            : stateDetail(platform, value);
      info.appendChild(el("small", "", detail));
      const badge = el("span", "badge", STATE_LABEL[value] || value);
      badge.dataset.state = value;
      row.append(info, badge);
      list.appendChild(row);
    }
  }

  function updateServerBadge() {
    $("server-dot").classList.toggle("is-live", state.serverOnline);
    $("server-label").textContent = state.serverOnline
      ? "Servidor local activo"
      : "Servidor local sin conexión";
    $("server-version").textContent = state.serverVersion ? `v${state.serverVersion}` : location.host;
  }

  // ---------- Compose ----------
  function renderComposeState() {
    const twitch = state.status?.twitch;
    const option = $("compose-target").querySelector('option[value="twitch"]');
    if (option) option.disabled = !(twitch && twitch.state === "connected");
    const tiktok = state.status?.tiktok;
    const tiktokOption = $("compose-target").querySelector('option[value="tiktok"]');
    if (tiktokOption) {
      tiktokOption.disabled = true;
      tiktokOption.textContent =
        tiktok && tiktok.state === "connected" ? "TikTok (solo lectura)" : "TikTok (no conectado)";
    }
    const note = $("compose-note");
    if (state.status?.twitch?.state === "connected") {
      note.textContent = "El mensaje se envía únicamente a la cuenta seleccionada.";
      $("compose-text").disabled = false;
      $("compose-send").disabled = false;
    } else if (tiktok && tiktok.state === "connected") {
      note.textContent = "TikTok LIVE es de solo lectura: conéctalo para recibir, no para enviar.";
      $("compose-text").disabled = false;
    } else {
      note.textContent = "Conecta una cuenta para recibir eventos. El envío solo está disponible en Twitch.";
    }
  }

  $("composer").addEventListener("submit", async (event) => {
    event.preventDefault();
    const target = $("compose-target").value;
    const message = $("compose-text").value.trim();
    if (!target) return toast("Selecciona una cuenta de destino.", "error");
    if (target !== "twitch") return toast("TikTok no admite envío de chat en esta aplicación.", "error");
    if (!message) return;
    if (message.length > 500) return toast("El mensaje no puede superar 500 caracteres.", "error");
    const button = $("compose-send");
    button.disabled = true;
    try {
      const result = await api("/api/multichat/twitch/messages", { method: "POST", body: { message } });
      if (result && result.ok) {
        $("compose-text").value = "";
        toast("Mensaje enviado a Twitch.", "ok");
      } else {
        toast(
          `Twitch no aceptó el mensaje: ${result?.dropped || result?.error || "motivo desconocido"}`,
          "error",
        );
      }
    } catch (error) {
      toast(error.message, "error");
    } finally {
      button.disabled = false;
    }
  });

  // ---------- Chat ----------
  const MESSAGE_TYPES = new Set(["chat", "chatDelete"]);
  const GIFT_TYPES = new Set(["gift", "giftSubscribe", "bits"]);
  const FOLLOW_TYPES = new Set(["follow"]);
  const SUB_TYPES = new Set(["subscribe", "resubscribe", "giftSubscribe"]);

  function eventCategory(type) {
    if (MESSAGE_TYPES.has(type)) return "messages";
    if (GIFT_TYPES.has(type)) return "gifts";
    if (FOLLOW_TYPES.has(type)) return "follows";
    if (SUB_TYPES.has(type)) return "subs";
    return "special";
  }

  function eventText(event) {
    const user =
      event.user?.displayName ||
      event.user?.username ||
      (state.settings?.alertLanguage === "en" ? "Someone" : "Alguien");
    const en = state.settings?.alertLanguage === "en";
    switch (event.type) {
      case "gift":
        return {
          icon: "◆",
          title: en
            ? `${user} sent ${event.gift.count}× ${event.gift.name}`
            : `${user} envió ${event.gift.count}× ${event.gift.name}`,
          sub: en ? `${event.gift.totalCoins} coins` : `${event.gift.totalCoins} monedas`,
        };
      case "giftSubscribe":
        return {
          icon: "★",
          title: en
            ? `${event.gifter?.displayName || user || "Anonymous"} gifted ${event.count} subscription(s)`
            : `${event.gifter?.displayName || user || "Anónimo"} regaló ${event.count} suscripción(es)`,
          sub: event.tier || "",
        };
      case "bits":
        return {
          icon: "✦",
          title: en ? `${user} sent ${event.bits} bits` : `${user} envió ${event.bits} bits`,
          sub: event.message || "",
        };
      case "follow":
        return {
          icon: "＋",
          title: en ? `${user} started following you` : `${user} empezó a seguirte`,
          sub: "",
        };
      case "share":
        return {
          icon: "↗",
          title: en ? `${user} shared the stream` : `${user} compartió la transmisión`,
          sub: "",
        };
      case "join":
        return { icon: "→", title: en ? `${user} joined the channel` : `${user} entró al canal`, sub: "" };
      case "subscribe":
        return {
          icon: "★",
          title: en ? `${user} subscribed` : `${user} se suscribió`,
          sub: event.tier || "",
        };
      case "resubscribe":
        return {
          icon: "★",
          title: en ? `${user} renewed ${event.months} month(s)` : `${user} renovó ${event.months} mes(es)`,
          sub: event.message || "",
        };
      case "raid":
        return {
          icon: "⚑",
          title: en
            ? `${user} raided with ${event.viewers} viewers`
            : `${user} hizo raid con ${event.viewers} espectadores`,
          sub: "",
        };
      case "like":
        return {
          icon: "♥",
          title: en ? `${user} sent ${event.count} likes` : `${user} envió ${event.count} likes`,
          sub: `Total ${event.total}`,
        };
      case "viewers":
        return {
          icon: "◉",
          title: en ? `${event.viewers} viewers` : `${event.viewers} espectadores`,
          sub: "",
        };
      case "question":
        return { icon: "?", title: en ? `${user} asked` : `${user} preguntó`, sub: event.question };
      case "chatDelete":
        return {
          icon: "✕",
          title: en ? "Messages removed" : "Mensajes eliminados",
          sub: en
            ? `${event.messageIds.length || event.userIds.length} reference(s)`
            : `${event.messageIds.length || event.userIds.length} referencia(s)`,
        };
      case "moderation":
        return {
          icon: "⛔",
          title: en ? `Moderation: ${event.action}` : `Moderación: ${event.action}`,
          sub: event.targetDisplayName || event.reason || "",
        };
      case "streamEnd":
        return { icon: "■", title: en ? "Stream ended" : "Fin de transmisión", sub: event.reason };
      default:
        return { icon: "•", title: event.text || event.originalType || event.type, sub: "" };
    }
  }

  function passesFilter(event) {
    if (state.platform !== "all" && event.platform !== state.platform) return false;
    if (state.typeFilter !== "all" && eventCategory(event.type) !== state.typeFilter) return false;
    if (event.type === "join" && state.settings?.chat?.showJoins === false) return false;
    if (event.type === "viewers" && state.settings?.chat?.showViewerCounts !== true) return false;
    if (state.search) {
      const needle = state.search.toLowerCase();
      const haystack = [
        event.user?.displayName,
        event.user?.username,
        event.message?.text,
        event.type === "gift" ? event.gift.name : "",
        event.type === "bits" ? event.message : "",
        event.type === "question" ? event.question : "",
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  }

  function showTimestamps() {
    return state.settings?.chat?.timestamps !== false && document.documentElement.dataset.hidetimes !== "1";
  }

  function appendFragments(container, event) {
    const fragments = event.message?.fragments?.length
      ? event.message.fragments
      : [{ type: "text", text: event.message?.text || "" }];
    for (const fragment of fragments) {
      if (fragment.type === "emote" && fragment.imageUrl) {
        const img = el("img", "emote");
        img.src = fragment.imageUrl;
        img.alt = fragment.text || "emote";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        img.addEventListener("error", () => img.replaceWith(document.createTextNode(fragment.text || "")));
        container.appendChild(img);
      } else if (fragment.type === "mention") {
        container.appendChild(el("span", "frag-mention", fragment.text || `@${fragment.username || ""}`));
      } else if (fragment.type === "cheermote") {
        const span = el("span", "frag-bits");
        span.append(
          document.createTextNode(fragment.text || ""),
          el("small", "", ` (${fragment.bits} bits)`),
        );
        container.appendChild(span);
      } else {
        container.appendChild(document.createTextNode(fragment.text || ""));
      }
    }
  }

  function chatRow(event) {
    const row = el("div", event.simulated ? "chat-line is-simulated" : "chat-line");
    const avatar = el("img", "avatar");
    if (event.user?.avatarUrl) {
      avatar.src = event.user.avatarUrl;
      avatar.alt = "";
      avatar.loading = "lazy";
      avatar.referrerPolicy = "no-referrer";
      avatar.addEventListener("error", () =>
        avatar.replaceWith(
          el("div", "avatar avatar-fallback", (event.user.displayName || "?").slice(0, 1).toUpperCase()),
        ),
      );
    } else {
      row.appendChild(
        el("div", "avatar avatar-fallback", (event.user?.displayName || "?").slice(0, 1).toUpperCase()),
      );
    }
    if (event.user?.avatarUrl) row.appendChild(avatar);
    const body = el("div", "chat-body");
    const meta = el("div", "chat-meta");
    meta.appendChild(platformTagEl(event.platform, PLATFORM_LABEL[event.platform] || event.platform));
    if (event.simulated) meta.appendChild(el("span", "test-badge", "PRUEBA"));
    for (const badge of event.user?.badges || []) {
      const level =
        badge.setId === "gifter-level"
          ? badge.label
          : badge.label || (badge.id === "1" ? badge.setId : `${badge.setId} ${badge.id}`);
      if (level) meta.appendChild(el("span", "user-badge", level));
    }
    const name = el("span", "chat-name", event.user?.displayName || event.user?.username || "Anónimo");
    if (event.user?.color) name.style.color = event.user.color;
    meta.appendChild(name);
    if (showTimestamps())
      meta.appendChild(
        el(
          "span",
          "chat-time",
          new Date(event.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        ),
      );
    body.appendChild(meta);
    const text = el("div", "chat-text");
    appendFragments(text, event);
    body.appendChild(text);
    row.appendChild(body);
    return row;
  }

  function specialRow(event) {
    const info = eventText(event);
    const row = el("div", event.simulated ? "event-line is-simulated" : "event-line");
    row.appendChild(el("div", "event-icon", info.icon));
    const main = el("div", "event-main");
    const title = el("div", "event-title");
    title.appendChild(document.createTextNode(info.title));
    if (event.simulated) title.appendChild(el("span", "test-badge", "PRUEBA"));
    main.appendChild(title);
    if (info.sub) main.appendChild(el("div", "event-sub", info.sub));
    row.appendChild(main);
    if (showTimestamps())
      row.appendChild(
        el(
          "span",
          "event-time",
          new Date(event.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        ),
      );
    return row;
  }

  function eventNode(event) {
    if (event.type === "chat") return chatRow(event);
    return specialRow(event);
  }

  function renderChat() {
    const list = $("chat-list");
    const visible = state.events.filter(passesFilter);
    list.replaceChildren();
    if (visible.length === 0) {
      list.appendChild(
        el(
          "p",
          "empty",
          state.events.length
            ? "Ningún evento coincide con los filtros."
            : "Esperando eventos de TikTok o Twitch…",
        ),
      );
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const event of visible) fragment.appendChild(eventNode(event));
    list.appendChild(fragment);
    if (state.autoscroll && !state.paused) list.scrollTop = list.scrollHeight;
  }

  function trimEvents() {
    const limit = Math.max(100, Math.min(5000, Number(state.settings?.chat?.historyLimit) || 1000));
    if (state.events.length > limit) {
      state.events.splice(0, state.events.length - limit);
      state.seen = new Set(state.events.map((event) => event.id));
    }
  }

  function addEvents(events) {
    const fresh = [];
    const lastBefore = state.events.length ? state.events[state.events.length - 1].timestamp : -Infinity;
    let outOfOrder = false;
    for (const event of events) {
      if (!event || !event.id || state.seen.has(event.id)) continue;
      state.seen.add(event.id);
      state.events.push(event);
      fresh.push(event);
      if (event.timestamp < lastBefore) outOfOrder = true;
    }
    if (fresh.length === 0) return;
    state.events.sort((a, b) => a.timestamp - b.timestamp);
    trimEvents();
    const list = $("chat-list");
    if (outOfOrder || list.querySelector(".empty")) renderChat();
    else {
      for (const event of fresh.filter(passesFilter)) list.appendChild(eventNode(event));
      while (list.childElementCount > state.events.length) list.firstElementChild?.remove();
      if (state.autoscroll && !state.paused) list.scrollTop = list.scrollHeight;
    }
    renderSimulatorBanner();
    renderCounters();
    renderHomeFeed();
    renderAlertFeed();
    renderActivity();
    renderStats();
  }

  function renderCounters() {
    const real = state.events.filter((event) => !event.simulated);
    const count = (types) => real.filter((event) => types.has(event.type)).length;
    const byPlatform = (types, platform) =>
      real.filter((event) => event.platform === platform && types.has(event.type)).length;
    const messages = new Set(["chat"]);
    const gifts = new Set(["gift", "giftSubscribe", "bits"]);
    const follows = new Set(["follow"]);
    const subs = new Set(["subscribe", "resubscribe", "giftSubscribe"]);
    const split = (types) => {
      const parts = [
        ["tiktok", "TikTok"],
        ["twitch", "Twitch"],
        ["kick", "Kick"],
        ["youtube", "YouTube"],
      ].map(([platform, label]) => `${label} ${byPlatform(types, platform)}`);
      return parts.join(" · ");
    };
    $("count-messages").textContent = String(count(messages));
    $("count-messages-split").textContent = split(messages);
    $("count-gifts").textContent = String(count(gifts));
    $("count-gifts-split").textContent = split(gifts);
    $("count-follows").textContent = String(count(follows));
    $("count-follows-split").textContent = split(follows);
    $("count-subs").textContent = String(count(subs));
    $("count-subs-split").textContent = split(subs);
  }

  function renderHomeFeed() {
    const feed = $("home-feed");
    feed.replaceChildren();
    const messages = state.events.filter((event) => !event.simulated && event.type === "chat").slice(-8);
    if (messages.length === 0) {
      feed.appendChild(el("p", "empty", "Aún no hay mensajes. Conecta una cuenta para empezar."));
      return;
    }
    for (const event of messages) {
      const line = el("div", "mini-line");
      line.appendChild(el("span", "who", event.user?.displayName || event.user?.username || "Anónimo"));
      line.appendChild(el("span", "what", event.message?.text || ""));
      line.appendChild(
        el(
          "span",
          "chat-time",
          new Date(event.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        ),
      );
      feed.appendChild(line);
    }
  }

  function renderAlertFeed() {
    const feed = $("alert-feed");
    feed.replaceChildren();
    const specials = state.events.filter((event) => eventCategory(event.type) !== "messages").slice(-10);
    if (specials.length === 0) {
      feed.appendChild(el("p", "empty", "Sin eventos especiales."));
      return;
    }
    for (const event of specials) {
      const info = eventText(event);
      const line = el("div", event.simulated ? "mini-line is-simulated" : "mini-line");
      line.appendChild(el("span", "who", info.icon));
      const what = el("span", "what", info.title);
      if (event.simulated) what.appendChild(el("span", "test-badge", "PRUEBA"));
      line.appendChild(what);
      feed.appendChild(line);
    }
  }

  function renderActivity() {
    const container = $("home-activity");
    container.replaceChildren();
    const real = state.events.filter((event) => !event.simulated);
    const counts = new Map();
    for (const event of real) counts.set(event.type, (counts.get(event.type) || 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    $("home-activity-total").textContent = `${real.length} eventos`;
    if (top.length === 0) {
      container.appendChild(el("p", "empty", "Sin actividad todavía."));
      return;
    }
    const max = top[0][1] || 1;
    for (const [type, value] of top) {
      const row = el("div", "activity-row");
      row.appendChild(el("span", "", type));
      const bar = el("div", "bar");
      const fill = el("span");
      fill.style.width = `${Math.round((value / max) * 100)}%`;
      bar.appendChild(fill);
      row.append(bar, el("span", "", String(value)));
      container.appendChild(row);
    }
  }

  function renderStats() {
    const real = state.events.filter((event) => !event.simulated);
    $("stats-total").textContent = String(real.length);
    const viewers = real.filter((event) => event.type === "viewers").map((event) => event.viewers);
    $("stats-viewers").textContent = viewers.length ? String(Math.max(...viewers)) : "—";
    // Bits (Twitch) + Super Chats (YouTube) - using gift.totalCoins for YouTube Super Chats
    const bitsSum = real
      .filter((event) => event.type === "bits")
      .reduce((sum, event) => sum + (event.bits ?? 0), 0);
    const superChatSum = real
      .filter((event) => event.platform === "youtube" && event.type === "gift")
      .reduce((sum, event) => sum + (event.gift?.totalCoins ?? 0), 0);
    $("stats-bits").textContent = String(bitsSum + superChatSum);
    // Coins: TikTok gifts + Kick gifts (using totalCoins for both)
    const coinsSum = real
      .filter((event) => event.type === "gift" && (event.platform === "tiktok" || event.platform === "kick"))
      .reduce((sum, event) => sum + (event.gift?.totalCoins ?? 0), 0);
    $("stats-coins").textContent = String(coinsSum);

    const rows = [
      ["Mensajes", new Set(["chat"])],
      ["Regalos / Super Chats", new Set(["gift"])],
      ["Bits / Super Chats", new Set(["bits"])],
      ["Subs regaladas", new Set(["giftSubscribe"])],
      ["Suscripciones / Membresías", new Set(["subscribe", "resubscribe"])],
      ["Follows / Seguidores", new Set(["follow"])],
      ["Raids", new Set(["raid"])],
      ["Likes", new Set(["like"])],
      ["Shares / Compartidos", new Set(["share"])],
      ["Entradas", new Set(["join"])],
      ["Preguntas", new Set(["question"])],
    ];
    const tbody = $("stats-table").querySelector("tbody");
    tbody.replaceChildren();
    for (const [label, types] of rows) {
      const tiktok = real.filter((event) => event.platform === "tiktok" && types.has(event.type)).length;
      const twitch = real.filter((event) => event.platform === "twitch" && types.has(event.type)).length;
      const kick = real.filter((event) => event.platform === "kick" && types.has(event.type)).length;
      const youtube = real.filter((event) => event.platform === "youtube" && types.has(event.type)).length;
      const total = tiktok + twitch + kick + youtube;
      if (total === 0) continue;
      const tr = el("tr");
      tr.append(
        el("td", "", label),
        el("td", "", String(tiktok)),
        el("td", "", String(twitch)),
        el("td", "", String(kick)),
        el("td", "", String(youtube)),
        el("td", "", String(total)),
      );
      tbody.appendChild(tr);
    }
    if (!tbody.childElementCount) {
      const tr = el("tr");
      const td = el("td", "muted", "Sin datos todavía.");
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    const bars = $("stats-bars");
    bars.replaceChildren();
    const counts = new Map();
    for (const event of real) counts.set(event.type, (counts.get(event.type) || 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (!top.length) {
      bars.appendChild(el("p", "empty", "Sin datos todavía."));
      return;
    }
    const max = top[0][1] || 1;
    for (const [type, value] of top) {
      const row = el("div", "activity-row");
      row.appendChild(el("span", "", type));
      const bar = el("div", "bar");
      const fill = el("span");
      fill.style.width = `${Math.round((value / max) * 100)}%`;
      bar.appendChild(fill);
      row.append(bar, el("span", "", String(value)));
      bars.appendChild(row);
    }
  }

  function renderAllChat() {
    state.seen = new Set(state.events.map((event) => event.id));
    renderChat();
    renderSimulatorBanner();
    renderCounters();
    renderHomeFeed();
    renderAlertFeed();
    renderActivity();
    renderStats();
  }

  $("chat-list").addEventListener("scroll", () => {
    const list = $("chat-list");
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 50;
    if (!nearBottom && state.autoscroll) {
      state.paused = true;
      $("chat-paused").hidden = false;
    } else if (nearBottom && state.paused) {
      state.paused = false;
      $("chat-paused").hidden = true;
    }
  });
  $("chat-resume").addEventListener("click", () => {
    state.paused = false;
    $("chat-paused").hidden = true;
    const list = $("chat-list");
    list.scrollTop = list.scrollHeight;
  });
  $("chat-paused").hidden = true;
  $("chat-clear").addEventListener("click", () => {
    state.events = [];
    state.seen.clear();
    renderAllChat();
    toast("Chat limpiado solo en esta vista.");
  });
  $("chat-search").addEventListener("input", (event) => {
    state.search = event.target.value.trim();
    renderChat();
  });
  document.querySelectorAll("#platform-filter button").forEach((button) => {
    button.addEventListener("click", () => {
      state.platform = button.dataset.platform;
      document
        .querySelectorAll("#platform-filter button")
        .forEach((other) => other.classList.toggle("is-active", other === button));
      renderChat();
    });
  });
  document.querySelectorAll("#type-filter button").forEach((button) => {
    button.addEventListener("click", () => {
      state.typeFilter = button.dataset.type;
      document
        .querySelectorAll("#type-filter button")
        .forEach((other) => other.classList.toggle("is-active", other === button));
      renderChat();
    });
  });

  // ---------- Local event simulator ----------
  const SIM_TYPES = {
    tiktok: ["chat", "follow", "gift", "like", "share", "join", "question", "viewers", "streamEnd"],
    twitch: [
      "chat",
      "chatDelete",
      "follow",
      "gift",
      "subscribe",
      "resubscribe",
      "giftSubscribe",
      "bits",
      "raid",
      "moderation",
      "viewers",
      "question",
      "system",
      "streamEnd",
    ],
  };

  function renderSimulatorBanner() {
    const banner = $("test-banner");
    if (!banner) return;
    const simulated = state.events.filter((event) => event.simulated);
    const visible = simulated.length > 0;
    banner.hidden = !visible;
    $("test-banner-count").textContent =
      `${simulated.length} evento${simulated.length === 1 ? "" : "s"} de prueba en la vista`;
    state.simulation.count = simulated.length;
    if (!visible) state.simulation.active = false;
  }

  function syncSimFields() {
    const type = $("sim-type").value;
    document.querySelectorAll("#simulator .sim-field").forEach((field) => {
      const types = (field.dataset.types || "").split(/\s+/).filter(Boolean);
      field.hidden = !types.includes(type);
    });
  }

  function syncSimTypes() {
    const platform = $("sim-platform").value;
    const allowed = SIM_TYPES[platform] || SIM_TYPES.twitch;
    const select = $("sim-type");
    let firstEnabled = null;
    for (const option of select.options) {
      option.disabled = !allowed.includes(option.value);
      if (!option.disabled && firstEnabled === null) firstEnabled = option;
    }
    if (!select.selectedOptions[0] || select.selectedOptions[0].disabled) {
      if (firstEnabled) select.value = firstEnabled.value;
    }
    syncSimFields();
  }

  function openSimulator(open) {
    $("simulator").hidden = !open;
    $("sim-open").setAttribute("aria-expanded", String(open));
    if (open) {
      state.simulation.active = true;
      syncSimTypes();
      $("sim-username").focus();
    } else {
      renderSimulatorBanner();
    }
  }

  function simulationPayload() {
    const integer = (id, fallback) => {
      const value = Number($(id).value);
      return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
    };
    const text = (id) => $(id).value.trim();
    const message = text("sim-message");
    const payload = {
      platform: $("sim-platform").value,
      type: $("sim-type").value,
      isModerator: $("sim-moderator").checked,
      live: true,
    };
    const username = text("sim-username");
    const displayName = text("sim-display");
    if (username) payload.username = username;
    if (displayName) payload.displayName = displayName;
    if (message) payload.message = message;
    if (payload.type === "gift") {
      const giftName = text("sim-gift-name");
      if (giftName) payload.giftName = giftName;
      payload.giftCount = integer("sim-gift-count", 1);
      payload.giftCoins = integer("sim-gift-coins", 1);
    }
    if (payload.type === "bits") payload.bits = integer("sim-bits", 100);
    if (payload.type === "like" || payload.type === "giftSubscribe") {
      payload.count = integer("sim-count", 1);
    }
    if (payload.type === "raid" || payload.type === "viewers") {
      payload.viewers = integer("sim-viewers", 10);
    }
    if (payload.type === "subscribe" || payload.type === "resubscribe" || payload.type === "giftSubscribe") {
      const tier = text("sim-tier");
      if (tier) payload.tier = tier;
      payload.months = integer("sim-months", 1);
    }
    return payload;
  }

  async function generateSimulation(times) {
    const status = $("sim-status");
    const buttons = [$("sim-generate"), $("sim-burst")];
    buttons.forEach((button) => {
      button.disabled = true;
    });
    status.textContent = "Generando eventos de prueba (pipeline real)…";
    const events = [];
    let matched = 0;
    let lastError = "";
    try {
      for (let index = 0; index < times; index += 1) {
        try {
          const result = await api("/api/multichat/simulate", { method: "POST", body: simulationPayload() });
          if (result?.event) events.push(result.event);
          matched += Number(result?.matched) || 0;
          recordRuleActions(result?.actions, true);
        } catch (error) {
          lastError = error.message;
        }
      }
      if (events.length > 0) {
        state.simulation.active = true;
        addEvents(events);
      }
      status.textContent = `${events.length} evento(s) generado(s) · ${matched} regla(s) activada(s)${lastError ? ` · ${lastError}` : ""}`;
      if (lastError) toast(lastError, "error");
      renderSimulatorBanner();
    } finally {
      buttons.forEach((button) => {
        button.disabled = false;
      });
    }
  }

  function clearSimulatedEvents() {
    const before = state.events.length;
    state.events = state.events.filter((event) => !event.simulated);
    if (before !== state.events.length) {
      state.seen = new Set(state.events.map((event) => event.id));
      renderAllChat();
    }
  }

  $("sim-open").addEventListener("click", () => openSimulator(true));
  $("sim-close").addEventListener("click", () => openSimulator(false));
  $("sim-platform").addEventListener("change", syncSimTypes);
  $("sim-type").addEventListener("change", syncSimFields);
  $("sim-generate").addEventListener("click", () => {
    void generateSimulation(1);
  });
  $("sim-burst").addEventListener("click", () => {
    void generateSimulation(5);
  });
  $("sim-clear").addEventListener("click", () => {
    clearSimulatedEvents();
    $("sim-status").textContent = "Eventos de prueba eliminados.";
    toast("Eventos de prueba eliminados. Los datos reales no se tocaron.");
  });
  $("sim-status").setAttribute("aria-live", "polite");
  $("test-clear").addEventListener("click", () => {
    clearSimulatedEvents();
    toast("Eventos de prueba eliminados. Los datos reales no se tocaron.");
  });
  $("test-exit").addEventListener("click", () => {
    clearSimulatedEvents();
    openSimulator(false);
    $("test-banner").hidden = true;
    toast("Modo de prueba desactivado. Vista normal restaurada.");
  });
  syncSimTypes();

  // ---------- Local TTS playback (browser / `bun run dev`) ----------
  // The installed desktop app plays rule speech in its hidden player webview. A normal
  // browser has no such player, so the dashboard speaks the queue itself. `__tikliveTauri`
  // only exists inside the desktop shell, which keeps both from playing at once.
  const IS_DESKTOP_APP = Boolean(window.__tikliveTauri);
  const ttsPlayer = {
    queue: [],
    playing: false,
    pausedForGesture: false,
    muted: false,
    finish: null,
    unlockBound: false,
    lastError: "",
    lastToastAt: 0,
  };

  function ttsReport(message) {
    console.error("tiklive tts:", message);
    if (ttsPlayer.lastError === message) return;
    ttsPlayer.lastError = message;
    const now = Date.now();
    if (now - ttsPlayer.lastToastAt < 4000) return;
    ttsPlayer.lastToastAt = now;
    toast(message, "error");
  }

  function ttsRequireGesture() {
    ttsPlayer.pausedForGesture = true;
    ttsReport("El navegador bloqueó el audio. Haz clic o pulsa una tecla para activar la lectura TTS.");
    ttsBindUnlock();
  }

  function ttsBindUnlock() {
    if (ttsPlayer.unlockBound) return;
    ttsPlayer.unlockBound = true;
    const unlock = () => {
      if (!ttsPlayer.pausedForGesture && !ttsPlayer.queue.length) return;
      ttsPlayer.pausedForGesture = false;
      ttsPlayer.lastError = "";
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          const context = new AudioCtx();
          void context
            .resume()
            .then(() => {
              const source = context.createBufferSource();
              source.buffer = context.createBuffer(1, 1, 22050);
              source.connect(context.destination);
              source.start(0);
              setTimeout(() => void context.close(), 100);
            })
            .catch(() => {});
        }
      } catch {
        /* priming is best-effort */
      }
      if (!ttsPlayer.playing) void ttsPump();
    };
    document.addEventListener("pointerdown", unlock, { capture: true });
    document.addEventListener("keydown", unlock, { capture: true });
  }

  async function ttsFindVoice(synth, name) {
    if (!synth.getVoices().length) {
      await new Promise((resolve) => {
        let timer;
        const done = () => {
          clearTimeout(timer);
          synth.removeEventListener("voiceschanged", done);
          resolve();
        };
        timer = setTimeout(done, 1000);
        synth.addEventListener("voiceschanged", done);
      });
    }
    return synth.getVoices().find((voice) => voice.name === name);
  }

  function ttsEnqueueStep(step) {
    if (IS_DESKTOP_APP) return;
    if (!step || step.kind !== "speak" || ttsPlayer.muted) return;
    const text = typeof step.text === "string" ? step.text.trim() : "";
    if (!text) return;
    ttsPlayer.queue.push({ ...step, text });
    if (!ttsPlayer.playing && !ttsPlayer.pausedForGesture) void ttsPump();
  }

  function ttsStop() {
    if (ttsPlayer.finish) ttsPlayer.finish();
  }

  function ttsControl(action) {
    if (IS_DESKTOP_APP) return;
    if (action === "mute") {
      ttsPlayer.muted = true;
      ttsPlayer.queue.length = 0;
      ttsStop();
    } else if (action === "unmute") {
      ttsPlayer.muted = false;
    } else if (action === "skip") {
      ttsStop();
    } else if (action === "clear") {
      ttsPlayer.queue.length = 0;
      ttsStop();
    }
  }

  function ttsPiperError(url) {
    void (async () => {
      let message = "No se pudo reproducir la voz Piper. Revisa que el modelo esté instalado.";
      try {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) {
          const body = await response.text();
          try {
            const parsed = JSON.parse(body);
            if (typeof parsed?.error === "string") message = `Piper TTS: ${parsed.error}`;
          } catch {
            if (body.trim()) message = `Piper TTS (${response.status}): ${body.trim()}`;
          }
        } else {
          void response.body?.cancel();
        }
      } catch {
        /* keep the generic message */
      }
      ttsReport(message);
    })();
  }

  // One speak step at a time. `finish` ends it early when the queue is skipped, muted or cleared.
  function ttsPlayStep(step) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      let teardown = () => {};
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        teardown();
        if (ttsPlayer.finish === finish) ttsPlayer.finish = null;
        resolve();
      };
      ttsPlayer.finish = finish;

      if (typeof step.voice === "string" && step.voice.startsWith("piper:")) {
        const voice = step.voice.slice("piper:".length);
        if (!voice) return finish();
        const query = new URLSearchParams({
          voice,
          text: step.text,
          rate: String(step.rate ?? 1),
        });
        const url = withToken(`/api/tts/speak?${query}`);
        const audio = new Audio(url);
        audio.volume = Math.min(1, Math.max(0, Number(step.volume ?? 1)));
        timer = setTimeout(finish, Math.max(15000, step.text.length * 250));
        audio.addEventListener("ended", finish, { once: true });
        audio.addEventListener(
          "error",
          () => {
            ttsPiperError(url);
            finish();
          },
          { once: true },
        );
        audio.play().catch((error) => {
          if (error?.name === "NotAllowedError") {
            ttsPlayer.queue.unshift(step);
            ttsRequireGesture();
          } else if (error?.name !== "AbortError") {
            ttsReport(`No se pudo reproducir la voz Piper: ${error.message}`);
          }
          finish();
        });
        teardown = () => {
          audio.pause();
          audio.removeAttribute("src");
          audio.load();
        };
        return;
      }

      const synth = window.speechSynthesis;
      if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
        ttsReport("La síntesis de voz del sistema no está disponible en este navegador.");
        return finish();
      }
      const utterance = new SpeechSynthesisUtterance(step.text);
      utterance.rate = Math.min(2, Math.max(0.5, Number(step.rate ?? 1)));
      utterance.pitch = Math.min(2, Math.max(0, Number(step.pitch ?? 1)));
      utterance.volume = Math.min(1, Math.max(0, Number(step.volume ?? 1)));
      timer = setTimeout(
        () => {
          synth.cancel();
          finish();
        },
        Math.max(5000, step.text.length * 120),
      );
      utterance.addEventListener("end", finish);
      utterance.addEventListener("error", (event) => {
        if (event.error === "not-allowed") {
          ttsPlayer.queue.unshift(step);
          ttsRequireGesture();
        } else if (event.error !== "interrupted" && event.error !== "canceled") {
          ttsReport(`La voz del sistema falló: ${event.error}`);
        }
        finish();
      });
      const begin = () => {
        if (done) return;
        try {
          synth.speak(utterance);
        } catch (error) {
          ttsReport(`La voz del sistema falló: ${error.message}`);
          finish();
        }
      };
      if (step.voice) {
        ttsFindVoice(synth, step.voice)
          .then((voice) => {
            if (voice) utterance.voice = voice;
            begin();
          })
          .catch(begin);
      } else {
        begin();
      }
      teardown = () => synth.cancel();
    });
  }

  async function ttsPump() {
    if (ttsPlayer.playing) return;
    ttsPlayer.playing = true;
    try {
      while (ttsPlayer.queue.length && !ttsPlayer.muted && !ttsPlayer.pausedForGesture) {
        const step = ttsPlayer.queue.shift();
        await ttsPlayStep(step);
      }
    } finally {
      ttsPlayer.playing = false;
      if (ttsPlayer.queue.length && !ttsPlayer.muted && !ttsPlayer.pausedForGesture) {
        void ttsPump();
      }
    }
  }

  // ---------- WebSocket ----------
  function connectWs() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING))
      return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const tokenParam = TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : "";
    const url = `${proto}//${location.host}/ws/multichat?subscribe=1&replay=1${tokenParam}`;
    let socket;
    try {
      socket = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }
    state.ws = socket;
    socket.onopen = () => {
      state.serverOnline = true;
      state.wsAttempts = 0;
      updateServerBadge();
    };
    socket.onmessage = (message) => {
      let payload;
      try {
        payload = JSON.parse(message.data);
      } catch {
        return;
      }
      if (!payload || typeof payload !== "object") return;
      if (payload.type === "hello") {
        state.serverVersion = payload.serverVersion;
        updateServerBadge();
      } else if (payload.type === "snapshot") {
        state.events = Array.isArray(payload.events) ? payload.events : [];
        state.status = payload.status || state.status;
        renderAllChat();
        renderStatus();
      } else if (payload.type === "events") {
        addEvents(Array.isArray(payload.events) ? payload.events : []);
      } else if (payload.type === "status") {
        state.status = payload.status;
        renderStatus();
      } else if (payload.type === "action") {
        recordRuleActions([payload], false);
        const first = payload.steps && payload.steps[0];
        toast(`Alerta «${payload.ruleName}» disparada${first ? `: ${first.kind}` : ""}.`, "ok");
        for (const step of Array.isArray(payload.steps) ? payload.steps : []) ttsEnqueueStep(step);
      } else if (payload.type === "overlay.control") {
        if (payload.target === "tts") ttsControl(payload.action);
      } else if (payload.type === "soundboard.play") {
        flashPad(payload.padId);
      } else if (payload.type === "poll.update") {
        pollLive = payload.poll ?? null;
        renderPollPanel();
        if (state.obsPreviewOverlay === "poll") refreshOverlayPreview();
      } else if (payload.type === "wheel.spin") {
        if (payload.spin && Array.isArray(payload.spin.segments)) {
          wheelRows = payload.spin.segments.map((segment) => ({ ...segment }));
        }
        renderWheelResult(payload.spin);
        if (state.obsPreviewOverlay === "wheel") refreshOverlayPreview();
      } else if (payload.type === "error") {
        toast(payload.message || "Error del servidor", "error");
      }
    };
    socket.onerror = () => {
      state.serverOnline = false;
      updateServerBadge();
    };
    socket.onclose = () => {
      state.serverOnline = false;
      state.ws = null;
      updateServerBadge();
      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    state.wsAttempts += 1;
    const delay = Math.min(15000, 700 * 2 ** Math.min(state.wsAttempts, 5));
    setTimeout(connectWs, delay);
  }

  // ---------- Settings ----------
  function fillSettings() {
    const settings = state.settings;
    if (!settings) return;
    $("tiktok-username").value = settings.tiktok.username || "";
    $("twitch-client-id").value = settings.twitch.clientId || "";
    $("twitch-channel").value = settings.twitch.channel || "";
    $("twitch-enabled").checked = settings.twitch.enabled !== false;
    $("twitch-autoconnect").checked = settings.twitch.autoConnect === true;
    $("kick-channel").value = settings.kick?.channel || "";
    $("kick-channel-input").value = settings.kick?.channel || "";
    $("kick-enabled").checked = settings.kick?.enabled !== false;
    $("kick-autoconnect").checked = settings.kick?.autoConnect === true;
    $("youtube-source").value = settings.youtube?.source || "";
    $("youtube-source-input").value = settings.youtube?.source || "";
    $("youtube-enabled").checked = settings.youtube?.enabled !== false;
    $("youtube-autoconnect").checked = settings.youtube?.autoConnect === true;
    $("chat-history").value = String(settings.chat.historyLimit);
    $("chat-autoscroll").checked = settings.chat.autoScroll !== false;
    state.autoscroll = settings.chat.autoScroll !== false;
    $("chat-show-joins").checked = settings.chat.showJoins !== false;
    $("chat-show-viewers").checked = settings.chat.showViewerCounts === true;
    $("chat-timestamps").checked = settings.chat.timestamps !== false;
    $("chat-compact").checked = settings.chat.compact === true;
    $("obs-enabled").checked = settings.obs.enabled === true;
    $("obs-url").value = settings.obs.url || "ws://127.0.0.1:4455";
    $("obs-autoconnect").checked = settings.obs.autoConnect === true;
    $("obs-password").placeholder = settings.obs.hasPassword ? "Contraseña guardada" : "Sin contraseña";
    $("appearance-timestamps").checked = settings.chat.timestamps !== false;
    if (!state.pointsUsername) state.pointsUsername = settings.tiktok.username || "";
    renderOverlayLinks();
    renderComposeState();
  }

  async function loadSettings() {
    try {
      state.settings = await api("/api/multichat/settings");
      fillSettings();
      fillTtsSettings();
    } catch (error) {
      toast(`No se pudieron cargar los ajustes: ${error.message}`, "error");
    }
  }

  async function loadStatus() {
    try {
      state.status = await api("/api/multichat/status");
      renderStatus();
    } catch {
      state.serverOnline = false;
      updateServerBadge();
    }
  }

  async function loadHistory() {
    try {
      const data = await api("/api/multichat/history?limit=500");
      state.events = Array.isArray(data.events) ? data.events : [];
      state.status = data.status || state.status;
      renderAllChat();
      renderStatus();
    } catch {
      /* the WS snapshot will fill it */
    }
  }

  // ---------- Forms ----------
  function setFormState(form, status, text) {
    let node = form.querySelector(".save-state");
    if (!node) {
      node = el("p", "save-state");
      node.setAttribute("role", "status");
      node.setAttribute("aria-live", "polite");
      form.appendChild(node);
    }
    if (!status || !text) {
      node.hidden = true;
      node.textContent = "";
      delete node.dataset.state;
      return;
    }
    node.hidden = false;
    node.dataset.state = status;
    node.textContent = text;
  }

  $("tiktok-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const username = $("tiktok-username").value.trim();
    if (!username) {
      setFormState(form, "error", "Escribe un usuario o enlace de TikTok LIVE.");
      $("tiktok-username").focus();
      return toast("Escribe un usuario de TikTok.", "error");
    }
    setFormState(form, "saving", "Iniciando conexión con TikTok…");
    try {
      state.status = await api("/api/multichat/tiktok", { method: "POST", body: { username } });
      renderStatus();
      await loadSettings();
      setFormState(form, "saved", "Conexión iniciada. El estado se actualizará en tiempo real.");
      toast("Conectando TikTok…", "ok");
    } catch (error) {
      setFormState(form, "error", error.message);
      toast(error.message, "error");
    }
  });

  $("twitch-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const clientId = $("twitch-client-id").value.trim();
    const channel = $("twitch-channel").value.trim();
    if (clientId.length > 64 || channel.length > 64) {
      const message = "El Client ID y el canal admiten como máximo 64 caracteres.";
      setFormState(form, "error", message);
      return toast(message, "error");
    }
    setFormState(form, "saving", "Guardando configuración de Twitch…");
    try {
      state.settings = await api("/api/multichat/settings/twitch", {
        method: "PUT",
        body: {
          clientId,
          channel,
          enabled: $("twitch-enabled").checked,
          autoConnect: $("twitch-autoconnect").checked,
        },
      });
      fillSettings();
      setFormState(form, "saved", "Guardado. Si cambió la conexión, Twitch se reconectará automáticamente.");
      toast("Ajustes de Twitch guardados.", "ok");
    } catch (error) {
      setFormState(form, "error", error.message);
      toast(error.message, "error");
    }
  });

  $("kick-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const channel = $("kick-channel").value.trim();
    if (channel.length > 64) {
      const message = "El canal de Kick admite como máximo 64 caracteres.";
      setFormState(form, "error", message);
      return toast(message, "error");
    }
    setFormState(form, "saving", "Guardando configuración de Kick…");
    try {
      state.settings = await api("/api/multichat/settings/kick", {
        method: "PUT",
        body: {
          channel,
          enabled: $("kick-enabled").checked,
          autoConnect: $("kick-autoconnect").checked,
        },
      });
      fillSettings();
      await loadStatus();
      setFormState(form, "saved", "Guardado. Pulsa Conectar para abrir el chat de Kick.");
      toast("Ajustes de Kick guardados.", "ok");
    } catch (error) {
      setFormState(form, "error", error.message);
      toast(error.message, "error");
    }
  });

  $("youtube-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const source = $("youtube-source").value.trim();
    if (source.length > 300) {
      const message = "La URL o ID de YouTube admite como máximo 300 caracteres.";
      setFormState(form, "error", message);
      return toast(message, "error");
    }
    setFormState(form, "saving", "Guardando configuración de YouTube…");
    try {
      state.settings = await api("/api/multichat/settings/youtube", {
        method: "PUT",
        body: {
          source,
          enabled: $("youtube-enabled").checked,
          autoConnect: $("youtube-autoconnect").checked,
        },
      });
      fillSettings();
      await loadStatus();
      setFormState(form, "saved", "Guardado. Pulsa Conectar para abrir el Live Chat.");
      toast("Ajustes de YouTube guardados.", "ok");
    } catch (error) {
      setFormState(form, "error", error.message);
      toast(error.message, "error");
    }
  });

  // Enter en los inputs de las tarjetas de Inicio dispara la conexión.
  $("kick-card-form").addEventListener("submit", (event) => {
    event.preventDefault();
    document.querySelector('[data-action="kick-connect"]')?.click();
  });
  $("youtube-card-form").addEventListener("submit", (event) => {
    event.preventDefault();
    document.querySelector('[data-action="youtube-connect"]')?.click();
  });

  $("chat-settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const rawLimit = $("chat-history").value.trim();
    const historyLimit = Number(rawLimit);
    if (!rawLimit || !Number.isInteger(historyLimit) || historyLimit < 100 || historyLimit > 5000) {
      const message = "El historial debe ser un número entero entre 100 y 5000 mensajes.";
      setFormState(form, "error", message);
      $("chat-history").focus();
      return toast(message, "error");
    }
    setFormState(form, "saving", "Guardando preferencias del chat…");
    try {
      state.settings = await api("/api/multichat/settings/chat", {
        method: "PUT",
        body: {
          historyLimit,
          autoScroll: $("chat-autoscroll").checked,
          showJoins: $("chat-show-joins").checked,
          showViewerCounts: $("chat-show-viewers").checked,
          timestamps: $("chat-timestamps").checked,
          compact: $("chat-compact").checked,
        },
      });
      fillSettings();
      renderChat();
      setFormState(form, "saved", "Preferencias guardadas y aplicadas al chat.");
      toast("Ajustes del chat guardados.", "ok");
    } catch (error) {
      setFormState(form, "error", error.message);
      toast(error.message, "error");
    }
  });

  $("obs-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const url = $("obs-url").value.trim();
    if (!/^wss?:\/\/[^\s]+$/i.test(url)) {
      const message = "La URL de OBS debe comenzar con ws:// o wss:// (ej. ws://127.0.0.1:4455).";
      setFormState(form, "error", message);
      $("obs-url").focus();
      return toast(message, "error");
    }
    setFormState(form, "saving", "Guardando conexión de OBS…");
    const password = $("obs-password").value;
    const body = {
      enabled: $("obs-enabled").checked,
      url,
      autoConnect: $("obs-autoconnect").checked,
      clearPassword: $("obs-clear-password").checked,
      ...(password ? { password } : {}),
    };
    try {
      state.settings = await api("/api/multichat/settings/obs", { method: "PUT", body });
      $("obs-password").value = "";
      $("obs-clear-password").checked = false;
      fillSettings();
      setFormState(form, "saved", "Conexión de OBS guardada. Reconectando si cambió la configuración.");
      toast("Conexión de OBS guardada.", "ok");
    } catch (error) {
      setFormState(form, "error", error.message);
      toast(error.message, "error");
    }
  });

  $("twitch-authorize").addEventListener("click", async () => {
    try {
      const device = await api("/api/multichat/twitch/auth", { method: "POST" });
      state.authUri = device.verificationUri;
      $("device-code").textContent = device.userCode;
      $("auth-status").textContent = "Esperando autorización…";
      $("auth-dialog").showModal();
      openExternal(device.verificationUri);
      clearInterval(state.authTimer);
      state.authTimer = setInterval(pollAuth, 3000);
    } catch (error) {
      toast(error.message, "error");
    }
  });

  $("auth-open").addEventListener("click", () => {
    if (state.authUri) openExternal(state.authUri);
  });
  $("auth-dialog").addEventListener("close", () => {
    if (state.authTimer) {
      clearInterval(state.authTimer);
      state.authTimer = null;
    }
  });

  async function pollAuth() {
    try {
      const auth = await api("/api/multichat/twitch/auth");
      if (auth.status === "connected") {
        clearInterval(state.authTimer);
        state.authTimer = null;
        $("auth-dialog").close();
        toast(`Twitch autorizado como ${auth.account?.displayName || "tu cuenta"}.`, "ok");
        await loadStatus();
        await loadSettings();
      } else if (auth.status === "error") {
        clearInterval(state.authTimer);
        state.authTimer = null;
        $("auth-status").textContent = auth.error || "La autorización falló.";
      }
    } catch {
      /* keep polling */
    }
  }

  $("twitch-logout").addEventListener("click", async () => {
    if (!confirm("¿Cerrar la sesión de Twitch en esta aplicación?")) return;
    try {
      await api("/api/multichat/twitch/auth", { method: "DELETE" });
      toast("Sesión de Twitch cerrada.", "ok");
      await loadStatus();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  function openExternal(url) {
    if (!url) return;
    if (window.tikliveDesktop && typeof window.tikliveDesktop.openExternal === "function") {
      window.tikliveDesktop.openExternal(url);
      return;
    }
    window.open(url, "_blank", "noopener");
  }

  // ---------- Rule builder: catalog, conditions, voices, templates, tests, history ----------
  const PLATFORM_LABELS = {
    all: "Todas las plataformas",
    tiktok: "TikTok",
    twitch: "Twitch",
    kick: "Kick",
    youtube: "YouTube",
  };
  const ACTION_LABELS = {
    sound: "Sonido",
    speak: "Voz (TTS)",
    media: "Imagen / GIF",
    obsScene: "Cambiar escena OBS",
    obs: "Control de OBS",
    counter: "Contador",
    webhook: "Webhook",
  };
  const STEP_HELP = {
    sound: "Se reproduce un sonido en el reproductor de acciones de OBS.",
    speak: "Se lee el texto con la voz del sistema o la voz elegida.",
    media: "Se muestra una imagen o GIF en el overlay de acciones.",
    obsScene: "Se cambia la escena de OBS. La acción se ejecuta en el servidor.",
    obs: "Cambia de escena o muestra/oculta una fuente. Se ejecuta en el servidor contra OBS WebSocket.",
    counter: "Suma, resta, fija o reinicia un contador persistente del servidor. Léelo con {count:clave}.",
    webhook: "Se envía una petición HTTP al servicio indicado.",
  };
  const VARIABLE_HELP =
    "Variables disponibles: {nickname}, {username}, {message}, {comment}, {giftName}, {count}, {coins}, {bits}, {viewers}, {tier}, {months}, {likes}, {followers}, {points}. " +
    "En comandos: {args} (todo tras el comando), {arg1} y {arg2} (argumentos sueltos). En contadores: {count:clave}. " +
    "Las variables sin dato se dejan tal cual. Ejemplo: {nickname} dice: {comment}";
  const TTS_VARIABLES = [
    ["{nickname}", "Nombre visible del usuario"],
    ["{username}", "Usuario sin @ (retrocompatible con {user})"],
    ["{giftName}", "Nombre del regalo"],
    ["{count}", "Cantidad / repetido (o valor del contador de la regla)"],
    ["{coins}", "Coste en monedas"],
    ["{comment}", "Texto del mensaje"],
    ["{args}", "Resto del mensaje tras el comando"],
    ["{arg1}", "Primer argumento del comando"],
    ["{arg2}", "Segundo argumento del comando"],
    ["{count:clave}", "Valor del contador persistente «clave»"],
    ["{likes}", "Likes del evento"],
    ["{months}", "Meses de suscripción"],
    ["{followers}", "Followers del canal (cuando lo envíe la fuente)"],
    ["{points}", "Puntos del espectador (cuando lo envíe la fuente)"],
  ];
  const TTS_EXAMPLE_TEXT = "{nickname} dice: {comment}";

  function renderTtsVarChips() {
    const host = $("rule-tts-chips");
    if (!host || host.childElementCount) return;
    for (const [name, hint] of TTS_VARIABLES) {
      const chip = el("button", "tts-var-chip", name);
      chip.type = "button";
      chip.title = hint;
      chip.dataset.var = name;
      host.appendChild(chip);
    }
  }

  function insertIntoValue(text) {
    const input = $("rule-step-value");
    if (!input) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    input.focus();
    input.setRangeText(text, start, end, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function catalogEvents() {
    return state.catalog && Array.isArray(state.catalog.events) ? state.catalog.events : [];
  }

  function currentCatalogEvent() {
    const id = $("rule-type").value;
    return catalogEvents().find((event) => event.id === id);
  }

  function platformListText(platforms) {
    const names = (platforms || []).map((item) => PLATFORM_LABELS[item] || item);
    if (names.length <= 1) return names[0] || "";
    return `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}`;
  }

  function platformAllows(event, platform) {
    if (!event) return false;
    if (platform === "all") return event.compatibility === "shared";
    return Array.isArray(event.supportedPlatforms) && event.supportedPlatforms.includes(platform);
  }

  function compatibilityText(event, platform) {
    if (!event) return "Selecciona un evento para ver su compatibilidad.";
    const supported = platformListText(event.supportedPlatforms);
    if (platform === "all") {
      if (event.compatibility === "shared") {
        return `Evento compartido: la regla se ejecutará en ${supported} usando las mismas condiciones.`;
      }
      if (event.compatibility === "both-specific") {
        return `«${event.label}» existe en ${supported} con semántica distinta. Elige una plataforma concreta para no aplicar una condición con un significado distinto.`;
      }
      return `«${event.label}» solo existe en ${supported}. Elige esa plataforma para usar el evento.`;
    }
    if (!platformAllows(event, platform)) {
      return `Este evento pertenece a ${supported}; no se puede usar con ${PLATFORM_LABELS[platform] || platform}.`;
    }
    if (event.compatibility === "both-specific") {
      return `Evento disponible en ${supported} con semántica distinta. Esta regla se limita a ${PLATFORM_LABELS[platform]}.`;
    }
    if (event.compatibility === "shared") {
      return `Evento compartido: disponible en ${supported}. Esta regla se limita a ${PLATFORM_LABELS[platform]}.`;
    }
    return `Evento exclusivo de ${PLATFORM_LABELS[event.compatibility] || event.compatibility}.`;
  }

  async function loadEventCatalog() {
    try {
      state.catalog = await api("/api/multichat/event-catalog");
    } catch (error) {
      state.catalog = { version: 1, events: [] };
      toast(`No se pudo cargar el catálogo de eventos: ${error.message}`, "error");
    }
    renderRuleTypeOptions();
    // The catalog may load after a submit failed with "selecciona un tipo";
    // the select is now populated with a valid option, so drop the stale error.
    clearFieldError($("rule-type"));
    renderRuleConditions({});
    renderRuleActions();
    renderRuleCompatibility();
    syncRuleTemplates();
  }

  function renderRuleTypeOptions(selected) {
    const select = $("rule-type");
    if (!select) return;
    const platform = $("rule-platform").value || "all";
    const events = catalogEvents().filter((event) => platformAllows(event, platform));
    select.replaceChildren();
    if (!events.length) {
      const option = new Option(
        state.catalog ? "No hay eventos para esta plataforma" : "Cargando catálogo…",
        "",
      );
      option.disabled = true;
      option.selected = true;
      select.appendChild(option);
      return;
    }
    for (const event of events) {
      const suffix = event.compatibility === "both-specific" ? " · específico por plataforma" : "";
      select.appendChild(new Option(`${event.label}${suffix}`, event.id));
    }
    const wanted = selected && events.some((event) => event.id === selected) ? selected : events[0].id;
    select.value = wanted;
  }

  function renderRuleConditions(trigger = {}) {
    const container = $("rule-conditions");
    if (!container) return;
    const event = currentCatalogEvent();
    container.replaceChildren();
    container.dataset.eventId = event ? event.id : "";
    // Re-rendering drops the inputs (and their inline errors) without going
    // through clearFieldError(), so refresh the surrounding error UI here.
    syncRuleAdvancedErrorState();
    refreshRuleErrorSummary();
    if (!event) {
      container.appendChild(el("p", "form-note", "Selecciona un evento para configurar sus condiciones."));
      $("rule-event-help").textContent = "El catálogo define qué condiciones admite cada evento.";
      return;
    }
    const parameters = event.parameters || [];
    if (!parameters.length) {
      container.appendChild(
        el(
          "p",
          "form-note",
          "Este evento no admite condiciones adicionales. Se ejecutará cada vez que ocurra.",
        ),
      );
    }
    for (const id of parameters) {
      const base = state.catalog && state.catalog.parameters ? state.catalog.parameters[id] : null;
      if (!base) continue;
      const amount =
        state.catalog && state.catalog.amountLabels ? state.catalog.amountLabels[event.id] : null;
      const parameter =
        amount && (id === "minAmount" || id === "maxAmount")
          ? {
              ...base,
              label: id === "minAmount" ? amount.min : amount.max,
              unit: amount.unit,
              help: amount.help,
            }
          : amount && (id === "minCount" || id === "maxCount") && amount.countMin
            ? {
                ...base,
                label: id === "minCount" ? amount.countMin : amount.countMax,
                unit: amount.countUnit,
                help: amount.countHelp,
              }
            : base;
      const label = document.createElement("label");
      label.className = parameter.type === "checkbox" ? "check rule-condition" : "rule-condition";
      const text = el("span", "condition-label", parameter.label);
      if (parameter.unit) text.appendChild(el("small", "condition-unit", ` (${parameter.unit})`));
      const input = document.createElement("input");
      input.dataset.param = id;
      input.id = `rule-param-${id}`;
      input.type =
        parameter.type === "checkbox" ? "checkbox" : parameter.type === "number" ? "number" : "text";
      if (parameter.type === "number") {
        if (parameter.min !== undefined) input.min = String(parameter.min);
        if (parameter.max !== undefined) input.max = String(parameter.max);
        input.step = String(parameter.step ?? 1);
      }
      if (parameter.maxLength) input.maxLength = parameter.maxLength;
      if (parameter.placeholder) input.placeholder = parameter.placeholder;
      const value = trigger[id];
      if (parameter.type === "checkbox") {
        input.checked = value === true;
        label.append(input, text);
      } else {
        input.value = value === undefined || value === null ? "" : String(value);
        label.append(text, input);
      }
      const help = el("small", "condition-help", parameter.help);
      label.appendChild(help);
      container.appendChild(label);
    }
    const limits = (event.limitations || []).filter(Boolean);
    $("rule-event-help").textContent = [event.description, ...limits].filter(Boolean).join(" ");
  }

  // Inline field errors for the rule form. The error node lives next to its field
  // and is created lazily, so dynamic catalog conditions get one too. Every node
  // gets an id unique in the document and its field references it through
  // aria-describedby, which keeps the message programmatically associated.
  function ruleErrorId(fieldId) {
    let id = `${fieldId}-error`;
    let suffix = 2;
    while (document.getElementById(id)) id = `${fieldId}-error-${suffix++}`;
    return id;
  }

  function ruleErrorNode(field, create = true) {
    if (!field || !field.id) return null;
    const scope = field.form || document;
    const existing = [...scope.querySelectorAll(".field-error")].find(
      (node) => node.dataset.for === field.id,
    );
    if (existing || !create) return existing || null;
    const node = el("span", "field-error");
    node.dataset.for = field.id;
    node.id = ruleErrorId(field.id);
    node.hidden = true;
    node.setAttribute("aria-live", "polite");
    field.insertAdjacentElement("afterend", node);
    return node;
  }

  function addDescribedBy(field, id) {
    const described = new Set((field.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean));
    described.add(id);
    field.setAttribute("aria-describedby", [...described].join(" "));
  }

  function removeDescribedBy(field, id) {
    const described = (field.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((item) => item && item !== id);
    if (described.length) field.setAttribute("aria-describedby", described.join(" "));
    else field.removeAttribute("aria-describedby");
  }

  function syncRuleAdvancedErrorState() {
    const advanced = $("rule-advanced");
    if (!advanced) return;
    advanced.classList.toggle("has-error", Boolean(advanced.querySelector(".field-error:not([hidden])")));
  }

  function setFieldError(field, message) {
    if (!field) return;
    const node = ruleErrorNode(field);
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
    field.setAttribute("aria-invalid", "true");
    addDescribedBy(field, node.id);
    syncRuleAdvancedErrorState();
  }

  function clearFieldError(field) {
    if (!field) return;
    field.removeAttribute("aria-invalid");
    const node = ruleErrorNode(field, false);
    if (!node) return;
    node.hidden = true;
    node.textContent = "";
    removeDescribedBy(field, node.id);
    syncRuleAdvancedErrorState();
  }

  function clearRuleConditionErrors() {
    const container = $("rule-conditions");
    if (!container) return;
    for (const input of container.querySelectorAll("input[data-param]")) clearFieldError(input);
  }

  function clearRuleFieldErrors() {
    const form = $("rule-form");
    if (!form) return;
    // Clear by node, not by aria-invalid, so no field keeps a dangling
    // aria-describedby pointing at an error that is no longer shown.
    for (const node of [...form.querySelectorAll(".field-error")]) {
      const field = node.dataset.for ? document.getElementById(node.dataset.for) : null;
      if (field && form.contains(field)) {
        field.removeAttribute("aria-invalid");
        removeDescribedBy(field, node.id);
      }
      node.hidden = true;
      node.textContent = "";
    }
    syncRuleAdvancedErrorState();
    refreshRuleErrorSummary();
  }

  function readRuleConditions({ mark = false } = {}) {
    const values = {};
    const errors = [];
    const invalidFields = [];
    const container = $("rule-conditions");
    const markInvalid = (input, message) => {
      errors.push(message);
      invalidFields.push(input);
      if (mark) setFieldError(input, message);
    };
    for (const input of container.querySelectorAll("input[data-param]")) {
      const id = input.dataset.param;
      if (!id) continue;
      if (input.type === "checkbox") {
        if (input.checked) values[id] = true;
        continue;
      }
      const raw = input.value.trim();
      if (!raw) continue;
      if (input.type === "number") {
        const label = input.closest("label")?.querySelector(".condition-label")?.textContent || id;
        const number = Number(raw);
        if (!Number.isFinite(number) || number < 0) {
          markInvalid(input, `«${label}» debe ser un número igual o mayor que 0.`);
          continue;
        }
        if (input.min !== "" && number < Number(input.min)) {
          markInvalid(input, `«${label}» no puede ser menor que ${input.min}.`);
        }
        if (input.max !== "" && number > Number(input.max)) {
          markInvalid(input, `«${label}» no puede ser mayor que ${input.max}.`);
        }
        values[id] = number;
      } else {
        values[id] = raw;
      }
    }
    for (const [min, max, label] of [
      ["minLength", "maxLength", "longitud"],
      ["minWords", "maxWords", "palabras"],
      ["minAmount", "maxAmount", "cantidad"],
      ["minCount", "maxCount", "unidades"],
    ]) {
      if (values[min] !== undefined && values[max] !== undefined && values[min] > values[max]) {
        const message = `El mínimo de ${label} no puede ser mayor que el máximo.`;
        errors.push(message);
        for (const input of [
          container.querySelector(`input[data-param="${min}"]`),
          container.querySelector(`input[data-param="${max}"]`),
        ]) {
          if (!input) continue;
          invalidFields.push(input);
          if (mark) setFieldError(input, message);
        }
      }
    }
    return { values, errors, invalidFields };
  }

  function renderRuleActions(selected) {
    const select = $("rule-step-kind");
    if (!select) return;
    const event = currentCatalogEvent();
    const actions = event
      ? event.actions
      : ["sound", "speak", "media", "obsScene", "obs", "counter", "webhook"];
    select.replaceChildren(...actions.map((kind) => new Option(ACTION_LABELS[kind] || kind, kind)));
    select.value = selected && actions.includes(selected) ? selected : actions[0];
    syncRuleActionFields();
  }

  const ROLE_LABELS = {
    everyone: "Todos",
    follower: "Seguidores",
    subscriber: "Suscriptores",
    moderator: "Moderadores",
    broadcaster: "Broadcaster",
  };

  function readRuleRoles() {
    const box = $("rule-roles");
    if (!box) return undefined;
    const checked = [...box.querySelectorAll("input[data-role]")]
      .filter((input) => input.checked)
      .map((input) => input.dataset.role);
    // Vacío o «Todos» = sin filtro (todos pueden activarla).
    if (!checked.length || checked.includes("everyone")) return undefined;
    return checked;
  }

  function setRuleRoles(roles) {
    const box = $("rule-roles");
    if (!box) return;
    const set = new Set(roles && roles.length ? roles : ["everyone"]);
    for (const input of box.querySelectorAll("input[data-role]")) input.checked = set.has(input.dataset.role);
  }

  function syncObsSceneList() {
    const list = $("rule-obs-scene-list");
    if (!list) return;
    const scenes = state.status?.obs?.scenes || [];
    list.replaceChildren(...scenes.map((scene) => el("option", "", scene)));
  }

  function syncObsStepFields() {
    const action = $("rule-obs-action")?.value || "set_scene";
    const source = action !== "set_scene";
    const sourceLabel = $("rule-obs-source-label");
    const visibleLabel = $("rule-obs-visible-label");
    if (sourceLabel) sourceLabel.hidden = !source;
    if (visibleLabel) visibleLabel.hidden = action !== "set_source_visible";
    const sceneLabel = $("rule-obs-scene-label");
    if (sceneLabel && sceneLabel.querySelector("small") === null && source) {
      // Guía breve: la escena es opcional para acciones de fuente.
      sceneLabel.appendChild(el("small", "condition-help", "Vacío = escena actual de OBS"));
    } else if (sceneLabel && !source) {
      sceneLabel.querySelector("small.condition-help")?.remove();
    }
  }

  function syncCounterStepFields() {
    const op = $("rule-counter-op")?.value || "increment";
    const valueLabel = $("rule-counter-value-label");
    if (valueLabel) valueLabel.hidden = op === "reset";
    const valueInput = $("rule-counter-value");
    if (valueInput) valueInput.placeholder = op === "set" ? "valor" : "1";
  }

  function syncRuleActionFields() {
    const kind = $("rule-step-kind").value;
    const usesValue = kind !== "counter" && kind !== "obs";
    $("rule-speak-options").hidden = kind !== "speak";
    const ttsVars = $("rule-tts-vars");
    if (ttsVars) ttsVars.hidden = kind !== "speak";
    const valueLabel = $("rule-step-value-label");
    const valueInput = $("rule-step-value");
    if (valueLabel) valueLabel.hidden = !usesValue;
    if (valueInput) valueInput.required = usesValue;
    const counterBox = $("rule-counter-options");
    if (counterBox) counterBox.hidden = kind !== "counter";
    const obsBox = $("rule-obs-options");
    if (obsBox) obsBox.hidden = kind !== "obs";
    if (kind === "counter") syncCounterStepFields();
    if (kind === "obs") {
      syncObsStepFields();
      syncObsSceneList();
    }
    $("rule-step-help").textContent = STEP_HELP[kind] || "";
    $("rule-step-value").placeholder =
      kind === "speak"
        ? "Texto con variables, por ejemplo: {nickname} dice {message}"
        : kind === "obsScene"
          ? "Nombre exacto de la escena"
          : "URL http(s) o archivo /media/…";
    $("rule-value-help").textContent =
      kind === "speak"
        ? VARIABLE_HELP
        : kind === "counter" || kind === "obs"
          ? "Estos pasos se ejecutan en el servidor; no hacen falta URL ni texto aquí."
          : "El valor debe ser válido para la acción seleccionada.";
  }

  function syncRuleFields(trigger) {
    const platform = $("rule-platform").value || "all";
    const selected = $("rule-type").value;
    renderRuleTypeOptions(selected);
    const event = currentCatalogEvent();
    if (!event || !platformAllows(event, platform)) {
      renderRuleConditions({});
    } else if (trigger) {
      renderRuleConditions(trigger);
    } else if ($("rule-conditions").dataset.eventId !== event.id) {
      renderRuleConditions({});
    }
    renderRuleCompatibility();
    renderRuleActions($("rule-step-kind").value);
  }

  function renderRuleCompatibility() {
    const note = $("rule-compat");
    if (!note) return;
    const platform = $("rule-platform").value || "all";
    const event = currentCatalogEvent();
    note.textContent = compatibilityText(event, platform);
    note.dataset.compat = event ? event.compatibility : "";
  }

  async function populateVoices(reloadPiper = true) {
    const select = $("rule-voice");
    if (!select) return;
    const current = select.value;
    const voices = typeof speechSynthesis !== "undefined" ? speechSynthesis.getVoices() : [];
    state.voices = [...voices];
    if (reloadPiper) {
      try {
        const status = await api("/api/tts/voices");
        state.piperVoices = Array.isArray(status?.voices) ? status.voices : [];
        state.piperAvailable = Boolean(status?.available);
        state.piperError = typeof status?.error === "string" ? status.error : "";
      } catch (error) {
        state.piperVoices = [];
        state.piperAvailable = false;
        state.piperError = error.message;
      }
    }

    const systemGroup = document.createElement("optgroup");
    systemGroup.label = "Voces del sistema";
    for (const voice of [...voices].sort((a, b) =>
      `${a.lang}${a.name}`.localeCompare(`${b.lang}${b.name}`),
    )) {
      systemGroup.append(
        new Option(
          `${voice.name} — ${voice.lang} (${voice.localService ? "local" : "en línea"})`,
          voice.name,
        ),
      );
    }
    if (!voices.length) {
      const empty = new Option("No hay voces del sistema", "");
      empty.disabled = true;
      systemGroup.append(empty);
    }

    const piperGroup = document.createElement("optgroup");
    piperGroup.label = "Voces locales (Piper)";
    for (const voice of [...state.piperVoices].sort((a, b) =>
      `${a.language}${a.name}`.localeCompare(`${b.language}${b.name}`),
    )) {
      piperGroup.append(
        new Option(`${voice.name} — ${voice.language} (local, ${voice.quality})`, `piper:${voice.id}`),
      );
    }
    if (!state.piperVoices.length) {
      const empty = new Option("No hay voces Piper instaladas", "");
      empty.disabled = true;
      piperGroup.append(empty);
    }

    select.replaceChildren(new Option("Voz del sistema", ""), systemGroup, piperGroup);
    if ([...select.options].some((option) => option.value === current)) select.value = current;
    else select.value = "";
    const status = $("rule-voice-status");
    if (status) {
      const parts = [`${voices.length} voces del sistema`, `${state.piperVoices.length} voces Piper`];
      if (!state.piperAvailable && state.piperError) parts.push(state.piperError);
      status.textContent = `${parts.join(" · ")}.`;
    }
  }

  function findVoice(name) {
    return state.voices.find((voice) => voice.name === name);
  }

  const SAMPLE_VARIABLES = {
    nickname: "Espectador",
    username: "espectador",
    message: "Hola desde el chat",
    comment: "Hola desde el chat",
    giftName: "Rosa",
    count: "3",
    coins: "30",
    bits: "100",
    viewers: "25",
    tier: "1000",
    months: "4",
    likes: "12",
    followers: "10",
    points: "500",
  };

  // Same rule as `sanitizeTtsNickname` in @tiklive/contracts: letters with Spanish
  // accents, digits, emoji and single spaces. Keep both copies in sync.
  const TTS_EMOJI = String.raw`(?:\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|[\uFE0E\uFE0F])?(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|[\uFE0E\uFE0F])?)*|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)`;
  const TTS_SPEAKABLE = new RegExp(`(?:${TTS_EMOJI})|[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9\\s]`, "gu");
  function sanitizeTtsNickname(nickname, fallbackUsername = "") {
    const clean = (text) =>
      (
        String(text ?? "")
          .match(TTS_SPEAKABLE)
          ?.join("") ?? ""
      )
        .replace(/\s+/g, " ")
        .trim();
    return clean(nickname) || clean(fallbackUsername) || "Alguien";
  }

  function sampleTemplate(text) {
    return text.replace(/\{([a-z]+)\}/gi, (whole, name) => {
      const key = name.toLowerCase();
      if (key === "nickname") {
        return sanitizeTtsNickname(SAMPLE_VARIABLES.nickname, SAMPLE_VARIABLES.username);
      }
      return SAMPLE_VARIABLES[key] ?? whole;
    });
  }

  // In the desktop app previews also go through the Rust WASAPI player. Otherwise they
  // would be the last sounds coming out of msedgewebview2.exe.
  // Asks the app's native WASAPI player to preview a URL. Resolves true only after the
  // worker queued it. On failure it shows the exact error and resolves false so callers
  // fall back to the web player: preview never fails silently.
  function previewNatively(url, volume, status) {
    if (!IS_DESKTOP_APP || !window.__tikliveTauri?.invoke) return Promise.resolve(false);
    return window.__tikliveTauri
      .invoke("audio_play", { url, volume: Math.min(1, Math.max(0, Number(volume) || 0)) })
      .then(
        () => true,
        (error) => {
          if (status) {
            status.textContent = `El audio nativo falló: ${String(error?.message ?? error)}. Usando el reproductor web.`;
          }
          return false;
        },
      );
  }

  let voicePreviewAudio;
  function previewRuleVoice() {
    const status = $("rule-preview-status");
    if (voicePreviewAudio) {
      voicePreviewAudio.pause();
      voicePreviewAudio = undefined;
    }
    if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
    const text = sampleTemplate($("rule-step-value").value.trim() || "Hola, esta es una prueba de voz.");
    const rate = Number($("rule-rate").value);
    const pitch = Number($("rule-pitch").value);
    const volume = Number($("rule-volume").value);
    const boundedRate = Number.isFinite(rate) ? Math.min(2, Math.max(0.5, rate)) : 1;
    const boundedVolume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
    const selected = $("rule-voice").value;

    if (selected.startsWith("piper:")) {
      const query = new URLSearchParams({
        voice: selected.slice("piper:".length),
        text,
        rate: String(boundedRate),
      });
      const url = withToken(`/api/tts/speak?${query}`);
      const previewLabel = `Vista previa Piper: «${text.slice(0, 90)}${text.length > 90 ? "…" : ""}»`;
      const playWebVoicePreview = () => {
        const audio = new Audio(url);
        voicePreviewAudio = audio;
        audio.volume = boundedVolume;
        audio.onerror = () => {
          if (voicePreviewAudio === audio) voicePreviewAudio = undefined;
          status.textContent = "No se pudo reproducir la vista previa de la voz Piper.";
        };
        audio.onended = () => {
          if (voicePreviewAudio === audio) voicePreviewAudio = undefined;
        };
        audio.play().catch((error) => {
          status.textContent = `No se pudo reproducir la vista previa: ${error.message}`;
        });
        status.textContent = previewLabel;
      };
      status.textContent = "Sintetizando en la app…";
      void previewNatively(url, boundedVolume, status).then((ok) => {
        if (ok) status.textContent = previewLabel;
        else playWebVoicePreview();
      });
      return;
    }

    if (IS_DESKTOP_APP) {
      status.textContent =
        "En la app de escritorio usa una voz Piper para la vista previa; las voces del sistema no se reproducen.";
      return;
    }
    if (typeof speechSynthesis === "undefined") {
      status.textContent = "Este sistema no expone voces desde la interfaz.";
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = boundedRate;
    utterance.pitch = Number.isFinite(pitch) ? Math.min(2, Math.max(0, pitch)) : 1;
    utterance.volume = boundedVolume;
    const voice = findVoice(selected);
    if (voice) utterance.voice = voice;
    utterance.onerror = () => {
      status.textContent = "No se pudo reproducir la vista previa de voz.";
    };
    speechSynthesis.speak(utterance);
    status.textContent = `Vista previa: «${text.slice(0, 90)}${text.length > 90 ? "…" : ""}»`;
  }

  let introPreviewAudio;
  function previewIntroSound() {
    const status = $("rule-intro-status");
    const url = $("rule-intro-url").value.trim();
    if (!/^(https?:\/\/|\/media\/)/.test(url)) {
      status.textContent = "Usa una URL http(s) o un archivo /media/…";
      return;
    }
    if (introPreviewAudio) {
      introPreviewAudio.pause();
      introPreviewAudio = undefined;
    }
    const volume = boundedNumber($("rule-intro-volume").value, 0, 1, 1);
    const playWebIntro = () => {
      const audio = new Audio(url);
      audio.volume = volume;
      audio.onerror = () => {
        status.textContent = "No se pudo reproducir el sonido.";
      };
      audio.onended = () => {
        status.textContent = "";
      };
      introPreviewAudio = audio;
      audio.play().then(
        () => {
          status.textContent = "Reproduciendo…";
        },
        () => {
          status.textContent = "No se pudo reproducir el sonido.";
        },
      );
    };
    status.textContent = "Preparando en la app…";
    void previewNatively(url, volume, status).then((ok) => {
      if (ok) status.textContent = "Reproduciendo en la app…";
      else playWebIntro();
    });
  }

  // ---------- Native output device (desktop app only) ----------
  // The Rust player owns the WASAPI stream, so the output device can only be picked
  // from the desktop app. In a browser there is no bridge: the browser chooses the
  // device itself, so the panel explains that instead of pretending to control it.
  const audioDeviceSelect = $("audio-device-select");
  const audioDeviceRefresh = $("audio-device-refresh");
  const audioDeviceTest = $("audio-device-test");
  const audioDeviceStatus = $("audio-device-status");
  const audioDeviceNote = $("audio-device-note");
  const audioLocalEnabled = $("audio-local-enabled");

  // Local playback enabled state (persisted in localStorage).
  // It picks the audio route: the desktop app plays through WASAPI and the browser stays
  // silent, while a browser/OBS source plays locally. Only one of them plays, so the
  // audio is never duplicated.
  const LOCAL_PLAYBACK_KEY = "tiklive.localPlayback";
  function getLocalPlaybackEnabled() {
    try {
      const saved = localStorage.getItem(LOCAL_PLAYBACK_KEY);
      // Default: the desktop app keeps the native route (this tab stays silent), a browser
      // or OBS source has no native route and plays locally.
      if (saved === null) return !IS_DESKTOP_APP;
      return saved === "true";
    } catch {
      return !IS_DESKTOP_APP;
    }
  }
  function setLocalPlaybackEnabled(enabled) {
    try {
      localStorage.setItem(LOCAL_PLAYBACK_KEY, String(enabled));
    } catch {}
    // Notify other tabs
    window.dispatchEvent(new CustomEvent("tiklive:localPlayback", { detail: enabled }));
  }

  function setAudioDeviceStatus(text, kind) {
    if (!audioDeviceStatus) return;
    audioDeviceStatus.hidden = !text;
    audioDeviceStatus.dataset.state = kind || "";
    audioDeviceStatus.textContent = text || "";
  }

  // `change.device` is the readable label of the output that is really open.
  function describeAudioDevice(change) {
    if (!change) return "Salida predeterminada del sistema";
    const name = change.device || "Dispositivo";
    return change.fellBack ? `${name} (no disponible, se usa el predeterminado)` : name;
  }

  // Fills the dropdown with the Windows output devices. The system default is always
  // the first entry (the Rust side puts it there), so there is always a safe choice.
  async function refreshAudioDevices() {
    if (!IS_DESKTOP_APP || !audioDeviceSelect) return;
    if (!window.__tikliveTauri?.invoke) return;
    try {
      const devices = await window.__tikliveTauri.invoke("audio_list_devices");
      const list = Array.isArray(devices) ? devices : [];
      const current = await window.__tikliveTauri.invoke("audio_selected_device");
      audioDeviceSelect.replaceChildren(
        ...list.map((device) => new Option(device.name || device.id, device.id)),
      );
      if (list.length) {
        const selected = list.find((device) => device.id === current);
        audioDeviceSelect.value = selected ? selected.id : list[0].id;
      }
      setAudioDeviceStatus(
        list.length ? `${list.length} dispositivo(s) disponible(s).` : "No se encontraron dispositivos.",
        "saved",
      );
    } catch (error) {
      setAudioDeviceStatus(`No se pudieron enumerar los dispositivos: ${errorMessage(error)}`, "error");
    }
  }

  // Applies the chosen output. The Rust side falls back to the system default when
  // the device is gone, and says so in `fellBack`.
  async function applyAudioDevice(deviceId) {
    if (!IS_DESKTOP_APP || !window.__tikliveTauri?.invoke) return;
    setAudioDeviceStatus("Cambiando la salida de audio…", "pending");
    try {
      const change = await window.__tikliveTauri.invoke("audio_set_device", { deviceName: deviceId });
      setAudioDeviceStatus(
        `Salida activa: ${describeAudioDevice(change)}`,
        change?.fellBack ? "error" : "saved",
      );
    } catch (error) {
      setAudioDeviceStatus(`No se pudo cambiar la salida: ${errorMessage(error)}`, "error");
    }
  }

  async function testAudioOutput() {
    if (!IS_DESKTOP_APP || !window.__tikliveTauri?.invoke) return;
    setAudioDeviceStatus("Reproduciendo un tono de prueba…", "pending");
    try {
      await window.__tikliveTauri.invoke("audio_test_tone");
      setAudioDeviceStatus("Tono de prueba enviado. Debería sonar en el dispositivo elegido.", "saved");
    } catch (error) {
      setAudioDeviceStatus(`No se pudo probar la salida: ${errorMessage(error)}`, "error");
    }
  }

  if (IS_DESKTOP_APP) {
    // The app controls the device, so the panel is fully usable here.
    if (audioDeviceRefresh) audioDeviceRefresh.hidden = false;
    if (audioDeviceTest) audioDeviceTest.hidden = false;
    if (audioDeviceSelect) audioDeviceSelect.disabled = false;
    audioDeviceSelect?.addEventListener("change", () => {
      void applyAudioDevice(audioDeviceSelect.value);
    });
    audioDeviceRefresh?.addEventListener("click", () => {
      void refreshAudioDevices();
    });
    audioDeviceTest?.addEventListener("click", () => {
      void testAudioOutput();
    });
    // Local playback toggle
    if (audioLocalEnabled) {
      audioLocalEnabled.checked = getLocalPlaybackEnabled();
      audioLocalEnabled.addEventListener("change", () => {
        setLocalPlaybackEnabled(audioLocalEnabled.checked);
      });
    }
    // Listen for changes from other tabs
    window.addEventListener("tiklive:localPlayback", (e) => {
      if (audioLocalEnabled) audioLocalEnabled.checked = e.detail;
    });
    void refreshAudioDevices();
  } else if (audioDeviceNote) {
    audioDeviceNote.textContent =
      "En el navegador el audio lo reproduce el propio navegador, así que no hay dispositivo que elegir aquí. Instala la app de escritorio (TikLive Multichat.exe) para elegir la salida WASAPI y mandarla directa a OBS Studio.";
    if (audioDeviceSelect) audioDeviceSelect.disabled = true;
    if (audioDeviceRefresh) audioDeviceRefresh.hidden = true;
    if (audioDeviceTest) audioDeviceTest.hidden = true;
  }

  async function loadMediaLibrary() {
    const list = $("rule-intro-list");
    if (!list) return;
    try {
      const data = await api("/api/media");
      const audio = (Array.isArray(data?.media) ? data.media : []).filter((item) => item.kind === "audio");
      list.replaceChildren(...audio.map((item) => new Option(item.name, item.url)));
    } catch {
      /* optional suggestions only */
    }
  }

  const INTRO_FILE_MAX_BYTES = 25 * 1024 * 1024;
  const INTRO_MIME_BY_EXT = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4" };

  async function uploadIntroSound(file) {
    const status = $("rule-intro-status");
    const button = $("rule-intro-upload");
    const urlInput = $("rule-intro-url");
    if (!file || !urlInput) return;
    const ext = (file.name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() ?? "";
    const mime = INTRO_MIME_BY_EXT[ext] || file.type || "";
    if (!INTRO_MIME_BY_EXT[ext]) {
      const message = "Formato no soportado. Usa .mp3, .wav, .ogg o .m4a.";
      if (status) status.textContent = message;
      toast(message, "error");
      return;
    }
    if (file.size > INTRO_FILE_MAX_BYTES) {
      const message = "El archivo supera los 25 MB.";
      if (status) status.textContent = message;
      toast(message, "error");
      return;
    }
    if (button) button.disabled = true;
    if (status) status.textContent = "Subiendo archivo…";
    try {
      const response = await fetch(withToken("/api/media"), {
        method: "POST",
        body: file,
        headers: { "content-type": mime, "x-file-name": encodeURIComponent(file.name) },
      });
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!response.ok || !data?.url) {
        const reason =
          response.status === 413
            ? "El archivo supera los 25 MB."
            : response.status === 415
              ? "Ese tipo de archivo no está permitido."
              : (data?.message ?? `Error ${response.status}.`);
        throw new Error(String(reason));
      }
      urlInput.value = data.url;
      clearFieldError(urlInput);
      refreshRuleErrorSummary();
      const enabled = $("rule-intro-enabled");
      if (enabled) enabled.checked = true;
      const options = $("rule-intro-options");
      if (options) options.hidden = false;
      if (status) status.textContent = `Subido: ${data.name || file.name}`;
      toast("Audio subido a la biblioteca.", "ok");
      await loadMediaLibrary();
    } catch (error) {
      const message = `No se pudo subir el audio: ${error}`;
      if (status) status.textContent = message;
      toast(message, "error");
    } finally {
      if (button) button.disabled = false;
      const fileInput = $("rule-intro-file");
      if (fileInput) fileInput.value = "";
    }
  }

  const RULE_TEMPLATES = {
    "tts-chat": {
      name: "Leer mensajes con TTS",
      type: "chat",
      text: "{nickname} dice: {message}",
      textEn: "{nickname} says: {message}",
    },
    follow: {
      name: "Agradecer follow",
      type: "follow",
      text: "Gracias por seguir, {nickname}",
      textEn: "Thanks for following, {nickname}",
    },
    gift: {
      name: "Alerta de regalo",
      type: "gift",
      text: "{nickname} envió {count} {giftName}",
      textEn: "{nickname} sent {count} {giftName}",
    },
    bits: {
      name: "Agradecer bits",
      type: "bits",
      text: "{nickname} envió {bits} bits",
      textEn: "{nickname} sent {bits} bits",
    },
  };

  function syncRuleTemplates() {
    const platform = $("rule-platform").value || "all";
    for (const button of document.querySelectorAll("#rule-templates [data-template]")) {
      const template = RULE_TEMPLATES[button.dataset.template];
      const event = template ? catalogEvents().find((item) => item.id === template.type) : null;
      const allowed = platformAllows(event, platform);
      button.disabled = !allowed;
      button.title = allowed
        ? "Instala esta plantilla como una regla nueva."
        : `Esta plantilla usa un evento que no está disponible para ${PLATFORM_LABELS[platform]}.`;
    }
  }

  // Prefer a bundled Piper voice matching the dashboard language, so the built-in TTS
  // rule produces real WAV audio instead of depending on the system voices.
  function defaultTtsVoice() {
    if (!state.piperAvailable || !state.piperVoices.length) return "";
    const language = state.settings?.alertLanguage === "en" ? "en" : "es";
    const voice =
      state.piperVoices.find((item) =>
        String(item.language || "")
          .toLowerCase()
          .startsWith(language),
      ) ||
      state.piperVoices.find((item) =>
        String(item.language || "")
          .toLowerCase()
          .startsWith("es"),
      ) ||
      state.piperVoices[0];
    return voice ? `piper:${voice.id}` : "";
  }

  async function installTemplate(key) {
    const template = RULE_TEMPLATES[key];
    if (!template) return;
    const event = catalogEvents().find((item) => item.id === template.type);
    if (!event) {
      toast("El catálogo de eventos todavía no está disponible.", "error");
      return;
    }
    let name = template.name;
    let suffix = 2;
    while (state.rules.rules.some((rule) => rule.name === name)) {
      name = `${template.name} (${suffix})`;
      suffix += 1;
    }
    const platforms =
      event.compatibility === "shared"
        ? []
        : event.compatibility === "both-specific"
          ? [
              (() => {
                const chosen = $("rule-platform").value;
                return Array.isArray(event.supportedPlatforms) && event.supportedPlatforms.includes(chosen)
                  ? chosen
                  : event.supportedPlatforms[0];
              })(),
            ]
          : [event.compatibility];
    const speak = {
      kind: "speak",
      text: state.settings?.alertLanguage === "en" ? template.textEn : template.text,
      rate: 1,
      pitch: 1,
      volume: 1,
    };
    const voice = defaultTtsVoice();
    if (voice) speak.voice = voice;
    const rule = {
      id: `rule-tpl-${key}-${Date.now().toString(36)}`,
      name,
      enabled: true,
      platforms,
      trigger: { types: [template.type] },
      steps: [speak],
    };
    if (await saveRuleList([...state.rules.rules, rule])) {
      toast(`Plantilla «${name}» instalada. Puedes editarla o desactivarla.`, "ok");
    }
  }

  function recordRuleActions(actions, simulated) {
    const list = [];
    for (const action of actions || []) {
      if (!action || !action.ruleName) continue;
      list.push({
        ruleName: action.ruleName,
        steps: Array.isArray(action.steps) ? action.steps : [],
        timestamp: action.timestamp || Date.now(),
        simulated: simulated === true,
      });
    }
    if (!list.length) return;
    state.ruleHistory = [...list, ...state.ruleHistory].slice(0, 50);
    renderRuleHistory();
  }

  function renderRuleHistory() {
    const feed = $("rule-history");
    if (!feed) return;
    feed.replaceChildren();
    if (!state.ruleHistory.length) {
      feed.appendChild(el("p", "empty", "Las reglas ejecutadas aparecerán aquí."));
      return;
    }
    for (const item of state.ruleHistory) {
      const line = el("div", "mini-line");
      if (item.simulated) line.classList.add("is-simulated");
      const time = new Date(item.timestamp).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const text = el("span", "mini-text", `${time} · ${item.ruleName}`);
      if (item.simulated) text.appendChild(el("span", "test-badge", "PRUEBA"));
      const kinds = [...new Set(item.steps.map((step) => step.kind))].join(", ");
      line.append(text, el("span", "mini-meta", kinds || "sin acciones visibles"));
      feed.appendChild(line);
    }
  }

  function ruleTestPayload(rule) {
    const type = rule.trigger.types[0] || "chat";
    const event = catalogEvents().find((item) => item.id === type);
    const platform =
      rule.platforms.length === 1
        ? rule.platforms[0]
        : event && event.compatibility !== "shared" && event.compatibility !== "both-specific"
          ? event.compatibility
          : "twitch";
    const payload = {
      platform,
      type,
      ruleId: rule.id,
      username: rule.trigger.username || "prueba_regla",
      displayName: "Prueba de regla",
    };
    if (rule.trigger.moderatorsOnly) payload.isModerator = true;
    const roles = rule.allowedRoles;
    if (Array.isArray(roles) && roles.length && !roles.includes("everyone")) {
      if (roles.includes("moderator")) payload.isModerator = true;
      if (roles.includes("subscriber")) payload.isSubscriber = true;
      if (roles.includes("follower")) payload.isFollower = true;
      if (roles.includes("broadcaster")) payload.isBroadcaster = true;
    }
    const command = (rule.trigger.command || "").trim();
    let message = command
      ? `${command.startsWith("!") ? command : `!${command}`} topo rojo`
      : rule.trigger.keyword || "Mensaje de prueba de la regla";
    const minimum = Math.max(rule.trigger.minLength || 0, 0);
    if (message.length < minimum) message = message.padEnd(minimum, " x");
    if (rule.trigger.maxLength && message.length > rule.trigger.maxLength)
      message = message.slice(0, rule.trigger.maxLength);
    const words = message.trim().split(/\s+/).filter(Boolean);
    const minWords = rule.trigger.minWords || 0;
    while (words.length < minWords) words.push("prueba");
    if (rule.trigger.maxWords && words.length > rule.trigger.maxWords) words.length = rule.trigger.maxWords;
    message = words.join(" ");
    payload.message = message;
    if (rule.trigger.tier) payload.tier = rule.trigger.tier;
    const amount = rule.trigger.minAmount ?? rule.trigger.maxAmount;
    const count = rule.trigger.minCount ?? rule.trigger.maxCount;
    if (type === "gift") {
      const giftCount = Math.max(1, count || 1);
      payload.giftName = rule.trigger.giftName || "Regalo de prueba";
      payload.giftCount = giftCount;
      payload.giftCoins = Math.max(1, Math.round((amount || 1) / giftCount));
    }
    if (type === "bits") payload.bits = Math.max(1, amount || 100);
    if (type === "raid") payload.viewers = Math.max(1, amount || 10);
    if (type === "viewers") payload.viewers = Math.max(1, amount || 100);
    if (type === "like") payload.count = Math.max(1, amount || 1);
    if (type === "giftSubscribe") {
      payload.count = Math.max(1, count || 1);
      payload.months = 1;
    }
    if (type === "subscribe" || type === "resubscribe") {
      payload.months = Math.max(1, amount || 1);
    }
    return payload;
  }

  async function testRule(rule) {
    const result = $("rule-test-result");
    result.hidden = false;
    result.className = "rule-test-result";
    result.textContent = "Evaluando la regla con un evento local…";
    try {
      const outcome = await api("/api/multichat/simulate", { method: "POST", body: ruleTestPayload(rule) });
      addEvents(outcome.event ? [outcome.event] : []);
      recordRuleActions(outcome.actions, true);
      if (outcome.matched > 0) {
        result.classList.add("state-success");
        const steps = (outcome.actions[0]?.steps || []).map((step) => step.kind).join(", ");
        result.textContent = `La regla se ejecutó con ${outcome.matched} coincidencia(s). Acciones: ${steps || "sin acciones visibles"}. El evento de prueba está marcado en el chat.`;
      } else {
        result.classList.add("state-warning");
        result.textContent =
          "La regla no se ejecutó con este evento de prueba. Revisa la plataforma, el tipo de evento y las condiciones. Las reglas del editor clásico son independientes de este motor unificado.";
      }
    } catch (error) {
      result.classList.add("state-error");
      result.textContent = `No se pudo probar la regla: ${error.message}`;
    }
  }

  // ---------- Rules ----------
  async function loadRules() {
    try {
      state.rules = await api("/api/multichat/rules");
      renderRules();
    } catch (error) {
      toast(`No se pudieron cargar las reglas: ${error.message}`, "error");
    }
  }

  function ruleSummary(rule) {
    const event = catalogEvents().find((item) => item.id === (rule.trigger.types[0] || ""));
    const type = event ? event.label : rule.trigger.types[0] || "cualquier evento";
    const extras = [];
    for (const [id, value] of Object.entries(rule.trigger)) {
      if (id === "types" || value === undefined || value === "" || value === false) continue;
      const parameter = state.catalog && state.catalog.parameters ? state.catalog.parameters[id] : null;
      const amount =
        event && state.catalog && state.catalog.amountLabels ? state.catalog.amountLabels[event.id] : null;
      let label = parameter ? parameter.label : id;
      if (amount && id === "minAmount") label = amount.min;
      if (amount && id === "maxAmount") label = amount.max;
      if (amount && id === "minCount" && amount.countMin) label = amount.countMin;
      if (amount && id === "maxCount" && amount.countMax) label = amount.countMax;
      extras.push(`${label}: ${value}`);
    }
    if (rule.cooldown) extras.push(`enfriamiento ${rule.cooldown}s`);
    if (
      Array.isArray(rule.allowedRoles) &&
      rule.allowedRoles.length &&
      !rule.allowedRoles.includes("everyone")
    ) {
      extras.push(`roles: ${rule.allowedRoles.map((role) => ROLE_LABELS[role] || role).join("/")}`);
    }
    const platforms = rule.platforms.length
      ? rule.platforms.map((item) => PLATFORM_LABELS[item]).join(" + ")
      : "Todas las plataformas";
    return `${platforms} · ${type}${extras.length ? ` · ${extras.join(" · ")}` : ""}`;
  }

  function renderRules() {
    const list = $("rule-list");
    list.replaceChildren();
    if (!state.rules.rules.length) {
      list.appendChild(el("p", "empty", "Sin reglas todavía."));
      return;
    }
    for (const rule of state.rules.rules) {
      const row = el("div", "rule");
      row.dataset.enabled = String(rule.enabled);
      const toggle = el("label", "switch");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = rule.enabled;
      input.addEventListener("change", () =>
        saveRuleList(
          state.rules.rules.map((item) => (item.id === rule.id ? { ...item, enabled: input.checked } : item)),
        ),
      );
      toggle.append(input, el("span"));
      const body = el("div", "rule-body");
      body.appendChild(el("div", "rule-name", rule.name));
      const summary = ruleSummary(rule);
      const meta = el("div", "rule-meta", summary);
      meta.title = summary;
      body.appendChild(meta);
      const actions = el("div", "rule-actions");
      const test = el("button", "btn btn-small", "Probar");
      test.type = "button";
      test.title = "Probar esta regla con un evento local";
      test.addEventListener("click", () => {
        void testRule(rule);
      });
      const edit = el("button", "btn btn-small", "Editar");
      edit.type = "button";
      edit.title = "Editar esta regla";
      edit.addEventListener("click", () => editRule(rule));
      const remove = el("button", "btn btn-small", "Eliminar");
      remove.type = "button";
      remove.title = "Eliminar esta regla";
      remove.addEventListener("click", () => {
        if (confirm(`¿Eliminar la regla «${rule.name}»?`))
          saveRuleList(state.rules.rules.filter((item) => item.id !== rule.id));
      });
      actions.append(test, edit, remove);
      row.append(toggle, body, actions);
      list.appendChild(row);
    }
  }

  async function saveRuleList(rules) {
    const form = $("rule-form");
    setFormState(form, "saving", "Guardando reglas…");
    try {
      state.rules = await api("/api/multichat/rules", {
        method: "PUT",
        body: { revision: state.rules.revision, rules },
      });
      renderRules();
      setFormState(form, "saved", "Reglas guardadas.");
      toast("Reglas guardadas.", "ok");
      return true;
    } catch (error) {
      if (error.status === 409) {
        setFormState(form, "error", "Las reglas cambiaron en otra ventana. Recargando…");
        toast("Las reglas cambiaron en otra ventana; recargando.", "error");
        await loadRules();
      } else {
        setFormState(form, "error", error.message);
        toast(error.message, "error");
      }
      return false;
    }
  }

  function editRule(rule) {
    state.editingRule = rule.id;
    clearRuleFieldErrors();
    $("rule-form-title").textContent = "Editar regla";
    $("rule-cancel").hidden = false;
    $("rule-name").value = rule.name;
    const triggerType = rule.trigger.types[0] || "chat";
    const triggerEvent = catalogEvents().find((item) => item.id === triggerType);
    const platform =
      rule.platforms.length === 1
        ? rule.platforms[0]
        : triggerEvent &&
            triggerEvent.compatibility !== "shared" &&
            triggerEvent.compatibility !== "both-specific"
          ? triggerEvent.compatibility
          : "all";
    $("rule-platform").value = platform;
    renderRuleTypeOptions(triggerType);
    renderRuleConditions(rule.trigger);
    renderRuleCompatibility();
    renderRuleActions(rule.steps[0]?.kind);
    syncRuleTemplates();
    $("rule-cooldown").value = rule.cooldown ?? "";
    $("rule-user-cooldown").value = rule.userCooldown ?? "";
    const advanced = $("rule-advanced");
    if (advanced) {
      const hasFilters = Object.entries(rule.trigger).some(
        ([key, value]) => key !== "types" && value !== undefined && value !== "" && value !== false,
      );
      advanced.open =
        hasFilters ||
        rule.cooldown != null ||
        rule.userCooldown != null ||
        (Array.isArray(rule.allowedRoles) && rule.allowedRoles.length > 0);
    }
    setRuleRoles(rule.allowedRoles);
    const step = rule.steps[0];
    if (step) {
      $("rule-step-value").value =
        step.kind === "sound" || step.kind === "media" || step.kind === "webhook"
          ? step.url
          : step.kind === "speak"
            ? step.text
            : step.kind === "obsScene"
              ? step.scene
              : "";
      if (step.kind === "speak") {
        $("rule-voice").value = step.voice || "";
        $("rule-rate").value = step.rate ?? 1;
        $("rule-pitch").value = step.pitch ?? 1;
        $("rule-volume").value = step.volume ?? 1;
      }
      if (step.kind === "counter") {
        $("rule-counter-op").value = step.op || "increment";
        $("rule-counter-key").value = step.key || "";
        $("rule-counter-value").value = step.value ?? "";
        syncCounterStepFields();
      }
      if (step.kind === "obs") {
        $("rule-obs-action").value = step.action || "set_scene";
        $("rule-obs-scene").value = step.sceneName || "";
        $("rule-obs-source").value = step.sourceName || "";
        $("rule-obs-visible").value =
          step.visible === true ? "true" : step.visible === false ? "false" : "toggle";
        syncObsStepFields();
        syncObsSceneList();
      }
    }
    const intro = rule.introSound;
    $("rule-intro-enabled").checked = Boolean(intro);
    $("rule-intro-url").value = intro?.url ?? "";
    $("rule-intro-volume").value = intro?.volume ?? 1;
    $("rule-intro-options").hidden = !intro;
    $("rule-intro-status").textContent = "";
    $("rule-test-result").hidden = true;
    $("rule-test-result").textContent = "";
    $("rule-test-result").className = "rule-test-result";
    $("rule-name").focus();
  }

  $("rule-cancel").addEventListener("click", () => resetRuleForm());
  function resetRuleForm() {
    state.editingRule = null;
    $("rule-form-title").textContent = "Nueva regla";
    $("rule-cancel").hidden = true;
    clearRuleFieldErrors();
    $("rule-form").reset();
    const advanced = $("rule-advanced");
    if (advanced) advanced.open = false;
    $("rule-test-result").hidden = true;
    $("rule-test-result").textContent = "";
    $("rule-test-result").className = "rule-test-result";
    $("rule-preview-status").textContent = "";
    $("rule-intro-options").hidden = true;
    $("rule-intro-status").textContent = "";
    renderRuleTypeOptions();
    renderRuleConditions({});
    renderRuleCompatibility();
    renderRuleActions();
    setRuleRoles();
    syncRuleTemplates();
  }

  $("rule-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    clearRuleFieldErrors();
    const invalidFields = new Set();
    const addInvalid = (field, message) => {
      if (!field) return;
      setFieldError(field, message);
      invalidFields.add(field);
    };

    const nameInput = $("rule-name");
    const name = nameInput.value.trim();
    if (!name) addInvalid(nameInput, "Escribe un nombre para la regla.");
    else if (name.length > 100) addInvalid(nameInput, "El nombre admite como máximo 100 caracteres.");

    const eventDef = currentCatalogEvent();
    const platform = $("rule-platform").value;
    if (!eventDef) {
      addInvalid($("rule-type"), "Selecciona un tipo de evento del catálogo.");
    } else if (!platformAllows(eventDef, platform)) {
      addInvalid(
        $("rule-type"),
        "El evento elegido no está disponible para esa plataforma. Cambia la plataforma o el tipo de evento.",
      );
    }

    const { values, invalidFields: conditionFields } = readRuleConditions({ mark: true });
    for (const field of conditionFields) invalidFields.add(field);

    const cooldownInput = $("rule-cooldown");
    const rawCooldown = cooldownInput.value.trim();
    if (rawCooldown !== "") {
      const cooldown = Number(rawCooldown);
      if (!Number.isFinite(cooldown) || cooldown < 0) {
        addInvalid(cooldownInput, "El enfriamiento global debe ser un número igual o mayor que 0.");
      }
    }
    const userCooldownInput = $("rule-user-cooldown");
    const rawUserCooldown = userCooldownInput.value.trim();
    if (rawUserCooldown !== "") {
      const userCooldown = Number(rawUserCooldown);
      if (!Number.isFinite(userCooldown) || userCooldown < 0) {
        addInvalid(userCooldownInput, "El enfriamiento por usuario debe ser un número igual o mayor que 0.");
      }
    }

    const kind = $("rule-step-kind").value;
    const valueInput = $("rule-step-value");
    const value = valueInput.value.trim();
    const counterKeyInput = $("rule-counter-key");
    const counterOp = $("rule-counter-op")?.value || "increment";
    const counterKey = (counterKeyInput?.value || "").trim();
    const counterRawValue = $("rule-counter-value")?.value.trim() || "";
    const obsAction = $("rule-obs-action")?.value || "set_scene";
    const obsScene = ($("rule-obs-scene")?.value || "").trim();
    const obsSource = ($("rule-obs-source")?.value || "").trim();
    const obsVisible = $("rule-obs-visible")?.value || "toggle";
    if (kind === "counter") {
      if (!counterKey) addInvalid(counterKeyInput, "El contador necesita una clave, por ejemplo «visitas».");
      else if (!/^[A-Za-z0-9_-]{1,64}$/.test(counterKey)) {
        addInvalid(counterKeyInput, "La clave admite letras, números, guiones y guiones bajos (hasta 64).");
      }
      if (counterOp !== "reset" && counterRawValue !== "" && !Number.isInteger(Number(counterRawValue))) {
        addInvalid($("rule-counter-value"), "La cantidad debe ser un número entero igual o mayor que 0.");
      }
    } else if (kind === "obs") {
      if (obsAction === "set_scene" && !obsScene)
        addInvalid($("rule-obs-scene"), "Escribe o elige la escena de destino.");
      if (obsAction !== "set_scene" && !obsSource)
        addInvalid($("rule-obs-source"), "Escribe el nombre de la fuente en OBS.");
    } else if (!value) {
      addInvalid(
        valueInput,
        kind === "speak" ? "Escribe el texto que se leerá con TTS." : "La acción necesita un valor.",
      );
    } else if (kind === "speak" && value.length > 300) {
      addInvalid(valueInput, `El texto de voz admite como máximo 300 caracteres (actual: ${value.length}).`);
    } else if (
      (kind === "sound" || kind === "media" || kind === "webhook") &&
      !/^(https?:\/\/|\/media\/)/.test(value)
    ) {
      addInvalid(valueInput, "Usa una URL http(s) o un archivo /media/…");
    }

    const introEnabled = $("rule-intro-enabled").checked;
    const introInput = $("rule-intro-url");
    const introUrl = introInput.value.trim();
    if (introEnabled) {
      $("rule-intro-options").hidden = false;
      if (!introUrl) addInvalid(introInput, "Selecciona el sonido de entrada o desactiva la opción.");
      else if (!/^(https?:\/\/|\/media\/)/.test(introUrl)) {
        addInvalid(introInput, "El sonido de entrada debe ser una URL http(s) o un archivo /media/…");
      }
    }

    const invalid = [...invalidFields];
    if (invalid.length) {
      const advanced = $("rule-advanced");
      // Any invalid field inside block B (conditions or cooldowns) must be
      // visible, otherwise it cannot receive focus and the message is unseen.
      if (advanced && invalid.some((field) => advanced.contains(field))) {
        advanced.open = true;
      }
      const summary =
        invalid.length === 1
          ? "Revisa el campo marcado antes de guardar."
          : `Revisa ${invalid.length} campos marcados antes de guardar.`;
      setFormState(form, "error", summary);
      invalid[0].focus({ preventScroll: true });
      invalid[0].scrollIntoView({ block: "nearest" });
      toast(summary, "error");
      return;
    }
    let step;
    if (kind === "sound" || kind === "media" || kind === "webhook") step = { kind, url: value };
    else if (kind === "speak") {
      step = {
        kind,
        text: value,
        rate: boundedNumber($("rule-rate").value, 0.5, 2, 1),
        pitch: boundedNumber($("rule-pitch").value, 0, 2, 1),
        volume: boundedNumber($("rule-volume").value, 0, 1, 1),
      };
      if ($("rule-voice").value) step.voice = $("rule-voice").value;
    } else if (kind === "obsScene") step = { kind, scene: value };
    else if (kind === "counter") {
      step = { kind, op: counterOp, key: counterKey };
      if (counterOp !== "reset" && counterRawValue !== "") step.value = Number(counterRawValue);
    } else if (kind === "obs") {
      step = { kind, action: obsAction };
      if (obsAction === "set_scene") step.sceneName = obsScene;
      else {
        step.sourceName = obsSource;
        if (obsScene) step.sceneName = obsScene;
        if (obsAction === "set_source_visible") {
          step.visible = obsVisible === "toggle" ? "toggle" : obsVisible === "true";
        }
      }
    } else step = { kind, url: value };
    const platforms = platform === "all" ? [] : [platform];
    const trigger = { types: [eventDef.id], ...values };
    const rule = {
      id: state.editingRule || `rule-${Date.now().toString(36)}`,
      name,
      enabled: true,
      platforms,
      trigger,
      steps: [step],
    };
    if (rawCooldown !== "") rule.cooldown = Number(rawCooldown);
    if (rawUserCooldown !== "") rule.userCooldown = Number(rawUserCooldown);
    const roles = readRuleRoles();
    if (roles) rule.allowedRoles = roles;
    if (introEnabled) {
      rule.introSound = {
        kind: "sound",
        url: introUrl,
        volume: boundedNumber($("rule-intro-volume").value, 0, 1, 1),
      };
    }
    const existing = state.editingRule
      ? state.rules.rules.find((item) => item.id === state.editingRule)
      : null;
    if (existing) rule.enabled = existing.enabled;
    const rules = existing
      ? state.rules.rules.map((item) => (item.id === rule.id ? rule : item))
      : [...state.rules.rules, rule];
    if (await saveRuleList(rules)) resetRuleForm();
  });

  function refreshRuleErrorSummary() {
    const form = $("rule-form");
    const saveState = form.querySelector(".save-state");
    if (!saveState || saveState.dataset.state !== "error") return;
    const count = form.querySelectorAll(".field-error:not([hidden])").length;
    if (!count) {
      setFormState(form, "", "");
      return;
    }
    setFormState(
      form,
      "error",
      count === 1
        ? "Revisa el campo marcado antes de guardar."
        : `Revisa ${count} campos marcados antes de guardar.`,
    );
  }

  function handleRuleFormEdit(target) {
    if (!(target instanceof Element)) return;
    const field = target.closest("input, select, textarea");
    if (!field || !$("rule-form").contains(field)) return;
    if ($("rule-conditions").contains(field)) clearRuleConditionErrors();
    else clearFieldError(field);
    if (field.id === "rule-platform") clearFieldError($("rule-type"));
    if (field.id === "rule-platform" || field.id === "rule-type" || field.id === "rule-step-kind") {
      clearFieldError($("rule-step-value"));
    }
    if (field.id === "rule-intro-enabled") clearFieldError($("rule-intro-url"));
    refreshRuleErrorSummary();
  }
  $("rule-form").addEventListener("input", (event) => handleRuleFormEdit(event.target));
  $("rule-form").addEventListener("change", (event) => handleRuleFormEdit(event.target));

  $("rule-new").addEventListener("click", () => {
    resetRuleForm();
    $("rule-name").focus();
  });

  $("rule-platform").addEventListener("change", () => {
    const { values } = readRuleConditions();
    syncRuleFields(values);
    syncRuleTemplates();
  });
  $("rule-type").addEventListener("change", () => {
    renderRuleConditions({});
    renderRuleCompatibility();
    renderRuleActions();
  });
  $("rule-step-kind").addEventListener("change", syncRuleActionFields);
  $("rule-counter-op")?.addEventListener("change", syncCounterStepFields);
  $("rule-obs-action")?.addEventListener("change", syncObsStepFields);
  $("rule-preview").addEventListener("click", previewRuleVoice);
  $("rule-intro-enabled").addEventListener("change", () => {
    $("rule-intro-options").hidden = !$("rule-intro-enabled").checked;
    if (!$("rule-intro-enabled").checked) $("rule-intro-status").textContent = "";
  });
  $("rule-intro-preview").addEventListener("click", previewIntroSound);
  $("rule-intro-upload")?.addEventListener("click", () => $("rule-intro-file")?.click());
  $("rule-intro-file")?.addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (file) void uploadIntroSound(file);
  });
  $("rule-tts-chips")?.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-var]");
    if (chip) insertIntoValue(chip.dataset.var);
  });
  $("rule-tts-example")?.addEventListener("click", () => insertIntoValue(TTS_EXAMPLE_TEXT));
  renderTtsVarChips();
  $("rule-voice-refresh").addEventListener("click", async () => {
    $("rule-voice-status").textContent = "Buscando voces instaladas…";
    await populateVoices(true);
  });
  $("rule-templates").addEventListener("click", (event) => {
    const button = event.target.closest("[data-template]");
    if (button) void installTemplate(button.dataset.template);
  });
  $("rule-history-clear").addEventListener("click", () => {
    state.ruleHistory = [];
    renderRuleHistory();
  });
  if (typeof speechSynthesis !== "undefined") {
    speechSynthesis.addEventListener("voiceschanged", () => {
      void populateVoices(false);
    });
  }
  void populateVoices(true);
  renderRuleHistory();

  // ---------- OBS scenes ----------
  async function loadScenes() {
    try {
      const scenes = await api("/api/multichat/obs/scenes");
      renderScenes(Array.isArray(scenes) ? scenes : [], state.status?.obs?.currentScene);
    } catch (error) {
      toast(error.message, "error");
    }
  }

  function renderScenes(scenes, current) {
    const grid = $("obs-scenes");
    grid.replaceChildren();
    if (!scenes.length) {
      grid.appendChild(el("p", "empty", "Sin escenas. Conecta OBS o actualiza."));
      return;
    }
    for (const scene of scenes) {
      const card = el("div", `scene${scene === current ? " is-current" : ""}`);
      card.appendChild(el("span", "", scene));
      const button = el("button", "", scene === current ? "Actual" : "Cambiar");
      button.type = "button";
      button.disabled = scene === current;
      button.addEventListener("click", async () => {
        button.disabled = true;
        button.textContent = "Cambiando…";
        try {
          const response = await api("/api/multichat/obs/scenes", { method: "POST", body: { scene } });
          if (response?.status) {
            state.status = response.status;
            renderStatus();
          } else {
            await loadStatus();
          }
          toast(`Escena cambiada a «${scene}».`, "ok");
        } catch (error) {
          button.disabled = false;
          button.textContent = "Cambiar";
          toast(error.message, "error");
        }
      });
      card.appendChild(button);
      grid.appendChild(card);
    }
  }

  $("obs-refresh").addEventListener("click", () => loadScenes());

  // ---------- Points ----------
  const POINTS_PAGE = 50;
  const POINTS_STEP = 25;
  const POINTS_ALL_CAP = 2000;

  function pointsUrl(limit, offset, query) {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (query) params.set("q", query);
    if (state.pointsPlatform) params.set("platform", state.pointsPlatform);
    return `/api/sessions/${encodeURIComponent(state.pointsUsername)}/points?${params}`;
  }

  function renderPointsCount() {
    const { rows, total, query } = state.points;
    const count = $("points-count");
    count.textContent = `Mostrando ${rows.length} de ${total} usuario${total === 1 ? "" : "s"}${query ? ` para «${query}»` : ""}`;
    $("points-controls").hidden = total === 0;
    $("points-more").disabled = rows.length >= total;
    $("points-all").disabled = rows.length >= total || rows.length >= POINTS_ALL_CAP;
    $("points-less").hidden = rows.length <= POINTS_PAGE;
  }

  async function loadPoints() {
    if (!state.pointsUsername) {
      const name = state.settings?.tiktok?.username || state.status?.tiktok?.channel || "";
      if (name) state.pointsUsername = name;
      $("points-username").value = state.pointsUsername;
    }
    if (!state.pointsUsername) return;
    $("points-result").replaceChildren(el("p", "empty", "Cargando ranking…"));
    try {
      const data = await api(pointsUrl(POINTS_PAGE, 0, state.points.query));
      state.pointsSettings = data.settings;
      fillPointsSettings(data.settings);
      state.points.rows = data.viewers || [];
      state.points.total = Number(data.total) || 0;
      state.points.offset = state.points.rows.length;
      renderLeaderboard(state.points.rows, state.points.total);
      $("points-save").disabled = false;
      $("points-reset").disabled = false;
    } catch (error) {
      state.points.rows = [];
      state.points.total = 0;
      $("points-controls").hidden = true;
      if (error.status === 404) {
        $("points-result").replaceChildren(el("p", "empty", "Ese canal todavía no tiene puntos guardados."));
      } else {
        $("points-result").replaceChildren(el("p", "empty", "No se pudo cargar el ranking."));
        toast(error.message, "error");
      }
    }
  }

  async function loadMorePoints(amount) {
    if (!state.pointsUsername || state.points.rows.length >= state.points.total) return;
    const button = $("points-more");
    button.disabled = true;
    button.textContent = "Cargando…";
    try {
      const data = await api(pointsUrl(amount, state.points.rows.length, state.points.query));
      state.points.rows = state.points.rows.concat(data.viewers || []);
      state.points.total = Number(data.total) || state.points.total;
      state.points.offset = state.points.rows.length;
      renderLeaderboard(state.points.rows, state.points.total);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      button.textContent = "Mostrar 25 más";
      renderPointsCount();
    }
  }

  async function loadAllPoints() {
    if (!state.pointsUsername || state.points.rows.length >= state.points.total) return;
    const button = $("points-all");
    button.disabled = true;
    button.textContent = "Cargando…";
    try {
      while (state.points.rows.length < state.points.total && state.points.rows.length < POINTS_ALL_CAP) {
        const remaining = Math.min(
          200,
          state.points.total - state.points.rows.length,
          POINTS_ALL_CAP - state.points.rows.length,
        );
        const data = await api(pointsUrl(remaining, state.points.rows.length, state.points.query));
        const page = data.viewers || [];
        if (page.length === 0) break;
        state.points.rows = state.points.rows.concat(page);
        state.points.total = Number(data.total) || state.points.total;
      }
      state.points.offset = state.points.rows.length;
      renderLeaderboard(state.points.rows, state.points.total);
      if (state.points.rows.length < state.points.total) {
        toast(
          `Se muestran los primeros ${state.points.rows.length} de ${state.points.total} usuarios.`,
          "warning",
        );
      }
    } catch (error) {
      toast(error.message, "error");
    } finally {
      button.textContent = "Mostrar todos";
      renderPointsCount();
    }
  }

  function fillPointsSettings(settings) {
    if (!settings) return;
    $("pts-per-message").value = String(settings.perMessage);
    $("pts-message-cooldown").value = String(settings.messageCooldownSeconds);
    $("pts-likes").value = String(settings.likesPerPoint);
    $("pts-per-coin").value = String(settings.perCoin);
    $("pts-per-follow").value = String(settings.perFollow);
    $("pts-per-share").value = String(settings.perShare);
    $("pts-per-subscribe").value = String(settings.perSubscribe);
    $("pts-per-join").value = String(settings.perJoin);
  }

  function platformIcon(platform) {
    const icons = {
      tiktok: "#icon-tiktok",
      twitch: "#icon-twitch",
      kick: "#icon-kick",
      youtube: "#icon-youtube",
    };
    const href = icons[platform] || "#icon-tiktok";
    return `<svg class="platform-icon-sm" aria-hidden="true"><use href="${href}"></use></svg>`;
  }

  function renderLeaderboard(viewers, total) {
    const result = $("points-result");
    result.replaceChildren();
    const count = Number(total) || viewers.length;
    if (!viewers.length) {
      result.appendChild(
        el(
          "p",
          "empty",
          state.points.query
            ? "Ningún espectador coincide con la búsqueda."
            : "Todavía no hay puntos para este canal.",
        ),
      );
      renderPointsCount();
      return;
    }
    const summary = el(
      "p",
      "card-note",
      `${viewers.length} de ${count} espectadores visibles · ordenados por puntos.`,
    );
    const table = el("table", "table");
    const thead = el("thead");
    const headRow = el("tr");
    for (const label of ["#", "Plataforma", "Espectador", "Puntos", "Mensajes", "Monedas"])
      headRow.appendChild(el("th", "", label));
    thead.appendChild(headRow);
    const tbody = el("tbody");
    viewers.forEach((viewer, index) => {
      const tr = el("tr");
      tr.appendChild(el("td", `rank rank-${index + 1}`, String(index + 1)));
      // Platform column with icon
      const platformTd = el("td", "platform-col");
      const viewerPlatform = viewer.platform || "tiktok";
      platformTd.innerHTML = platformIcon(viewerPlatform);
      tr.appendChild(platformTd);
      const name = el("td");
      name.appendChild(el("strong", "", viewer.nickname || viewer.uniqueId));
      const meta = el(
        "div",
        "muted",
        `@${viewer.uniqueId} · ${viewerPlatform.charAt(0).toUpperCase() + viewerPlatform.slice(1)}`,
      );
      name.appendChild(meta);
      tr.appendChild(name);
      tr.appendChild(el("td", "", String(viewer.points)));
      tr.appendChild(el("td", "", String(viewer.messages)));
      tr.appendChild(el("td", "", String(viewer.coins)));
      tbody.appendChild(tr);
    });
    table.append(thead, tbody);
    result.append(summary, table);
    renderPointsCount();
  }

  $("points-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = $("points-username").value.trim().replace(/^@/, "").toLowerCase();
    if (!name) return toast("Escribe un usuario de TikTok.", "error");
    state.pointsUsername = name;
    state.points.query = "";
    $("points-search").value = "";
    await loadPoints();
  });

  $("points-more").addEventListener("click", () => {
    void loadMorePoints(POINTS_STEP);
  });
  $("points-all").addEventListener("click", () => {
    void loadAllPoints();
  });
  $("points-less").addEventListener("click", () => {
    state.points.rows = state.points.rows.slice(0, POINTS_PAGE);
    state.points.offset = state.points.rows.length;
    renderLeaderboard(state.points.rows, state.points.total);
  });
  let pointsSearchTimer = 0;
  $("points-search").addEventListener("input", () => {
    clearTimeout(pointsSearchTimer);
    pointsSearchTimer = setTimeout(() => {
      state.points.query = $("points-search").value.trim();
      void loadPoints();
    }, 250);
  });

  // Platform filter tabs
  document.querySelectorAll("#points-platform-filter .platform-filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const platform = btn.dataset.platform || "";
      state.pointsPlatform = platform;
      document.querySelectorAll("#points-platform-filter .platform-filter-btn").forEach((other) => {
        other.classList.toggle("is-active", other === btn);
        other.setAttribute("aria-selected", other === btn ? "true" : "false");
      });
      void loadPoints();
    });
  });

  $("points-settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.pointsUsername) return;
    const form = event.currentTarget;
    const fields = [
      ["pts-per-message", "Por mensaje", 0, 1000],
      ["pts-message-cooldown", "Cooldown mensajes", 0, 86400],
      ["pts-likes", "Likes por punto", 1, 100000],
      ["pts-per-coin", "Puntos por moneda", 0, 1000],
      ["pts-per-follow", "Por follow", 0, 100000],
      ["pts-per-share", "Por share", 0, 100000],
      ["pts-per-subscribe", "Por suscripción", 0, 100000],
      ["pts-per-join", "Por entrada", 0, 100000],
    ];
    for (const [id, label, min, max] of fields) {
      const raw = $(id).value.trim();
      const val = Number(raw);
      if (!raw || !Number.isFinite(val) || val < min || val > max) {
        const message = `«${label}» debe ser un número entre ${min} y ${max}.`;
        setFormState(form, "error", message);
        $(id).focus();
        return toast(message, "error");
      }
    }
    const body = {
      perMessage: Number($("pts-per-message").value),
      messageCooldownSeconds: Number($("pts-message-cooldown").value),
      likesPerPoint: Number($("pts-likes").value),
      perCoin: Number($("pts-per-coin").value),
      perFollow: Number($("pts-per-follow").value),
      perShare: Number($("pts-per-share").value),
      perSubscribe: Number($("pts-per-subscribe").value),
      perJoin: Number($("pts-per-join").value),
    };
    setFormState(form, "saving", "Guardando reglas de puntos…");
    try {
      state.pointsSettings = await api(
        `/api/sessions/${encodeURIComponent(state.pointsUsername)}/points/settings`,
        { method: "PUT", body },
      );
      setFormState(form, "saved", "Reglas de puntos guardadas.");
      toast("Reglas de puntos guardadas.", "ok");
    } catch (error) {
      setFormState(form, "error", error.message);
      toast(error.message, "error");
    }
  });

  $("points-reset").addEventListener("click", async (event) => {
    if (!state.pointsUsername) return;
    const platformMsg = state.pointsPlatform ? ` (plataforma: ${state.pointsPlatform})` : "";
    if (!confirm(`¿Reiniciar todos los puntos de @${state.pointsUsername}${platformMsg}?`)) return;
    const button = event.currentTarget;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = "Reiniciando…";
    try {
      const url = state.pointsPlatform
        ? `/api/sessions/${encodeURIComponent(state.pointsUsername)}/points?platform=${encodeURIComponent(state.pointsPlatform)}`
        : `/api/sessions/${encodeURIComponent(state.pointsUsername)}/points`;
      await api(url, { method: "DELETE" });
      await loadPoints();
      toast("Ranking reiniciado.", "ok");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });

  // ---------- Appearance ----------
  function applyAppearance() {
    document.documentElement.dataset.compact = $("appearance-compact").checked ? "1" : "";
    document.documentElement.dataset.hidetimes = $("appearance-timestamps").checked ? "" : "1";
    const appearance = {
      accent: document.documentElement.dataset.accent || "violet",
      compact: $("appearance-compact").checked,
    };
    try {
      localStorage.setItem("multichat.appearance", JSON.stringify(appearance));
    } catch {
      /* private mode */
    }
    renderChat();
  }

  $("appearance-compact").addEventListener("change", applyAppearance);
  $("appearance-timestamps").addEventListener("change", applyAppearance);
  document.querySelectorAll("#accent-swatches [data-accent]").forEach((button) => {
    button.addEventListener("click", () => {
      document.documentElement.dataset.accent = button.dataset.accent;
      document
        .querySelectorAll("#accent-swatches [data-accent]")
        .forEach((other) => other.classList.toggle("is-active", other === button));
      applyAppearance();
    });
  });

  // ---------- Actions ----------
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-action]");
    if (!button || button.disabled) return;
    const action = button.dataset.action;
    button.disabled = true;
    try {
      if (action === "tiktok-connect") {
        const username = state.settings?.tiktok?.username || state.status?.tiktok?.channel || "";
        if (username) {
          state.status = await api("/api/multichat/tiktok", { method: "POST", body: { username } });
          renderStatus();
          toast("Conectando TikTok…", "ok");
        } else {
          showView("config");
          document.querySelector('#config-tabs [data-config-tab="cuentas"]')?.click();
          $("tiktok-username").focus();
          toast("Escribe tu usuario de TikTok para conectar.");
        }
      } else if (action === "tiktok-disconnect") {
        await api("/api/multichat/tiktok", { method: "DELETE" });
        await loadStatus();
        toast("TikTok desconectado.", "ok");
      } else if (action === "twitch-connect") {
        await api("/api/multichat/twitch", { method: "POST" });
        await loadStatus();
        toast("Conectando Twitch…", "ok");
      } else if (action === "twitch-disconnect") {
        await api("/api/multichat/twitch", { method: "DELETE" });
        await loadStatus();
        toast("Twitch desconectado.", "ok");
      } else if (action === "kick-connect") {
        const channel =
          $("kick-channel-input")?.value.trim() ||
          $("kick-channel")?.value.trim() ||
          state.settings?.kick?.channel ||
          "";
        if (!channel) {
          showView("inicio");
          $("kick-channel-input")?.focus();
          return toast("Escribe el canal de Kick para conectar.", "error");
        }
        await api("/api/multichat/connectors/kick/connect", { method: "POST", body: { channel } });
        await Promise.all([loadStatus(), loadSettings()]);
        toast("Conectando Kick…", "ok");
      } else if (action === "kick-disconnect") {
        await api("/api/multichat/connectors/kick/disconnect", { method: "POST" });
        await loadStatus();
        toast("Kick desconectado.", "ok");
      } else if (action === "youtube-connect") {
        const source =
          $("youtube-source-input")?.value.trim() ||
          $("youtube-source")?.value.trim() ||
          state.settings?.youtube?.source ||
          "";
        if (!source) {
          showView("inicio");
          $("youtube-source-input")?.focus();
          return toast("Escribe la URL, videoId o @handle del directo de YouTube.", "error");
        }
        await api("/api/multichat/connectors/youtube/connect", { method: "POST", body: { source } });
        await Promise.all([loadStatus(), loadSettings()]);
        toast("Conectando YouTube Live…", "ok");
      } else if (action === "youtube-disconnect") {
        await api("/api/multichat/connectors/youtube/disconnect", { method: "POST" });
        await loadStatus();
        toast("YouTube desconectado.", "ok");
      } else if (action === "obs-connect") {
        await api("/api/multichat/obs", { method: "POST" });
        await loadStatus();
        setTimeout(() => state.view === "obs" && loadScenes(), 1200);
        toast("Conectando OBS…", "ok");
      } else if (action === "obs-disconnect") {
        await api("/api/multichat/obs", { method: "DELETE" });
        await loadStatus();
        toast("OBS desconectado.", "ok");
      }
    } catch (error) {
      toast(error.message, "error");
    } finally {
      renderStatus();
    }
  });

  // ---------- Overlay links / storage / updates ----------
  // ---------- Panel OBS Studio: parámetros, vista previa y eventos de prueba ----------
  const OBS_CANVAS_WIDTH = 1920;
  const OBS_OVERLAY_DEFS = [
    {
      id: "chat",
      label: "Chat",
      path: "/overlays/chat.html",
      needsUsername: true,
      fields: [
        { key: "max", label: "Mensajes", kind: "number", def: 12, min: 1, max: 50 },
        { key: "fade", label: "Ocultar tras (s)", kind: "number", def: 30, min: 0, max: 3600 },
        { key: "joins", label: "Entradas", kind: "switch", def: false },
        { key: "gifts", label: "Regalos", kind: "switch", def: false },
        { key: "follows", label: "Follows", kind: "switch", def: false },
        { key: "multichat", label: "Feed multichat (sin sesión)", kind: "switch", def: true, always: true },
      ],
    },
    {
      id: "alerts",
      label: "Alertas",
      path: "/overlays/alerts.html",
      needsUsername: true,
      fields: [
        { key: "min", label: "Regalos ≥ (coins)", kind: "number", def: 1, min: 0, max: 1000000 },
        { key: "duration", label: "Duración (s)", kind: "number", def: 5, min: 1, max: 60 },
        { key: "follows", label: "Follows", kind: "switch", def: true },
        { key: "subs", label: "Suscripciones", kind: "switch", def: true },
        { key: "shares", label: "Shares", kind: "switch", def: true },
        { key: "multichat", label: "Feed multichat (sin sesión)", kind: "switch", def: true, always: true },
      ],
    },
    {
      id: "goal",
      label: "Objetivo",
      path: "/overlays/goal.html",
      needsUsername: true,
      fields: [
        {
          key: "metric",
          label: "Métrica",
          kind: "select",
          def: "likes",
          always: true,
          options: [
            ["likes", "Likes"],
            ["diamonds", "Coins"],
            ["follows", "Follows"],
            ["shares", "Shares"],
            ["viewers", "Viewers"],
          ],
        },
        { key: "target", label: "Meta", kind: "number", def: 10000, min: 1, always: true },
        { key: "label", label: "Etiqueta", kind: "text", def: "", max: 60, placeholder: "Like goal" },
        { key: "multichat", label: "Feed multichat (sin sesión)", kind: "switch", def: true, always: true },
      ],
    },
    {
      id: "leaderboard",
      label: "Ranking",
      path: "/overlays/leaderboard.html",
      needsUsername: true,
      fields: [
        {
          key: "metric",
          label: "Métrica",
          kind: "select",
          def: "gifts",
          options: [
            ["gifts", "Regalos"],
            ["likes", "Likes"],
            ["both", "Ambos"],
            ["points", "Puntos"],
          ],
        },
        { key: "limit", label: "Top (1-10)", kind: "number", def: 5, min: 1, max: 10 },
        { key: "title", label: "Título", kind: "text", def: "", max: 60, placeholder: "Top gifters" },
        { key: "id", label: "ID (varios paneles)", kind: "text", def: "default", max: 40 },
        { key: "multichat", label: "Feed multichat (sin sesión)", kind: "switch", def: true, always: true },
      ],
    },
    {
      id: "poll",
      label: "Encuesta",
      path: "/overlays/poll.html",
      needsUsername: false,
      fields: [
        { key: "width", label: "Ancho (px)", kind: "number", def: 420, min: 280, max: 720 },
        {
          key: "theme",
          label: "Tema",
          kind: "select",
          def: "dark",
          options: [
            ["dark", "Oscuro"],
            ["light", "Claro"],
          ],
        },
        { key: "accent", label: "Acento (#hex)", kind: "text", def: "", max: 7, placeholder: "#3e63dd" },
        { key: "hideAfter", label: "Ocultar al cerrar (s)", kind: "number", def: 15, min: 0, max: 600 },
      ],
    },
    {
      id: "wheel",
      label: "Ruleta",
      path: "/overlays/wheel.html",
      needsUsername: false,
      fields: [
        { key: "size", label: "Tamaño (px)", kind: "number", def: 360, min: 200, max: 560 },
        { key: "turns", label: "Vueltas", kind: "number", def: 4, min: 1, max: 9 },
        { key: "hold", label: "Mostrar resultado (s)", kind: "number", def: 5, min: 0, max: 600 },
        { key: "label", label: "Etiqueta", kind: "text", def: "", max: 60, placeholder: "Ruleta" },
      ],
    },
  ];
  // Test events now use the multichat simulator (POST /api/multichat/simulate, live pipeline):
  // no open TikTok session required, and every event runs unified rules, sounds/TTS,
  // points and the /ws/multichat broadcast that feeds the previews and OBS Browser Sources.
  const OBS_TEST_USER = { username: "usuario_prueba", displayName: "Usuario de prueba" };
  const OBS_TEST_EVENTS = {
    chat: { label: "Mensaje de chat", body: { type: "chat", message: "¡Este es un mensaje de prueba! 🔥" } },
    gift: { label: "Regalo", body: { type: "gift", giftName: "Rose", giftCoins: 1, giftCount: 5 } },
    follow: { label: "Follow", body: { type: "follow" } },
    share: { label: "Share", body: { type: "share" } },
    subscribe: { label: "Suscripción", body: { type: "subscribe", months: 1 } },
    like: { label: "Ráfaga de likes", body: { type: "like", count: 10, total: 10 } },
  };
  const OBS_TEST_PLATFORMS = ["tiktok", "twitch", "kick", "youtube"];

  /** Platform for single test events: the first connected one, TikTok as fallback. */
  function simTestPlatform() {
    const status = state.status || {};
    for (const platform of OBS_TEST_PLATFORMS) {
      if (status[platform] && status[platform].state === "connected") return platform;
    }
    return "tiktok";
  }

  function overlayDefinition(id) {
    return OBS_OVERLAY_DEFS.find((item) => item.id === id);
  }

  function overlayUsername() {
    return state.settings?.tiktok?.username || state.status?.tiktok?.channel || "";
  }

  const OVERLAY_PARAMS_KEY = "multichat.overlayParams";

  function coerceOverlayField(field, raw, fromStorage) {
    if (field.kind === "number") {
      let value = typeof raw === "number" ? raw : Number.parseFloat(String(raw ?? ""));
      if (!Number.isFinite(value)) return field.def;
      if (field.min !== undefined) value = Math.max(field.min, value);
      if (field.max !== undefined) value = Math.min(field.max, value);
      return value;
    }
    if (field.kind === "switch") {
      if (raw === true) return true;
      if (raw === false) return false;
      if (raw === "1" || raw === "true") return true;
      if (raw === "0" || raw === "false") return false;
      if (fromStorage) return Boolean(field.def);
      return field.def;
    }
    if (field.kind === "select") {
      const value = String(raw ?? "");
      return field.options.some(([option]) => option === value) ? value : field.def;
    }
    return typeof raw === "string" ? raw.slice(0, field.max ?? 200) : field.def;
  }

  function loadOverlayParams() {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(OVERLAY_PARAMS_KEY) || "{}") || {};
    } catch {
      saved = {};
    }
    const params = {};
    for (const def of OBS_OVERLAY_DEFS) {
      const entry = saved[def.id] ?? {};
      params[def.id] = {};
      for (const field of def.fields) {
        const raw = entry[field.key];
        params[def.id][field.key] =
          raw === undefined || raw === null ? field.def : coerceOverlayField(field, raw, true);
      }
    }
    return params;
  }

  let overlayParams = loadOverlayParams();

  function saveOverlayParams() {
    try {
      localStorage.setItem(OVERLAY_PARAMS_KEY, JSON.stringify(overlayParams));
    } catch {
      /* storage is a convenience only */
    }
  }

  function overlayQuery(id) {
    const def = overlayDefinition(id);
    const params = new URLSearchParams();
    const username = overlayUsername();
    if (def.needsUsername && username) params.set("username", username);
    if (TOKEN) params.set("token", TOKEN);
    for (const field of def.fields) {
      const value = overlayParams[id][field.key];
      if (!field.always && value === field.def) continue;
      params.set(field.key, field.kind === "switch" ? (value ? "1" : "0") : String(value));
    }
    return params.toString();
  }

  function overlayUrl(id) {
    const def = overlayDefinition(id);
    const query = overlayQuery(id);
    return query ? `${location.origin}${def.path}?${query}` : `${location.origin}${def.path}`;
  }

  // The preview shows realistic demo data when there is no real poll or wheel yet.
  // Copy/open links keep using overlayUrl(), so OBS never receives ?demo=1.
  function overlayPreviewUrl(id) {
    const url = new URL(overlayUrl(id));
    if (id === "poll" && pollLive === null) url.searchParams.set("demo", "1");
    if (id === "wheel" && wheelRows.length === 0) url.searchParams.set("demo", "1");
    return url.toString();
  }

  function refreshOverlayPreview() {
    const demoSpin = $("obs-preview-demo-spin");
    if (demoSpin) demoSpin.hidden = state.obsPreviewOverlay !== "wheel" || wheelRows.length > 0;
    if (state.view === "obs") setOverlayPreviewSrc(overlayPreviewUrl(state.obsPreviewOverlay));
  }

  function renderOverlayControls() {
    const host = $("overlay-params");
    if (!host) return;
    host.replaceChildren();
    for (const def of OBS_OVERLAY_DEFS) {
      const details = document.createElement("details");
      details.className = "overlay-param";
      details.dataset.overlay = def.id;
      details.open = def.id === state.obsPreviewOverlay;
      const summary = document.createElement("summary");
      summary.appendChild(el("span", "", def.label));
      summary.appendChild(el("span", "overlay-param-tag", def.path.replace("/overlays/", "")));
      const summaryBadge = el("span", "badge overlay-state-badge", "");
      summaryBadge.dataset.customizedBadge = def.id;
      summary.appendChild(summaryBadge);
      summary.appendChild(el("span", "rule-block-chevron", "⌄"));
      const body = el("div", "overlay-param-body");
      for (const field of def.fields) {
        const value = overlayParams[def.id][field.key];
        const inputId = `ovp-${def.id}-${field.key}`;
        if (field.kind === "switch") {
          const label = el("label", "check");
          const input = document.createElement("input");
          input.type = "checkbox";
          input.checked = value === true;
          input.addEventListener("change", () => {
            overlayParams[def.id][field.key] = input.checked;
            saveOverlayParams();
            scheduleOverlaySync();
          });
          label.append(input, el("span", "", field.label));
          body.appendChild(label);
          continue;
        }
        const label = el("label", "");
        label.appendChild(document.createTextNode(field.label));
        let input;
        if (field.kind === "select") {
          input = document.createElement("select");
          for (const [optionValue, optionLabel] of field.options) {
            const option = document.createElement("option");
            option.value = optionValue;
            option.textContent = optionLabel;
            input.appendChild(option);
          }
          input.value = value;
        } else {
          input = document.createElement("input");
          if (field.kind === "number") {
            input.type = "number";
            if (field.min !== undefined) input.min = String(field.min);
            if (field.max !== undefined) input.max = String(field.max);
            input.step = "1";
          } else {
            input.type = "text";
            if (field.max) input.maxLength = field.max;
          }
          input.value = String(value);
          if (field.placeholder) input.placeholder = field.placeholder;
        }
        input.id = inputId;
        input.addEventListener("change", () => {
          overlayParams[def.id][field.key] = coerceOverlayField(field, input.value, false);
          saveOverlayParams();
          scheduleOverlaySync();
        });
        label.appendChild(input);
        body.appendChild(label);
      }
      details.append(summary, body);
      host.appendChild(details);
    }
    applyOverlayBadges();
  }

  let overlaySyncTimer = null;

  function scheduleOverlaySync() {
    if (overlaySyncTimer) clearTimeout(overlaySyncTimer);
    overlaySyncTimer = setTimeout(() => {
      overlaySyncTimer = null;
      syncOverlayPanel();
    }, 400);
  }

  function syncOverlayPanel() {
    renderOverlayUrls();
    refreshOverlayPreview();
  }

  // Waiters resolved whenever the preview iframe finishes loading its current document.
  const previewReadyWaiters = new Set();

  function resolvePreviewReady() {
    for (const resolve of previewReadyWaiters) resolve(true);
    previewReadyWaiters.clear();
  }

  /** Resolves once the iframe has loaded `url` (or the current document after a timeout). */
  function waitForOverlayPreviewReady(url, timeoutMs = 3500) {
    const frame = $("obs-preview-frame");
    if (!frame) return Promise.resolve(false);
    const target = url || frame.dataset.url || "";
    const isReady = () => frame.dataset.loaded === "1" && (!target || frame.dataset.readyUrl === target);
    if (isReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        previewReadyWaiters.delete(onReady);
        clearTimeout(timer);
        resolve(value);
      };
      const onReady = () => {
        if (isReady()) finish(true);
      };
      const timer = setTimeout(() => finish(isReady()), timeoutMs);
      previewReadyWaiters.add(onReady);
    });
  }

  function setOverlayPreviewSrc(url) {
    const frame = $("obs-preview-frame");
    if (!frame || frame.dataset.url === url) return;
    frame.dataset.url = url;
    // The new document is not ready until its `load` event fires; clear the old marker so a
    // test event never races the navigation.
    frame.dataset.loaded = "";
    frame.dataset.readyUrl = "";
    frame.setAttribute("src", url);
  }

  function unloadOverlayPreview() {
    const frame = $("obs-preview-frame");
    if (!frame) return;
    frame.dataset.url = "";
    frame.dataset.loaded = "";
    frame.dataset.readyUrl = "";
    frame.setAttribute("src", "about:blank");
  }

  let previewScaleWatched = false;

  function ensurePreviewScale() {
    if (previewScaleWatched) return;
    const box = $("obs-preview");
    const frame = $("obs-preview-frame");
    if (!box || !frame) return;
    previewScaleWatched = true;
    const apply = (width) => {
      if (width > 0) frame.style.setProperty("--scale", String(width / OBS_CANVAS_WIDTH));
    };
    apply(box.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    new ResizeObserver((entries) => {
      for (const entry of entries) apply(entry.contentRect.width);
    }).observe(box);
  }

  function mountOverlayPreview() {
    ensurePreviewScale();
    const demoSpin = $("obs-preview-demo-spin");
    if (demoSpin) demoSpin.hidden = state.obsPreviewOverlay !== "wheel" || wheelRows.length > 0;
    const url = overlayPreviewUrl(state.obsPreviewOverlay);
    setOverlayPreviewSrc(url);
    schedulePreviewNudge(state.obsPreviewOverlay, url);
  }

  function setOverlayPreview(id) {
    if (!overlayDefinition(id)) return;
    state.obsPreviewOverlay = id;
    // The queue indicator only tracks the alerts overlay; reset it when leaving that tab.
    if (id !== "alerts") setAlertQueueCount(0);
    document.querySelectorAll("#obs-preview-tabs [data-overlay]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.overlay === id);
    });
    const details = document.querySelector(`#overlay-params .overlay-param[data-overlay="${id}"]`);
    if (details) details.open = true;
    const demoSpin = $("obs-preview-demo-spin");
    if (demoSpin) demoSpin.hidden = id !== "wheel" || wheelRows.length > 0;
    if (state.view === "obs") {
      const url = overlayPreviewUrl(id);
      setOverlayPreviewSrc(url);
      schedulePreviewNudge(id, url);
    }
  }

  /**
   * While the continuous test is running, a tab switch reloads the iframe and would wait for
   * the next cycle tick. Send one matching event as soon as the new document is subscribed so
   * Chat and Alerts show something immediately.
   */
  function previewNudgePayload(id) {
    const base = { platform: "tiktok", username: "vista_previa", displayName: "Vista previa", live: true };
    if (id === "chat") return { ...base, type: "chat", message: "Evento de prueba en la vista previa" };
    if (id === "alerts") return { ...base, type: "gift", giftName: "Rose", giftCoins: 1, giftCount: 1 };
    return null;
  }

  function schedulePreviewNudge(id, url) {
    if (!continuousSimTimer) return;
    const payload = previewNudgePayload(id);
    if (!payload) return;
    void waitForOverlayPreviewReady(url).then((ready) => {
      if (!ready || !continuousSimTimer || state.obsPreviewOverlay !== id) return;
      void postMultichatSimulation(payload).catch(() => {
        /* the continuous loop keeps running and reports its own errors */
      });
    });
  }

  function requestWheelPreviewSpin() {
    const frame = $("obs-preview-frame");
    if (state.obsPreviewOverlay !== "wheel" || !frame?.dataset.loaded || !frame.contentWindow) {
      setOverlayTestStatus("La vista previa de la ruleta aún se está cargando.");
      return;
    }
    try {
      frame.contentWindow.postMessage(
        { source: "tiklive:overlay-demo", overlay: "wheel", action: "spin" },
        location.origin,
      );
      setOverlayTestStatus("Girando la ruleta de prueba…");
    } catch {
      setOverlayTestStatus("No se pudo girar la ruleta de prueba.");
    }
  }

  function renderOverlayUrls() {
    const list = $("overlay-urls");
    if (!list) return;
    list.replaceChildren();
    for (const def of OBS_OVERLAY_DEFS) {
      const url = overlayUrl(def.id);
      const row = el("div", "url-row");
      row.appendChild(el("span", "label", def.label));
      const badge = el("span", "badge overlay-state-badge", "");
      badge.dataset.customizedBadge = def.id;
      row.appendChild(badge);
      const code = el("code", "", url);
      code.title = url;
      const copy = el("button", "btn btn-small", "Copiar URL");
      copy.type = "button";
      copy.addEventListener("click", () => {
        navigator.clipboard
          .writeText(url)
          .then(() => toast("URL copiada.", "ok"))
          .catch(() => toast("No se pudo copiar.", "error"));
      });
      const open = el("button", "btn btn-small", "Abrir en navegador");
      open.type = "button";
      open.addEventListener("click", () => openExternal(url));
      const customize = el("button", "btn btn-small", "Personalizar");
      customize.type = "button";
      customize.addEventListener("click", () => {
        setOverlayPreview(def.id);
        void openOverlayEditor(def.id);
      });
      row.append(code, copy, open, customize);
      list.appendChild(row);
    }
    applyOverlayBadges();
  }

  // ---------- Editor de código de overlays (Personalizar) ----------
  // Edits the user's copy of a factory overlay. The server stores the parts under
  // <dataDir>/custom-overlays/ and serves them in place of /overlays/<name>.html.
  const overlayEditor = { name: "", lang: "html", source: null };
  const OVERLAY_EDITOR_FILES = {
    html: "template.html · estructura",
    css: "style.css · estilos",
    js: "script.js · lógica y conexión",
  };

  function applyOverlayBadges() {
    document.querySelectorAll("[data-customized-badge]").forEach((node) => {
      const customized = state.overlayCustomized[node.dataset.customizedBadge] === true;
      node.textContent = customized ? "Personalizado" : "Original";
      node.dataset.state = customized ? "connected" : "disabled";
    });
  }

  async function refreshOverlayCustomizations() {
    await Promise.all(
      OBS_OVERLAY_DEFS.map(async (def) => {
        try {
          const data = await api(`/api/overlays/${encodeURIComponent(def.id)}/source`);
          state.overlayCustomized[def.id] = data.customized === true;
        } catch {
          state.overlayCustomized[def.id] = false;
        }
      }),
    );
    applyOverlayBadges();
  }

  function renderOverlayEditorChrome() {
    const def = overlayDefinition(overlayEditor.name);
    const title = $("overlay-code-title");
    if (title && def) title.textContent = `Personalizar ${def.label}`;
    const customized = state.overlayCustomized[overlayEditor.name] === true;
    const badge = $("overlay-code-state");
    if (badge) {
      badge.textContent = customized ? "Personalizado" : "Original";
      badge.dataset.state = customized ? "connected" : "disabled";
    }
    document.querySelectorAll("#overlay-code-tabs [data-lang]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.lang === overlayEditor.lang);
    });
    const file = $("overlay-code-file");
    if (file) file.textContent = OVERLAY_EDITOR_FILES[overlayEditor.lang] ?? "";
  }

  function syncOverlayCodeFromEditor() {
    const editor = $("overlay-code-editor");
    if (editor && overlayEditor.source) overlayEditor.source[overlayEditor.lang] = editor.value;
  }

  function renderOverlayCode() {
    const editor = $("overlay-code-editor");
    if (!editor || !overlayEditor.source) return;
    editor.value = overlayEditor.source[overlayEditor.lang] ?? "";
  }

  async function loadOverlayEditorSource(id) {
    const data = await api(`/api/overlays/${encodeURIComponent(id)}/source`);
    return {
      source: { html: data.html ?? "", css: data.css ?? "", js: data.js ?? "" },
      customized: data.customized === true,
    };
  }

  async function openOverlayEditor(id) {
    const modal = $("overlay-code-modal");
    const editor = $("overlay-code-editor");
    if (!modal || !editor || !overlayDefinition(id)) return;
    overlayEditor.name = id;
    overlayEditor.lang = "html";
    overlayEditor.source = null;
    editor.disabled = true;
    editor.value = "Cargando el código del overlay…";
    renderOverlayEditorChrome();
    modal.showModal();
    try {
      const loaded = await loadOverlayEditorSource(id);
      overlayEditor.source = loaded.source;
      state.overlayCustomized[id] = loaded.customized;
      applyOverlayBadges();
      renderOverlayEditorChrome();
      renderOverlayCode();
      editor.disabled = false;
      editor.focus();
    } catch (error) {
      editor.value = "";
      modal.close();
      toast(`No se pudo cargar el código del overlay: ${errorMessage(error)}`, "error");
    }
  }

  function reloadOverlayPreview(id) {
    const url = new URL(overlayUrl(id), location.origin);
    url.searchParams.set("_r", String(Date.now()));
    setOverlayPreviewSrc(url.toString());
  }

  async function saveOverlayCode() {
    syncOverlayCodeFromEditor();
    if (!overlayEditor.name || !overlayEditor.source) return;
    const button = $("overlay-code-save");
    if (button) button.disabled = true;
    try {
      await api(`/api/overlays/${encodeURIComponent(overlayEditor.name)}/source`, {
        method: "PUT",
        body: overlayEditor.source,
      });
      state.overlayCustomized[overlayEditor.name] = true;
      applyOverlayBadges();
      renderOverlayEditorChrome();
      state.obsPreviewOverlay = overlayEditor.name;
      reloadOverlayPreview(overlayEditor.name);
      toast("Overlay guardado: la vista previa ya usa tu versión.", "ok");
    } catch (error) {
      toast(`No se pudo guardar: ${errorMessage(error)}`, "error");
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function restoreOverlayCode() {
    if (!overlayEditor.name) return;
    if (!window.confirm("Se eliminará tu versión personalizada y volverá el diseño original. ¿Continuar?"))
      return;
    const button = $("overlay-code-restore");
    if (button) button.disabled = true;
    try {
      await api(`/api/overlays/${encodeURIComponent(overlayEditor.name)}/source`, { method: "DELETE" });
      const loaded = await loadOverlayEditorSource(overlayEditor.name);
      overlayEditor.source = loaded.source;
      state.overlayCustomized[overlayEditor.name] = false;
      applyOverlayBadges();
      renderOverlayEditorChrome();
      renderOverlayCode();
      state.obsPreviewOverlay = overlayEditor.name;
      reloadOverlayPreview(overlayEditor.name);
      toast("Overlay restaurado al diseño original.", "ok");
    } catch (error) {
      toast(`No se pudo restaurar: ${errorMessage(error)}`, "error");
    } finally {
      if (button) button.disabled = false;
    }
  }

  (function wireOverlayEditor() {
    const tabs = $("overlay-code-tabs");
    if (tabs) {
      tabs.addEventListener("click", (event) => {
        const button = event.target.closest("[data-lang]");
        if (!button || !button.dataset.lang) return;
        syncOverlayCodeFromEditor();
        overlayEditor.lang = button.dataset.lang;
        renderOverlayEditorChrome();
        renderOverlayCode();
        const editor = $("overlay-code-editor");
        if (editor) editor.focus();
      });
    }
    const editor = $("overlay-code-editor");
    if (editor) {
      editor.addEventListener("keydown", (event) => {
        if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.setRangeText("  ", start, end, "end");
        editor.selectionStart = start + 2;
        editor.selectionEnd = start + 2;
      });
    }
    const save = $("overlay-code-save");
    if (save) save.addEventListener("click", () => void saveOverlayCode());
    const restore = $("overlay-code-restore");
    if (restore) restore.addEventListener("click", () => void restoreOverlayCode());
    const dismiss = $("overlay-code-dismiss");
    if (dismiss) {
      dismiss.addEventListener("click", () => {
        syncOverlayCodeFromEditor();
        $("overlay-code-modal").close();
      });
    }
    const modal = $("overlay-code-modal");
    if (modal) {
      // Esc cancels the native dialog; keep unsynced edits by storing them first.
      modal.addEventListener("close", () => syncOverlayCodeFromEditor());
      modal.addEventListener("cancel", () => syncOverlayCodeFromEditor());
    }
  })();

  function setOverlayTestStatus(message) {
    const status = $("obs-preview-status");
    if (status) status.textContent = message;
  }

  // ---------- Prueba continua del panel OBS ----------
  // Drives POST /api/multichat/simulate (live pipeline) with a rotating, realistic
  // Spanish catalog: every event runs unified rules, sounds/TTS, points and reaches
  // the six overlay previews and any OBS Browser Source over /ws/multichat. No open
  // TikTok session is required. The cycle also votes on the active poll and spins
  // the prize wheel periodically.
  const CONTINUOUS_SIM_PLATFORMS = [
    {
      platform: "tiktok",
      users: [
        { username: "sofi_mx", displayName: "Sofía Ramírez" },
        { username: "el_brayan", displayName: "Brayan López" },
        { username: "daniela.cr", displayName: "Daniela Castro" },
      ],
    },
    {
      platform: "twitch",
      users: [
        { username: "pixel_ana", displayName: "AnaPixel" },
        { username: "don_chuy", displayName: "Don Chuy" },
        { username: "la_pau", displayName: "Pau González" },
      ],
    },
    {
      platform: "kick",
      users: [
        { username: "richi_gt", displayName: "Richi GT" },
        { username: "majo_plays", displayName: "Majo Plays" },
        { username: "el_tito", displayName: "El Tito" },
      ],
    },
    {
      platform: "youtube",
      users: [
        { username: "carlos.mx", displayName: "Carlos Méndez" },
        { username: "lucy_vlogs", displayName: "Lucy Vlogs" },
        { username: "jorge_rdz", displayName: "Jorge Rodríguez" },
      ],
    },
  ];
  const CONTINUOUS_SIM_COMMENTS = [
    "¡Qué buen stream! 🔥",
    "Saludos desde Monterrey 🇲🇽",
    "¿Jugamos otra ronda?",
    "Ese clip fue increíble jajaja",
    "Primera vez por aquí, me quedo",
    "¿Puedes saludar a mi hermana?",
    "La música de fondo está brutal",
    "¡Vamos por el objetivo!",
    "No puedo creer esa jugada",
    "Buenas noches desde Bogotá",
    "¿De qué país nos ves hoy?",
    "Ese regalo se merece un baile",
    "Ya seguí el canal, felicidades",
    "¿Cuánto falta para el sorteo?",
    "El chat está muy tranquilo hoy",
    "¡Dale like para que llegue a la meta!",
    "Me encanta la energía del directo",
    "¿Subes el clip a YouTube?",
    "Saludos a todos los que están viendo",
    "Esa ruleta está arreglada jajaja",
  ];
  const CONTINUOUS_SIM_GIFTS = [
    { name: "Rose", coins: 1, counts: [1, 2, 3, 5, 10] },
    { name: "Finger Heart", coins: 5, counts: [1, 2, 5] },
    { name: "Perfume", coins: 20, counts: [1, 2, 3] },
    { name: "Doughnut", coins: 30, counts: [1, 2] },
    { name: "Lion", coins: 500, counts: [1, 2] },
    { name: "Galaxy", coins: 1000, counts: [1] },
  ];
  // A 16-step cycle keeps chats landing on all four platforms while gifts,
  // follows, shares, likes and subscriptions fill the gaps.
  const CONTINUOUS_SIM_CYCLE = [
    "chat",
    "gift",
    "follow",
    "share",
    "like",
    "chat",
    "gift",
    "subscribe",
    "chat",
    "like",
    "chat",
    "gift",
    "follow",
    "share",
    "subscribe",
    "chat",
  ];

  let continuousSimTimer = null;
  let continuousSimInFlight = false;
  let continuousSimCount = 0;
  let continuousSimStep = 0;
  let continuousSimLikeTotal = 0;
  let continuousSimLastError = "";
  let continuousSimGeneration = 0;

  function continuousPick(items) {
    return items[Math.floor(Math.random() * items.length)];
  }

  function continuousSimRate() {
    const select = $("obs-continuous-rate");
    const value = Number(select?.value);
    return value === 3000 || value === 700 ? value : 1500;
  }

  function continuousPollOptions() {
    const poll = pollLive;
    if (poll && poll.status === "open" && Array.isArray(poll.options) && poll.options.length > 0) {
      return poll.options;
    }
    return null;
  }

  function continuousSimPayload() {
    const platform = CONTINUOUS_SIM_PLATFORMS[continuousSimStep % CONTINUOUS_SIM_PLATFORMS.length];
    const type = CONTINUOUS_SIM_CYCLE[continuousSimStep % CONTINUOUS_SIM_CYCLE.length];
    const user = continuousPick(platform.users);
    const payload = {
      platform: platform.platform,
      type,
      username: user.username,
      displayName: user.displayName,
      live: true,
    };
    if (type === "chat") {
      // Half of the chats vote on the active poll (the server turns matching messages
      // into votes and broadcasts poll.update). Otherwise a normal Spanish comment.
      const options = continuousPollOptions();
      payload.message =
        options !== null && continuousSimStep % 2 === 0
          ? String(continuousPick(options).key)
          : continuousPick(CONTINUOUS_SIM_COMMENTS);
      if (continuousSimStep % 13 === 0) payload.isModerator = true;
    } else if (type === "gift") {
      const gift = continuousPick(CONTINUOUS_SIM_GIFTS);
      payload.giftName = gift.name;
      payload.giftCoins = gift.coins;
      payload.giftCount = continuousPick(gift.counts);
    } else if (type === "like") {
      const count = 5 + Math.floor(Math.random() * 21);
      continuousSimLikeTotal += count;
      payload.count = count;
      payload.total = continuousSimLikeTotal;
    } else if (type === "subscribe") {
      payload.months = 1 + Math.floor(Math.random() * 12);
    }
    continuousSimStep += 1;
    return payload;
  }

  async function postMultichatSimulation(payload) {
    const result = await api("/api/multichat/simulate", { method: "POST", body: payload });
    if (result?.event) addEvents([result.event]);
    recordRuleActions(result?.actions, true);
    return result;
  }

  function renderContinuousSimulation(running) {
    const toggle = $("obs-continuous-toggle");
    const indicator = $("obs-continuous-indicator");
    const count = $("obs-continuous-count");
    if (toggle) {
      toggle.textContent = running ? "Detener prueba continua" : "Iniciar prueba continua";
      toggle.setAttribute("aria-pressed", String(running));
      toggle.classList.toggle("is-active", running);
    }
    if (indicator) indicator.hidden = !running;
    if (count) count.textContent = String(continuousSimCount);
  }

  /**
   * Keeps the wheel busy during the continuous test: a real spin when the wheel has
   * segments (broadcasts `wheel.spin` to every overlay, OBS included), and a demo spin
   * over postMessage while the preview shows the sample wheel.
   */
  async function continuousSpinWheel() {
    try {
      if (wheelRows.length > 0) {
        await api("/api/wheel/spin", { method: "POST", body: {} });
      } else if (state.obsPreviewOverlay === "wheel") {
        requestWheelPreviewSpin();
      }
    } catch {
      /* la prueba continúa; los ticks de eventos reportan sus propios errores */
    }
  }

  async function runContinuousSimTick() {
    if (continuousSimInFlight) return;
    continuousSimInFlight = true;
    const generation = continuousSimGeneration;
    try {
      await postMultichatSimulation(continuousSimPayload());
      if (generation !== continuousSimGeneration) return;
      continuousSimCount += 1;
      continuousSimLastError = "";
      renderContinuousSimulation(true);
      if (continuousSimCount % 12 === 0) void continuousSpinWheel();
    } catch (error) {
      if (generation !== continuousSimGeneration) return;
      const message = `Prueba continua: ${error?.message || error}`;
      if (message !== continuousSimLastError) {
        continuousSimLastError = message;
        setOverlayTestStatus(message);
        toast(message, "error");
      }
    } finally {
      continuousSimInFlight = false;
    }
  }

  function startContinuousSimulation() {
    if (continuousSimTimer) return;
    continuousSimGeneration += 1;
    continuousSimCount = 0;
    continuousSimStep = 0;
    continuousSimLikeTotal = 0;
    continuousSimLastError = "";
    const rate = continuousSimRate();
    renderContinuousSimulation(true);
    setOverlayTestStatus(`Prueba continua activa: un evento cada ${(rate / 1000).toFixed(1)} s.`);
    toast(
      "Prueba continua iniciada: pipeline real (reglas, sonidos/TTS, puntos) hacia los 6 overlays.",
      "ok",
    );
    continuousSimTimer = setInterval(() => void runContinuousSimTick(), rate);
    void waitForOverlayPreviewReady().then(() => {
      if (!continuousSimTimer) return;
      // Give the visible tab an immediate event instead of waiting for a cycle tick that may
      // not match it (Chat only renders chats, Alerts only renders gifts/subs/etc.).
      schedulePreviewNudge(state.obsPreviewOverlay, $("obs-preview-frame")?.dataset.url || "");
      void runContinuousSimTick();
    });
  }

  function stopContinuousSimulation(silent) {
    if (continuousSimTimer) clearInterval(continuousSimTimer);
    continuousSimTimer = null;
    continuousSimGeneration += 1;
    continuousSimInFlight = false;
    renderContinuousSimulation(false);
    if (!silent) {
      setOverlayTestStatus("Prueba continua detenida.");
      toast("Prueba continua detenida.", "ok");
    }
  }

  function setContinuousSimulationRate() {
    if (!continuousSimTimer) return;
    clearInterval(continuousSimTimer);
    continuousSimTimer = setInterval(() => void runContinuousSimTick(), continuousSimRate());
    setOverlayTestStatus(
      `Prueba continua activa: un evento cada ${(continuousSimRate() / 1000).toFixed(1)} s.`,
    );
  }

  async function sendOverlayTestEvent(type) {
    const event = OBS_TEST_EVENTS[type];
    if (!event) return;
    setOverlayTestStatus(`Enviando prueba: ${event.label}…`);
    // Let the preview iframe finish loading and subscribe first, otherwise a reload started by
    // a tab switch can race the event and the canvas stays empty.
    const ready = await waitForOverlayPreviewReady();
    if (!ready) setOverlayTestStatus(`Enviando prueba: ${event.label} (la vista previa aún carga)…`);
    try {
      const result = await api("/api/multichat/simulate", {
        method: "POST",
        body: {
          platform: simTestPlatform(),
          username: OBS_TEST_USER.username,
          displayName: OBS_TEST_USER.displayName,
          live: true,
          ...event.body,
        },
      });
      if (result && result.event) addEvents([result.event]);
      recordRuleActions(result && result.actions, true);
      const matched = result && result.matched ? ` Reglas disparadas: ${result.matched}.` : "";
      setOverlayTestStatus(`Evento de prueba enviado: ${event.label}.${matched}`);
      toast(`${event.label} enviado al pipeline real.${matched}`, "ok");
    } catch (error) {
      const message = `No se pudo enviar la prueba: ${error}`;
      setOverlayTestStatus(message);
      toast(message, "error");
    }
  }

  // ---- Alert controls (saltar actual / vaciar cola) ----
  // The POST broadcasts "overlay.control" to every open alerts overlay (OBS browser
  // sources included). The direct postMessage also drives the local preview iframe
  // instantly, even if the server call is slow.
  async function sendAlertControl(action) {
    const frame = $("obs-preview-frame");
    if (state.obsPreviewOverlay === "alerts" && frame && frame.dataset.loaded && frame.contentWindow) {
      try {
        frame.contentWindow.postMessage(
          { source: "tiklive:overlay-control", overlay: "alerts", action },
          location.origin,
        );
      } catch {
        /* the server broadcast still reaches the preview */
      }
    }
    try {
      await api("/api/overlays/alerts/control", { method: "POST", body: { action } });
      setOverlayTestStatus(action === "skip" ? "Alerta actual saltada." : "Cola de alertas vaciada.");
    } catch (error) {
      const message = `No se pudo enviar el control de alertas: ${error}`;
      setOverlayTestStatus(message);
      toast(message, "error");
    }
  }

  function setAlertQueueCount(count) {
    state.alertQueue = count;
    document.querySelectorAll("[data-alert-queue]").forEach((badge) => {
      badge.textContent = String(count);
      badge.hidden = count <= 0;
    });
  }

  // Queue indicator reported by the embedded alerts overlay.
  window.addEventListener("message", (event) => {
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (data && data.source === "tiklive:alerts" && data.overlay === "alerts") {
      setAlertQueueCount(Number(data.queueLength) || 0);
    }
  });

  // Delegated click handler: works for every "Saltar alerta" / "Saltar todas" button,
  // in the Alertas view and in the OBS Studio preview card alike.
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-alert-control]");
    if (!button) return;
    const action = button.dataset.alertControl;
    if (action === "skip" || action === "clear") void sendAlertControl(action);
  });

  // ---- Audio y TTS: cola en vivo, ajustes y soundboard ----
  const TTS_PLATFORMS = [
    ["tiktok", "TikTok"],
    ["twitch", "Twitch"],
    ["kick", "Kick"],
    ["youtube", "YouTube"],
  ];

  function renderTtsPanel(status) {
    const badge = $("tts-pending");
    if (!badge) return;
    const tts = status && status.tts ? status.tts : null;
    const pending = tts && Number.isFinite(tts.pendingCount) ? tts.pendingCount : 0;
    badge.textContent = String(pending);
    badge.hidden = pending <= 0;
    badge.title = `${pending} mensaje(s) en cola`;
    const speaking = $("tts-speaking");
    if (speaking) {
      speaking.textContent = !tts
        ? ""
        : tts.muted
          ? "Lectura en pausa."
          : tts.speakingText
            ? `Sonando: «${tts.speakingText}»`
            : pending > 0
              ? "Cola lista."
              : "Sin mensajes ahora.";
    }
    const mute = $("tts-mute");
    if (mute) {
      const muted = tts ? tts.muted === true : false;
      mute.textContent = muted ? "Reanudar" : "Silenciar";
      mute.dataset.ttsControl = muted ? "unmute" : "mute";
    }
  }

  async function sendTtsControl(action) {
    try {
      const data = await api("/api/tts/control", { method: "POST", body: { action } });
      if (data && data.state) {
        state.status = { ...state.status, tts: data.state };
        renderTtsPanel(state.status);
      }
    } catch (error) {
      toast(`No se pudo controlar la cola TTS: ${error.message}`, "error");
    }
  }

  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-tts-control]");
    if (!button) return;
    const action = button.dataset.ttsControl;
    if (action === "skip" || action === "clear" || action === "mute" || action === "unmute") {
      void sendTtsControl(action);
    }
  });

  function fillTtsSettings() {
    const alertLanguage = $("tts-alert-language");
    if (alertLanguage) alertLanguage.value = state.settings?.alertLanguage === "en" ? "en" : "es-MX";
    const onlySpanish = $("tts-only-spanish");
    if (onlySpanish) onlySpanish.checked = state.settings?.ttsOnlySpanish !== false;
    const tts = state.settings && state.settings.tts ? state.settings.tts : null;
    if (!tts) return;
    const enabled = $("tts-enabled");
    if (enabled) enabled.checked = tts.enabled !== false;
    const maxChars = $("tts-max-chars");
    if (maxChars) maxChars.value = String(tts.policy?.maxChars ?? 180);
    const dedupe = $("tts-dedupe");
    if (dedupe) dedupe.value = String(tts.policy?.dedupeWindowSec ?? 10);
    const rateUser = $("tts-rate-user");
    if (rateUser) rateUser.value = tts.policy?.ratePerUserSec ? String(tts.policy.ratePerUserSec) : "";
    const grid = $("tts-profiles");
    if (!grid) return;
    grid.replaceChildren(
      ...TTS_PLATFORMS.map(([platform, label]) => {
        const profile = (tts.profiles || {})[platform] || {};
        const row = el("div", "tts-profile-row");
        row.dataset.ttsProfile = platform;
        const name = el("span", "tts-profile-name", label);
        const reserved = platform === "kick" || platform === "youtube";
        if (reserved) {
          name.title = "Se aplica cuando el conector de esa plataforma esté activo";
          row.classList.add("is-reserved");
        }
        const voice = el("input", "tts-profile-voice");
        voice.placeholder = "voz (piper:… o nombre)";
        voice.value = profile.voice || "";
        const rate = el("input", "tts-profile-rate");
        rate.type = "number";
        rate.min = "0.5";
        rate.max = "2";
        rate.step = "0.1";
        rate.placeholder = "vel.";
        if (profile.rate !== undefined) rate.value = String(profile.rate);
        const volume = el("input", "tts-profile-volume");
        volume.type = "number";
        volume.min = "0";
        volume.max = "1";
        volume.step = "0.05";
        volume.placeholder = "vol.";
        if (profile.volume !== undefined) volume.value = String(profile.volume);
        row.append(name, voice, rate, volume);
        return row;
      }),
    );
  }

  function collectTtsSettings() {
    const intField = (node, fallback, min, max) => {
      const raw = node && node.value.trim() !== "" ? Number(node.value) : fallback;
      if (!Number.isFinite(raw)) return fallback;
      return Math.min(max, Math.max(min, Math.round(raw)));
    };
    const profiles = {};
    document.querySelectorAll("#tts-profiles [data-tts-profile]").forEach((row) => {
      const voice = row.querySelector(".tts-profile-voice").value.trim();
      const rateRaw = row.querySelector(".tts-profile-rate").value.trim();
      const volumeRaw = row.querySelector(".tts-profile-volume").value.trim();
      const profile = {};
      if (voice) profile.voice = voice;
      if (rateRaw !== "" && Number.isFinite(Number(rateRaw)))
        profile.rate = Math.min(2, Math.max(0.5, Number(rateRaw)));
      if (volumeRaw !== "" && Number.isFinite(Number(volumeRaw)))
        profile.volume = Math.min(1, Math.max(0, Number(volumeRaw)));
      if (Object.keys(profile).length > 0) profiles[row.dataset.ttsProfile] = profile;
    });
    const policy = {
      maxChars: intField($("tts-max-chars"), 180, 20, 600),
      dedupeWindowSec: intField($("tts-dedupe"), 10, 0, 3600),
    };
    const rateUser = intField($("tts-rate-user"), 0, 0, 3600);
    if (rateUser > 0) policy.ratePerUserSec = rateUser;
    return { enabled: $("tts-enabled")?.checked !== false, policy, profiles };
  }

  function collectAlertSettings() {
    return {
      alertLanguage: $("tts-alert-language")?.value === "en" ? "en" : "es-MX",
      ttsOnlySpanish: $("tts-only-spanish")?.checked !== false,
    };
  }

  function wireTtsForm() {
    const form = $("tts-settings-form");
    if (!form) return;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const statusNode = $("tts-settings-status");
      if (statusNode) statusNode.textContent = "Guardando…";
      try {
        await api("/api/multichat/settings/tts", { method: "PUT", body: collectTtsSettings() });
        state.settings = await api("/api/multichat/settings/alerts", {
          method: "PUT",
          body: collectAlertSettings(),
        });
        if (statusNode) statusNode.textContent = "Ajustes guardados.";
        toast("Ajustes de voz y cola TTS guardados.", "ok");
      } catch (error) {
        if (statusNode) statusNode.textContent = "Error al guardar.";
        toast(`Ajustes TTS: ${error.message}`, "error");
      }
    });
  }

  async function loadSoundboardMedia() {
    const select = $("pad-media");
    if (!select) return;
    try {
      const data = await api("/api/media");
      const audio = (Array.isArray(data?.media) ? data.media : []).filter((item) => item.kind === "audio");
      select.replaceChildren(
        new Option("— Desde la biblioteca —", ""),
        ...audio.map((item) => new Option(item.name, item.id)),
      );
    } catch {
      select.replaceChildren(new Option("Biblioteca no disponible", ""));
    }
  }

  async function loadSoundboard() {
    try {
      const data = await api("/api/soundboard");
      soundboardPads = Array.isArray(data?.pads) ? data.pads : [];
    } catch {
      soundboardPads = [];
    }
    renderSoundboard();
  }

  function renderSoundboard() {
    const grid = $("soundboard-grid");
    if (!grid) return;
    if (soundboardPads.length === 0) {
      grid.replaceChildren(el("p", "empty", "Sin pads todavía. Crea uno para disparar tus efectos."));
      return;
    }
    grid.replaceChildren(
      ...soundboardPads.map((pad) => {
        const tile = el("div", "soundboard-tile");
        tile.style.setProperty(
          "--pad-color",
          /^#[0-9a-fA-F]{6}$/.test(pad.color || "") ? pad.color : "#7c5cff",
        );
        const play = el("button", "pad-play");
        play.type = "button";
        play.dataset.padPlay = pad.id;
        play.title = `Reproducir «${pad.label}»`;
        play.append(
          el("span", "pad-label", pad.label),
          el("span", "pad-meta", `${pad.volume}%${pad.shortcut ? ` · ${pad.shortcut}` : ""}`),
        );
        const controls = el("div", "pad-controls");
        const edit = el("button", "pad-edit", "✎");
        edit.type = "button";
        edit.dataset.padEdit = pad.id;
        edit.title = "Editar pad";
        const remove = el("button", "pad-remove", "✕");
        remove.type = "button";
        remove.dataset.padRemove = pad.id;
        remove.title = "Eliminar pad";
        controls.append(edit, remove);
        tile.append(play, controls);
        return tile;
      }),
    );
  }

  function flashPad(id) {
    const tile = document.querySelector(`[data-pad-play="${CSS.escape(id)}"]`);
    if (!tile) return;
    tile.classList.remove("is-playing");
    void tile.offsetWidth;
    tile.classList.add("is-playing");
    setTimeout(() => tile.classList.remove("is-playing"), 1200);
  }

  async function playPad(id) {
    try {
      await api(`/api/soundboard/${encodeURIComponent(id)}/play`, { method: "POST" });
    } catch (error) {
      toast(`No se pudo reproducir el pad: ${error.message}`, "error");
    }
  }

  let soundboardPads = [];
  let padEditingId = null;
  let padShortcutValue = "";

  function setPadShortcut(value) {
    padShortcutValue = value || "";
    const box = $("pad-shortcut");
    if (box) box.textContent = padShortcutValue || "Sin asignar";
  }

  function openPadForm(pad) {
    padEditingId = pad ? pad.id : null;
    const form = $("soundboard-form");
    if (!form) return;
    form.hidden = false;
    $("pad-label").value = pad ? pad.label : "";
    $("pad-category").value = pad?.category || "";
    $("pad-color").value = /^#[0-9a-fA-F]{6}$/.test(pad?.color || "") ? pad.color : "#7c5cff";
    $("pad-url").value = pad?.url || "";
    const volume = pad ? pad.volume : 80;
    $("pad-volume").value = String(volume);
    $("pad-volume-value").textContent = String(volume);
    setPadShortcut(pad?.shortcut || "");
    void loadSoundboardMedia().then(() => {
      const select = $("pad-media");
      if (select) select.value = pad?.mediaId || "";
    });
    $("pad-label").focus();
  }

  function closePadForm() {
    padEditingId = null;
    setPadShortcut("");
    const form = $("soundboard-form");
    if (form) form.hidden = true;
  }

  // F1-F12 limpios, o Ctrl/Alt/Shift (+otro modificador) con una tecla alfanumérica.
  function comboFromKey(event) {
    const isFunction = /^F(?:[1-9]|1[0-2])$/.test(event.key);
    if (event.metaKey) return null;
    const modifiers = [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift"].filter(
      Boolean,
    );
    if (modifiers.length > 2) return null;
    if (isFunction && modifiers.length === 0) return event.key;
    if (modifiers.length === 0) return null;
    if (isFunction) return `${modifiers.join("+")}+${event.key}`;
    if (/^[a-zA-Z0-9]$/.test(event.key)) return `${modifiers.join("+")}+${event.key.toUpperCase()}`;
    return null;
  }

  function wireSoundboard() {
    const newButton = $("soundboard-new");
    if (newButton) newButton.addEventListener("click", () => openPadForm(null));
    const cancel = $("pad-cancel");
    if (cancel) cancel.addEventListener("click", closePadForm);
    const volume = $("pad-volume");
    if (volume)
      volume.addEventListener("input", () => {
        $("pad-volume-value").textContent = volume.value;
      });
    const shortcutBox = $("pad-shortcut");
    if (shortcutBox) {
      shortcutBox.addEventListener("keydown", (event) => {
        event.preventDefault();
        if (event.key === "Backspace" || event.key === "Delete" || event.key === "Escape") {
          setPadShortcut("");
          return;
        }
        const combo = comboFromKey(event);
        if (combo) setPadShortcut(combo);
      });
    }
    const form = $("soundboard-form");
    if (form) {
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const statusNode = $("pad-status");
        const label = $("pad-label").value.trim();
        const mediaId = $("pad-media").value;
        const url = $("pad-url").value.trim();
        if (!label) {
          if (statusNode) statusNode.textContent = "Falta el nombre.";
          return;
        }
        if (!mediaId && !url) {
          if (statusNode) statusNode.textContent = "Elige un audio o escribe una URL.";
          return;
        }
        const body = {
          label,
          volume: Math.min(100, Math.max(0, Math.round(Number($("pad-volume").value) || 0))),
          color: $("pad-color").value,
        };
        if (mediaId) body.mediaId = mediaId;
        if (url) body.url = url;
        const category = $("pad-category").value.trim();
        if (category) body.category = category;
        if (padShortcutValue) body.shortcut = padShortcutValue;
        if (padEditingId) body.id = padEditingId;
        try {
          await api("/api/soundboard", { method: "POST", body });
          closePadForm();
          await loadSoundboard();
          toast("Pad guardado.", "ok");
        } catch (error) {
          if (statusNode) statusNode.textContent = "No se pudo guardar.";
          toast(`Soundboard: ${error.message}`, "error");
        }
      });
    }
    document.addEventListener("click", (event) => {
      const play = event.target.closest("[data-pad-play]");
      if (play) {
        void playPad(play.dataset.padPlay);
        return;
      }
      const edit = event.target.closest("[data-pad-edit]");
      if (edit) {
        const pad = soundboardPads.find((item) => item.id === edit.dataset.padEdit);
        if (pad) openPadForm(pad);
        return;
      }
      const remove = event.target.closest("[data-pad-remove]");
      if (remove) {
        const id = remove.dataset.padRemove;
        void (async () => {
          try {
            await api(`/api/soundboard/${encodeURIComponent(id)}`, { method: "DELETE" });
            await loadSoundboard();
          } catch (error) {
            toast(`No se pudo eliminar el pad: ${error.message}`, "error");
          }
        })();
      }
    });
    // El dashboard enfocado también dispara los atajos asignados.
    document.addEventListener("keydown", (event) => {
      const combo = comboFromKey(event);
      if (!combo) return;
      const pad = soundboardPads.find((item) => item.shortcut === combo);
      if (!pad) return;
      event.preventDefault();
      void playPad(pad.id);
    });
  }

  (function wireOverlayPanel() {
    const frame = $("obs-preview-frame");
    if (frame) {
      frame.addEventListener("load", () => {
        frame.dataset.loaded = "1";
        frame.dataset.readyUrl = frame.dataset.url || "";
        resolvePreviewReady();
      });
    }
    const tabs = $("obs-preview-tabs");
    if (tabs) {
      tabs.addEventListener("click", (event) => {
        const button = event.target.closest("[data-overlay]");
        if (button) setOverlayPreview(button.dataset.overlay);
      });
    }
    const continuousToggle = $("obs-continuous-toggle");
    if (continuousToggle) {
      continuousToggle.addEventListener("click", () => {
        if (continuousSimTimer) stopContinuousSimulation(false);
        else startContinuousSimulation();
      });
    }
    const continuousRate = $("obs-continuous-rate");
    if (continuousRate) continuousRate.addEventListener("change", setContinuousSimulationRate);
    const demoSpin = $("obs-preview-demo-spin");
    if (demoSpin) demoSpin.addEventListener("click", requestWheelPreviewSpin);
    window.addEventListener("pagehide", () => stopContinuousSimulation(true));
    const toggle = $("obs-test-toggle");
    const menu = $("obs-test-menu");
    if (!toggle || !menu) return;
    const setMenuOpen = (open) => {
      menu.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      if (open) {
        const first = menu.querySelector(".menu-item");
        if (first) first.focus();
      }
    };
    toggle.addEventListener("click", () => setMenuOpen(menu.hidden));
    menu.addEventListener("click", (event) => {
      const item = event.target.closest("[data-test-event]");
      if (!item) return;
      setMenuOpen(false);
      void sendOverlayTestEvent(item.dataset.testEvent);
    });
    menu.addEventListener("keydown", (event) => {
      const items = [...menu.querySelectorAll(".menu-item")];
      const index = items.indexOf(document.activeElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[(index + 1) % items.length]?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[(index - 1 + items.length) % items.length]?.focus();
      } else if (event.key === "Escape") {
        setMenuOpen(false);
        toggle.focus();
      }
    });
    document.addEventListener("pointerdown", (event) => {
      if (menu.hidden) return;
      if (!event.target.closest(".menu-wrap")) setMenuOpen(false);
    });
    document.addEventListener("focusout", () => {
      if (menu.hidden) return;
      requestAnimationFrame(() => {
        if (!menu.contains(document.activeElement) && document.activeElement !== toggle) setMenuOpen(false);
      });
    });
  })();

  function renderOverlayLinks() {
    renderOverlayUrls();
    refreshOverlayPreview();
    const audio = $("audio-links");
    if (audio) {
      audio.replaceChildren();
      for (const [label, url] of [
        ["Reproductor de acciones", `${location.origin}/overlays/actions.html?app=1&visuals=0&obs=0`],
        ["Alertas visuales", overlayUrl("alerts")],
      ]) {
        const row = el("div", "url-row");
        row.appendChild(el("span", "label", label));
        const code = el("code", "", url);
        code.title = url;
        const copy = el("button", "btn btn-small", "Copiar");
        copy.type = "button";
        copy.addEventListener("click", () => {
          navigator.clipboard
            .writeText(url)
            .then(() => toast("URL copiada.", "ok"))
            .catch(() => toast("No se pudo copiar.", "error"));
        });
        row.append(code, copy);
        audio.appendChild(row);
      }
    }
  }

  $("download-settings").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state.settings || {}, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "tiklive-multichat-settings.json";
    anchor.click();
    URL.revokeObjectURL(url);
  });

  // ---------- Backup (.zip) ----------
  function setBackupNote(status, text) {
    const node = $("backup-note");
    if (!node) return;
    node.hidden = !text;
    node.dataset.state = status || "";
    node.textContent = text || "";
  }

  $("backup-export").addEventListener("click", async () => {
    const button = $("backup-export");
    button.disabled = true;
    setBackupNote("saving", "Empaquetando configuración, audios y datos…");
    try {
      const response = await fetch(withToken("/api/backup/export"), { cache: "no-store" });
      if (!response.ok) {
        let message = `Error ${response.status}`;
        try {
          message = (await response.json()).error || message;
        } catch {
          /* respuesta no JSON */
        }
        throw new Error(message);
      }
      const disposition = response.headers.get("content-disposition") || "";
      const match = disposition.match(/filename="?([^";]+)"?/);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = match ? match[1] : "tiklive-backup.zip";
      anchor.click();
      URL.revokeObjectURL(url);
      setBackupNote("saved", `Respaldo descargado como ${anchor.download}.`);
      toast("Respaldo exportado.", "ok");
    } catch (error) {
      setBackupNote("error", errorMessage(error));
      toast(`No se pudo exportar el respaldo: ${errorMessage(error)}`, "error");
    } finally {
      button.disabled = false;
    }
  });

  $("backup-import").addEventListener("click", () => $("backup-file").click());

  $("backup-file").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    const ok = window.confirm(
      `Vas a restaurar el respaldo "${file.name}".\n\n` +
        "Se reemplazarán ajustes, reglas, contadores, soundboard, ruleta, recompensas, puntos, audios y overlays personalizados. " +
        "El estado actual queda guardado primero en una copia de seguridad en el servidor.\n\n¿Continuar?",
    );
    if (!ok) return;
    const button = $("backup-import");
    button.disabled = true;
    setBackupNote("saving", "Validando y restaurando el respaldo…");
    try {
      const bytes = await file.arrayBuffer();
      const response = await fetch(withToken("/api/backup/import"), {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: bytes,
        cache: "no-store",
      });
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok) {
        throw new Error((data && data.error) || `Error ${response.status}`);
      }
      const restored = Array.isArray(data.files) ? data.files.length : (data.restored ?? 0);
      await Promise.all([loadSettings(), loadStatus(), loadHistory()]);
      setBackupNote(
        "saved",
        data.reloadError
          ? `${restored} archivos restaurados. ${data.reloadError}`
          : `${restored} archivos restaurados y recargados en caliente.`,
      );
      toast(`Respaldo restaurado (${restored} archivos).`, "ok");
    } catch (error) {
      setBackupNote("error", errorMessage(error));
      toast(`No se pudo importar el respaldo: ${errorMessage(error)}`, "error");
    } finally {
      button.disabled = false;
    }
  });

  const updateMb = (bytes) => `${(Math.max(0, Number(bytes) || 0) / 1048576).toFixed(1)} MB`;
  const updateDate = (iso) => {
    if (!iso) return "";
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? ""
      : date.toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric" });
  };

  function stopUpdatesPoll() {
    if (state.updatesPollTimer) {
      clearInterval(state.updatesPollTimer);
      state.updatesPollTimer = null;
    }
  }

  async function renderUpdates() {
    const panel = $("updates-panel");
    stopUpdatesPoll();
    panel.replaceChildren();

    // ---- fila de control: canal + buscar ----
    let lastDownload = null;
    const controls = el("div", "update-controls");
    const channelLabel = el("label", "field-label", "Canal de actualizaciones");
    const channel = document.createElement("select");
    channel.className = "input update-channel";
    for (const [value, label] of [
      ["stable", "Estable"],
      ["canary", "Canary (pre-releases)"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      channel.appendChild(option);
    }
    channel.value = state.settings && state.settings.updateChannel === "canary" ? "canary" : "stable";
    const checkButton = el("button", "btn btn-small", "Buscar actualizaciones");
    checkButton.type = "button";
    controls.append(channelLabel, channel, checkButton);

    // ---- zona de progreso + resultado ----
    const progress = el("div", "update-progress");
    progress.hidden = true;
    const progressFill = el("span", "update-progress-fill");
    const progressText = el("span", "update-progress-text", "");
    progress.append(progressFill, progressText);
    const result = el("div", "update-result");
    panel.append(controls, progress, result);

    channel.addEventListener("change", async () => {
      try {
        const data = await api("/api/updates/channel", { method: "PUT", body: { channel: channel.value } });
        if (state.settings) state.settings.updateChannel = data.updateChannel ?? channel.value;
        result.replaceChildren(
          el(
            "p",
            "card-note",
            `Canal "${data.updateChannel ?? channel.value}" guardado. Pulsa Buscar actualizaciones.`,
          ),
        );
        toast(`Canal de actualizaciones: ${data.updateChannel ?? channel.value}.`, "ok");
      } catch (error) {
        toast(`No se pudo guardar el canal: ${errorMessage(error)}`, "error");
      }
    });

    function showCard(node) {
      result.replaceChildren(node);
    }

    /**
     * The first click can fail because the network hiccups, GitHub rate-limits the
     * request or the sidecar is still warming up. Every action retries a couple of times
     * before it gives up, so the panel works on the first try.
     */
    async function withRetry(action, attempts = 2, delayMs = 600) {
      let lastError;
      for (let attempt = 0; attempt <= attempts; attempt++) {
        try {
          return await action();
        } catch (error) {
          lastError = error;
          if (attempt < attempts) {
            await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
          }
        }
      }
      throw lastError;
    }

    function setProgress(active, percent = 0, text = "") {
      progress.hidden = !active;
      progressFill.style.width = `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
      progressText.textContent = text;
    }

    /** Abre la carpeta temporal con el instalador ya descargado, resaltando el archivo. */
    async function openInstallerFolder(button, filePath) {
      const bridge = window.tikliveDesktop;
      const original = button.textContent;
      button.disabled = true;
      button.textContent = "Abriendo…";
      try {
        if (bridge && typeof bridge.openInstallerFolder === "function") {
          await bridge.openInstallerFolder(filePath);
          toast("Carpeta del instalador abierta en el explorador.", "ok");
        } else if (bridge && typeof bridge.openExternal === "function") {
          bridge.openExternal(`file:///${String(filePath).replace(/\\/g, "/")}`);
        } else {
          throw new Error("esta vista no tiene acceso al sistema de archivos");
        }
      } catch (error) {
        toast(`No se pudo abrir la carpeta: ${errorMessage(error)}`, "error");
      } finally {
        button.disabled = false;
        button.textContent = original;
      }
    }

    function offerInstall(buttonHost) {
      const bridge = window.tikliveDesktop;
      if (bridge && typeof bridge.installUpdatePackage === "function" && lastDownload) {
        const wrapper = el("div", "update-install-actions");
        const install = el("button", "btn btn-primary", "Instalar ahora");
        install.type = "button";
        install.addEventListener("click", async () => {
          install.disabled = true;
          openFolderBtn.disabled = true;
          install.textContent = "Iniciando instalador…";
          try {
            await withRetry(() => bridge.installUpdatePackage(lastDownload.filePath), 1, 800);
            toast("Instalador iniciado. La aplicación se cerrará en unos segundos.", "ok");
          } catch (error) {
            install.disabled = false;
            openFolderBtn.disabled = false;
            install.textContent = "Instalar ahora";
            toast(`No se pudo iniciar el instalador: ${errorMessage(error)}`, "error");
          }
        });
        const openFolderBtn = el("button", "btn btn-small", "Abrir carpeta");
        openFolderBtn.type = "button";
        openFolderBtn.addEventListener("click", () => void openInstallerFolder(openFolderBtn, lastDownload.filePath));
        wrapper.append(install, openFolderBtn);
        wrapper.append(el("span", "card-note", "Se cerrará la aplicación al instalar."));
        buttonHost.append(wrapper);
      } else if (lastDownload) {
        const wrapper = el("div", "update-install-actions");
        const openFolderBtn = el("button", "btn btn-small btn-primary", "Abrir carpeta del instalador");
        openFolderBtn.type = "button";
        openFolderBtn.addEventListener("click", () => void openInstallerFolder(openFolderBtn, lastDownload.filePath));
        wrapper.append(openFolderBtn);
        wrapper.append(
          el(
            "span",
            "card-note",
            `Instalador descargado: ${lastDownload.filePath}. Ejecútalo manualmente para actualizar.`,
          ),
        );
        buttonHost.append(wrapper);
      }
    }

    function pollInstallStatus(startButton) {
      setProgress(true, 0, "Preparando descarga…");
      startButton.disabled = true;
      stopUpdatesPoll();
      // El servidor pasa por "checking"/"idle" mientras valida la versión antes de
      // descargar: son estados pendientes, no errores. Solo se rinde tras el plazo.
      const deadline = Date.now() + 120_000;
      let failures = 0;
      let lastStatus = "";
      const finishError = (text) => {
        stopUpdatesPoll();
        setProgress(false);
        showCard(el("div", "update-card update-error", text));
        startButton.disabled = false;
      };
      const tick = async () => {
        let s;
        try {
          s = await api("/api/updates/status");
          failures = 0;
        } catch {
          failures += 1;
          if (failures >= 3) finishError("Sin respuesta del servidor local al consultar la descarga.");
          return;
        }
        if (s.status === "downloading") {
          lastStatus = "downloading";
          setProgress(
            true,
            s.percent ?? 0,
            `Descargando ${s.assetName}… ${Math.round(s.percent ?? 0)}% · ${updateMb(s.receivedBytes)} de ${updateMb(s.totalBytes)}`,
          );
          return;
        }
        if (s.status === "downloaded") {
          lastDownload = s;
          stopUpdatesPoll();
          setProgress(true, 100, `Instalador listo: ${s.assetName} (${updateMb(s.size)})`);
          const card = el("div", "update-card update-available");
          const host = el("div", "card-actions wrap");
          card.append(el("strong", "", `Descarga completa (${s.tag})`), host);
          showCard(card);
          offerInstall(host);
          return;
        }
        if (s.status === "error") {
          finishError(`Error al ${s.phase === "download" ? "descargar" : "comprobar"}: ${s.message ?? "desconocido"}`);
          return;
        }
        if (s.status === "checking" || s.status === "idle" || lastStatus === "downloading") {
          if (Date.now() > deadline) {
            finishError("La descarga no arrancó a tiempo. Vuelve a buscar actualizaciones e inténtalo otra vez.");
            return;
          }
          setProgress(true, 0, s.status === "checking" ? "Comprobando la última versión en GitHub…" : "Preparando descarga…");
          return;
        }
        finishError(`Estado de descarga desconocido: ${s.status ?? "desconocido"}`);
      };
      state.updatesPollTimer = setInterval(tick, 1000);
      tick();
    }

    function renderCheck(r) {
      lastDownload = null;
      setProgress(false);
      if (r.error && !r.latestTag) {
        const card = el("div", "update-card update-error");
        card.append(el("strong", "", "No se pudo comprobar el canal"), el("p", "", r.error));
        showCard(card);
        return;
      }
      if (!r.available) {
        const card = el("div", "update-card update-latest");
        card.append(
          el("strong", "", `Ya estás al día (v${r.currentVersion})`),
          el(
            "p",
            "card-note",
            r.latestTag
              ? `La última versión del canal ${r.channel} es ${r.latestTag}.`
              : `El canal ${r.channel} aún no tiene versiones publicadas.`,
          ),
        );
        showCard(card);
        return;
      }
      const card = el("div", "update-card update-available");
      const title = el("div", "update-card-title");
      title.append(el("strong", "", `Nueva versión: ${r.latestTag}`));
      const published = updateDate(r.publishedAt);
      title.append(
        el(
          "span",
          "card-note",
          [
            r.latestTitle && r.latestTitle !== r.latestTag ? r.latestTitle : "",
            published ? `publicada el ${published}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      card.append(title);
      if (r.notes) {
        const notes = el("div", "update-notes");
        for (const line of String(r.notes).split(/\r?\n/).slice(0, 120)) notes.append(el("p", "", line));
        card.append(notes);
      }
      if (r.assetName) {
        card.append(
          el(
            "p",
            "card-note",
            `Instalador: ${r.assetName}${r.assetSize ? ` (${updateMb(r.assetSize)})` : ""} · desde tu versión ${r.currentVersion}`,
          ),
        );
      }
      const actions = el("div", "card-actions wrap");
      const start = el("button", "btn btn-small btn-primary", "Descargar e instalar actualización");
      start.type = "button";
      start.addEventListener("click", async () => {
        start.disabled = true;
        try {
          await withRetry(() => api("/api/updates/install", { method: "POST" }), 1, 800);
          pollInstallStatus(start);
        } catch (error) {
          if (error.status === 409) {
            pollInstallStatus(start);
            return;
          }
          start.disabled = false;
          toast(`No se pudo iniciar la descarga: ${errorMessage(error)}`, "error");
        }
      });
      actions.append(start);
      card.append(actions);
      showCard(card);
    }

    checkButton.addEventListener("click", async () => {
      checkButton.disabled = true;
      showCard(el("p", "card-note", "Consultando GitHub…"));
      try {
        renderCheck(
          await withRetry(() =>
            api(`/api/updates/check?channel=${encodeURIComponent(channel.value)}`),
          ),
        );
      } catch (error) {
        showCard(
          el("div", "update-card update-error", `No se pudo contactar el servidor: ${errorMessage(error)}`),
        );
      } finally {
        checkButton.disabled = false;
      }
    });

    // Al abrir el panel se retoma una descarga en curso: el servidor conserva el estado,
    // así que no hay que obligar al usuario a volver a pulsar nada.
    const idleHint = el(
      "p",
      "card-note",
      "Elige el canal y pulsa «Buscar actualizaciones» para comparar con GitHub.",
    );
    try {
      const current = await api("/api/updates/status");
      if (current.status === "downloaded") {
        lastDownload = current;
        setProgress(true, 100, `Instalador listo: ${current.assetName} (${updateMb(current.size)})`);
        const card = el("div", "update-card update-available");
        const host = el("div", "card-actions wrap");
        card.append(el("strong", "", `Descarga completa (${current.tag})`), host);
        showCard(card);
        offerInstall(host);
        return;
      }
      if (current.status === "downloading" || current.status === "checking") {
        pollInstallStatus(checkButton);
        return;
      }
      if (current.status === "error") {
        showCard(
          el(
            "div",
            "update-card update-error",
            `Descarga anterior fallida: ${current.message ?? "error desconocido"}. Vuelve a buscar actualizaciones.`,
          ),
        );
        return;
      }
    } catch {
      // Sin respuesta del estado: se muestra la pista normal; Buscar dará el error real.
    }
    showCard(idleHint);
  }

  // ---------- Panel Interactividad: encuestas, ruleta y tienda de canjes ----------
  let pollLive = null;
  let wheelRows = [];
  let shopRewards = [];
  let shopHistory = [];
  const WHEEL_PALETTE = ["#e5484d", "#3e63dd", "#30a46c", "#f5ae99", "#8e4ec6", "#0091ff"];

  function renderPollPanel() {
    const badge = $("poll-state-badge");
    const status = $("poll-status");
    if (!badge || !status) return;
    const has = pollLive !== null;
    badge.textContent = has
      ? pollLive.status === "open"
        ? "Encuesta activa"
        : "Encuesta cerrada"
      : "Sin encuesta";
    if (!has) {
      status.textContent =
        "Crea una encuesta y el chat vota respondiendo con el número o la palabra clave. El overlay se actualiza solo.";
    } else {
      const total = pollLive.totalVotes;
      const lines = pollLive.options
        .map(
          (option) =>
            `«${option.label}» ${option.votes} (${total ? Math.round((option.votes / total) * 100) : 0}%)`,
        )
        .join(" · ");
      const winnerOption = pollLive.winnerKey
        ? pollLive.options.find((option) => option.key === pollLive.winnerKey)
        : undefined;
      const timer =
        pollLive.status === "open" && pollLive.endsAt
          ? ` Cierra en ${Math.max(0, Math.round((pollLive.endsAt - Date.now()) / 1000))} s.`
          : pollLive.status === "open"
            ? " Sin límite de tiempo."
            : "";
      status.textContent =
        `${pollLive.question} — ${total} voto${total === 1 ? "" : "s"}. ${lines}.` +
        (winnerOption ? ` Ganó «${winnerOption.label}».` : "") +
        timer;
    }
    $("poll-close").disabled = !has || pollLive.status !== "open";
    $("poll-clear").disabled = !has;
  }

  async function loadInteractivity() {
    try {
      const [poll, wheel, shop] = await Promise.all([
        api("/api/poll"),
        api("/api/wheel"),
        api("/api/rewards"),
      ]);
      pollLive = poll.poll ?? null;
      wheelRows = Array.isArray(wheel.segments) ? wheel.segments.map((segment) => ({ ...segment })) : [];
      shopRewards = Array.isArray(shop.rewards) ? shop.rewards : [];
      shopHistory = Array.isArray(shop.history) ? shop.history : [];
    } catch (error) {
      toast(String(error), "error");
    }
    renderPollPanel();
    renderWheelRows();
    renderShop();
    refreshOverlayPreview();
  }

  function addWheelRow() {
    if (wheelRows.length >= 24) {
      toast("La ruleta admite hasta 24 segmentos.", "error");
      return;
    }
    wheelRows.push({ label: "", weight: 10, color: WHEEL_PALETTE[wheelRows.length % WHEEL_PALETTE.length] });
    renderWheelRows();
  }

  function renderWheelRows() {
    const host = $("wheel-segments");
    if (!host) return;
    $("wheel-count-badge").textContent = `${wheelRows.length} segmento${wheelRows.length === 1 ? "" : "s"}`;
    host.textContent = "";
    if (wheelRows.length === 0) {
      host.appendChild(el("p", "empty", "Sin segmentos. Añade premios y castigos antes de girar."));
      return;
    }
    wheelRows.forEach((segment, index) => {
      const row = el("div", "wheel-row");
      const label = el("input");
      label.type = "text";
      label.maxLength = 40;
      label.value = segment.label;
      label.placeholder = "Premio o castigo";
      label.autocomplete = "off";
      label.addEventListener("input", () => {
        segment.label = label.value;
      });
      const weight = el("input");
      weight.type = "number";
      weight.min = "1";
      weight.max = "1000";
      weight.value = String(segment.weight);
      weight.title = "Peso (probabilidad relativa)";
      weight.addEventListener("input", () => {
        segment.weight = Math.max(1, Math.min(1000, Number(weight.value) || 1));
      });
      const color = el("input");
      color.type = "color";
      color.value = /^#[0-9a-fA-F]{6}$/.test(segment.color || "")
        ? segment.color
        : WHEEL_PALETTE[index % WHEEL_PALETTE.length];
      color.addEventListener("input", () => {
        segment.color = color.value;
      });
      const remove = el("button", "btn btn-small", "Quitar");
      remove.type = "button";
      remove.addEventListener("click", () => {
        wheelRows.splice(index, 1);
        renderWheelRows();
      });
      row.append(label, weight, color, remove);
      host.appendChild(row);
    });
  }

  async function saveWheel(silent) {
    const segments = wheelRows
      .filter((segment) => String(segment.label).trim().length > 0)
      .map((segment) => ({
        ...(segment.id ? { id: segment.id } : {}),
        label: String(segment.label).trim().slice(0, 40),
        weight: Math.max(1, Math.min(1000, Math.round(Number(segment.weight) || 1))),
        color: /^#[0-9a-fA-F]{6}$/.test(segment.color || "") ? segment.color : WHEEL_PALETTE[0],
        ...(segment.tts ? { tts: segment.tts } : {}),
      }));
    if (segments.length === 0) {
      if (!silent) toast("Añade al menos un segmento con texto.", "error");
      return false;
    }
    try {
      const body = await api("/api/wheel", { method: "PUT", body: { segments } });
      wheelRows = Array.isArray(body.segments) ? body.segments.map((segment) => ({ ...segment })) : wheelRows;
      renderWheelRows();
      if (!silent) toast("Ruleta guardada.", "ok");
      return true;
    } catch (error) {
      toast(String(error), "error");
      return false;
    }
  }

  async function spinWheelNow() {
    if (!(await saveWheel(true))) return;
    try {
      const body = await api("/api/wheel/spin", { method: "POST", body: {} });
      renderWheelResult(body.spin);
    } catch (error) {
      toast(String(error), "error");
    }
  }

  function renderWheelResult(spin) {
    if (!spin) return;
    const segments = Array.isArray(spin.segments) && spin.segments.length > 0 ? spin.segments : wheelRows;
    const winner = segments.find((segment) => segment.id === spin.winnerId) || segments[spin.winnerIndex];
    const note = $("wheel-note");
    if (note) {
      note.textContent = winner
        ? `Resultado: «${winner.label}». El overlay gira y anuncia el premio.`
        : "Resultado registrado en los overlays.";
    }
    toast(winner ? `Ruleta: ${winner.label}` : "Ruleta girada.", "ok");
  }

  function addPollOptionRow() {
    const host = $("poll-options");
    if (host.querySelectorAll(".poll-option-row").length >= 6) {
      toast("Máximo 6 opciones.", "error");
      return;
    }
    const row = el("div", "form-row poll-option-row");
    const key = el("input");
    key.className = "poll-option-key";
    key.maxLength = 16;
    key.placeholder = "clave (opcional)";
    key.autocomplete = "off";
    const label = el("input");
    label.className = "poll-option-label";
    label.maxLength = 80;
    label.placeholder = "Texto de la opción";
    label.required = true;
    label.autocomplete = "off";
    row.append(key, label);
    host.appendChild(row);
  }

  async function startPoll(event) {
    event.preventDefault();
    const options = Array.from(document.querySelectorAll("#poll-options .poll-option-row"))
      .map((row) => ({
        key: String(row.querySelector(".poll-option-key").value || "").trim(),
        label: String(row.querySelector(".poll-option-label").value || "").trim(),
      }))
      .filter((option) => option.label.length > 0)
      .map((option) => (option.key ? { key: option.key, label: option.label } : { label: option.label }));
    if (options.length < 2) {
      toast("Escribe al menos dos opciones.", "error");
      return;
    }
    const durationSec = Math.max(0, Math.round(Number($("poll-duration").value) || 0));
    try {
      const body = await api("/api/poll", {
        method: "POST",
        body: {
          question: String($("poll-question").value || "").trim(),
          options,
          ...(durationSec > 0 ? { durationSec } : {}),
        },
      });
      pollLive = body.poll ?? null;
      renderPollPanel();
      toast("Encuesta iniciada.", "ok");
    } catch (error) {
      toast(String(error), "error");
    }
  }

  async function closePollNow() {
    try {
      const body = await api("/api/poll/close", { method: "POST", body: {} });
      pollLive = body.poll ?? null;
      renderPollPanel();
    } catch (error) {
      toast(String(error), "error");
    }
  }

  async function clearPollNow() {
    try {
      await api("/api/poll", { method: "DELETE" });
      pollLive = null;
      renderPollPanel();
    } catch (error) {
      toast(String(error), "error");
    }
  }

  function renderShop() {
    const host = $("reward-list");
    if (!host) return;
    $("reward-count-badge").textContent =
      `${shopRewards.length} recompensa${shopRewards.length === 1 ? "" : "s"}`;
    host.textContent = "";
    if (shopRewards.length === 0) {
      host.appendChild(el("p", "empty", "Sin recompensas todavía."));
    } else {
      for (const reward of shopRewards) {
        const row = el("div", "reward-row");
        const main = el("div");
        main.appendChild(el("span", "reward-title", `${reward.title} — ${reward.cost} pts`));
        const bits = [
          reward.command ? `!${reward.command}` : reward.keyword ? `!canjear ${reward.keyword}` : "",
          reward.cooldownSec ? `cooldown ${reward.cooldownSec}s` : "",
          reward.spinWheel ? "gira ruleta" : "",
          reward.enabled === false ? "oculta" : "",
        ].filter(Boolean);
        main.appendChild(
          el("span", "reward-meta", bits.join(" · ") || "se canjea con !canjear por su título"),
        );
        row.appendChild(main);
        const actions = el("div", "card-actions");
        const test = el("button", "btn btn-small", "Probar");
        test.type = "button";
        test.addEventListener("click", () => void redeemReward(reward.id));
        const edit = el("button", "btn btn-small", "Editar");
        edit.type = "button";
        edit.addEventListener("click", () => fillRewardForm(reward));
        const remove = el("button", "btn btn-small btn-danger", "Borrar");
        remove.type = "button";
        remove.addEventListener("click", () => void removeReward(reward.id));
        actions.append(test, edit, remove);
        row.appendChild(actions);
        host.appendChild(row);
      }
    }
    renderRewardHistory();
  }

  function renderRewardHistory() {
    const table = $("reward-history");
    if (!table) return;
    const body = table.querySelector("tbody");
    body.textContent = "";
    $("reward-history-empty").hidden = shopHistory.length > 0;
    for (const item of shopHistory.slice().reverse().slice(0, 25)) {
      const when = new Date(item.at);
      const tr = el("tr");
      tr.append(
        el("td", "", when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
        el("td", "", item.nickname || item.userId),
        el("td", "", item.rewardTitle),
        el("td", "", String(item.cost)),
      );
      body.appendChild(tr);
    }
  }

  function fillRewardForm(reward) {
    $("reward-editing").value = reward.id;
    $("reward-title").value = reward.title;
    $("reward-cost").value = String(reward.cost);
    $("reward-command").value = reward.command || "";
    $("reward-keyword").value = reward.keyword || "";
    $("reward-cooldown").value = String(reward.cooldownSec || 0);
    $("reward-tts").value = reward.ttsTemplate || "";
    $("reward-enabled").checked = reward.enabled !== false;
    $("reward-spin").checked = reward.spinWheel === true;
    $("reward-cancel").hidden = false;
    $("reward-title").focus();
  }

  function resetRewardForm() {
    $("reward-editing").value = "";
    $("reward-form").reset();
    $("reward-cost").value = "100";
    $("reward-cooldown").value = "0";
    $("reward-enabled").checked = true;
    $("reward-cancel").hidden = true;
  }

  async function loadShopState() {
    try {
      const shop = await api("/api/rewards");
      shopRewards = Array.isArray(shop.rewards) ? shop.rewards : [];
      shopHistory = Array.isArray(shop.history) ? shop.history : [];
      renderShop();
    } catch {
      /* loadInteractivity surfaces the error when the view is opened */
    }
  }

  async function saveRewardNow(event) {
    event.preventDefault();
    const id = $("reward-editing").value;
    const command = String($("reward-command").value || "")
      .trim()
      .replace(/^!/, "");
    const keyword = String($("reward-keyword").value || "").trim();
    const tts = String($("reward-tts").value || "").trim();
    const body = {
      title: String($("reward-title").value || "").trim(),
      cost: Math.max(1, Math.round(Number($("reward-cost").value) || 0)),
      cooldownSec: Math.max(0, Math.round(Number($("reward-cooldown").value) || 0)),
      enabled: $("reward-enabled").checked,
      ...(id ? { id } : {}),
      ...(command ? { command } : {}),
      ...(keyword ? { keyword } : {}),
      ...(tts ? { ttsTemplate: tts } : {}),
      ...($("reward-spin").checked ? { spinWheel: true } : {}),
    };
    if (!body.title) {
      toast("Ponle un título a la recompensa.", "error");
      return;
    }
    try {
      await api("/api/rewards", { method: "POST", body });
      resetRewardForm();
      await loadShopState();
      toast("Recompensa guardada.", "ok");
    } catch (error) {
      toast(String(error), "error");
    }
  }

  async function removeReward(id) {
    try {
      await api(`/api/rewards/${id}`, { method: "DELETE" });
      if ($("reward-editing").value === id) resetRewardForm();
      await loadShopState();
      toast("Recompensa eliminada.", "ok");
    } catch (error) {
      toast(String(error), "error");
    }
  }

  function rewardReasonText(outcome) {
    if (outcome.reason === "insufficient") return `puntos insuficientes (saldo ${outcome.balance})`;
    if (outcome.reason === "cooldown") return `en enfriamiento, reintenta en ${outcome.retrySec}s`;
    if (outcome.reason === "unknown-user") return "el espectador no existe aún en el ranking";
    if (outcome.reason === "disabled") return "la recompensa está deshabilitada";
    if (outcome.reason === "no-points") return "el ranking de puntos no está disponible";
    return outcome.reason || "error";
  }

  async function redeemReward(id) {
    try {
      const outcome = await api(`/api/rewards/${id}/redeem`, {
        method: "POST",
        body: { userId: "dashboard", nickname: "Panel" },
      });
      if (outcome.ok)
        toast(`Canje de prueba: -${outcome.redemption.cost} pts (quedan ${outcome.remaining}).`, "ok");
      else toast(`No se pudo canjear: ${rewardReasonText(outcome)}.`, "error");
      await loadShopState();
    } catch (error) {
      toast(String(error), "error");
    }
  }

  function wireInteractivity() {
    $("poll-form").addEventListener("submit", (event) => void startPoll(event));
    $("poll-add-option").addEventListener("click", addPollOptionRow);
    $("poll-close").addEventListener("click", () => void closePollNow());
    $("poll-clear").addEventListener("click", () => void clearPollNow());
    $("wheel-add-segment").addEventListener("click", addWheelRow);
    $("wheel-save").addEventListener("click", () => void saveWheel(false));
    $("wheel-spin").addEventListener("click", () => void spinWheelNow());
    $("reward-form").addEventListener("submit", (event) => void saveRewardNow(event));
    $("reward-cancel").addEventListener("click", resetRewardForm);
  }

  // ---------- HUD flotante (overlay transparente) ----------
  // La configuración vive en el shell de escritorio (`hud-config.json`) y se gestiona con
  // los comandos `hud_get_config`, `hud_save_config`, `hud_refresh`, `hud_restart` y
  // `hud_reset_defaults`.
  const HUD_FILTER_KEYS = ["viewers", "chat", "gifts", "follows", "subscriptions", "shares", "special"];
  const HUD_PRESET_KEYS = ["topleft", "topright", "bottomleft", "bottomright"];
  const HUD_CODE_TABS = ["html", "css", "js"];
  let hudConfig = null;
  let hudHelpersPromise = null;

  function hudInvoke(command, args) {
    if (!IS_DESKTOP_APP)
      throw new Error("El HUD flotante solo se puede configurar desde la app de escritorio.");
    return window.__tikliveTauri.invoke(command, args);
  }

  // Los helpers compartidos viven en el bundle del cliente (`/tiklive.js`). Si el bundle
  // no está disponible se usan las alternativas locales de abajo.
  function loadHudHelpers() {
    if (!hudHelpersPromise) {
      hudHelpersPromise = import("/tiklive.js")
        .then((mod) => ({
          positionForPreset: typeof mod.hudPositionForPreset === "function" ? mod.hudPositionForPreset : null,
          baseTemplate:
            mod.HUD_BASE_TEMPLATE && typeof mod.HUD_BASE_TEMPLATE === "object" ? mod.HUD_BASE_TEMPLATE : null,
        }))
        .catch(() => ({ positionForPreset: null, baseTemplate: null }));
    }
    return hudHelpersPromise;
  }

  function hudPresetPosition(preset, screen) {
    const margin = screen.margin ?? 16;
    const right = Math.max(margin, screen.width - screen.hudWidth - margin);
    const bottom = Math.max(margin, screen.height - screen.hudHeight - margin);
    if (preset === "topright") return { x: right, y: margin };
    if (preset === "bottomleft") return { x: margin, y: bottom };
    if (preset === "bottomright") return { x: right, y: bottom };
    return { x: margin, y: margin };
  }

  function updateHudOpacityLabel(value) {
    const label = $("hud-opacity-value");
    if (label) label.textContent = `${Math.round(boundedNumber(value, 0.05, 1, 0.85) * 100)} %`;
  }

  function fillHudForm(config) {
    hudConfig = config;
    $("hud-visible").checked = config.visible === true;
    $("hud-auto-show").checked = config.autoShowOnMinimize !== false;
    $("hud-always-on-top").checked = config.alwaysOnTop !== false;
    $("hud-click-through").checked = config.clickThrough === true;
    $("hud-x").value = String(Math.round(config.x));
    $("hud-y").value = String(Math.round(config.y));
    $("hud-width").value = String(Math.round(config.width));
    $("hud-height").value = String(Math.round(config.height));
    $("hud-opacity").value = String(config.opacity);
    updateHudOpacityLabel(config.opacity);
    for (const key of HUD_FILTER_KEYS) {
      const input = $(`hud-filter-${key}`);
      if (input) input.checked = config.filters?.[key] !== false;
    }
    document.querySelectorAll("#hud-position-preset [data-hud-preset]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.hudPreset === (config.positionPreset || ""));
    });
    $("hud-custom-html").value = config.customHtml || "";
    $("hud-custom-css").value = config.customCss || "";
    $("hud-custom-js").value = config.customJs || "";
    const badge = $("hud-state-badge");
    if (badge) badge.textContent = config.visible ? "Activo" : "Inactivo";
  }

  function readHudForm() {
    const base = hudConfig || {};
    const filters = {};
    for (const key of HUD_FILTER_KEYS) {
      const input = $(`hud-filter-${key}`);
      filters[key] = input ? input.checked : base.filters?.[key] !== false;
    }
    const active = document.querySelector("#hud-position-preset button.is-active");
    const preset = active ? active.dataset.hudPreset : base.positionPreset || null;
    return {
      autoShowOnMinimize: $("hud-auto-show").checked,
      visible: $("hud-visible").checked,
      x: boundedNumber($("hud-x").value, 0, 10000, base.x ?? 100),
      y: boundedNumber($("hud-y").value, 0, 10000, base.y ?? 100),
      width: boundedNumber($("hud-width").value, 200, 4000, base.width ?? 420),
      height: boundedNumber($("hud-height").value, 120, 4000, base.height ?? 600),
      clickThrough: $("hud-click-through").checked,
      opacity: boundedNumber($("hud-opacity").value, 0.05, 1, base.opacity ?? 0.85),
      alwaysOnTop: $("hud-always-on-top").checked,
      filters,
      customHtml: $("hud-custom-html").value,
      customCss: $("hud-custom-css").value,
      customJs: $("hud-custom-js").value,
      positionPreset: preset && HUD_PRESET_KEYS.includes(preset) ? preset : null,
    };
  }

  async function loadHudConfig() {
    if (!IS_DESKTOP_APP) {
      $("hud-status").textContent =
        "El HUD flotante se controla desde la app de escritorio (Windows). Abre el panel desde la bandeja del sistema.";
      ["hud-save", "hud-refresh", "hud-restart", "hud-reset", "hud-restore-template"].forEach((id) => {
        const node = $(id);
        if (node) node.disabled = true;
      });
      return;
    }
    try {
      const config = await hudInvoke("hud_get_config");
      fillHudForm(config);
      $("hud-status").textContent =
        "Configuración guardada en hud-config.json. «Actualizar» la aplica en caliente al HUD.";
    } catch (error) {
      $("hud-status").textContent = `No se pudo leer la configuración del HUD: ${errorMessage(error)}`;
    }
  }

  // Muestra retroalimentación real en el botón mientras se ejecuta la acción: textura de
  // carga, bloqueo frente a doble clic y restauración garantizada incluso si falla.
  async function hudBusy(button, busyLabel, action) {
    if (!button) {
      await action();
      return;
    }
    const original = button.textContent;
    button.disabled = true;
    button.textContent = busyLabel;
    try {
      await action();
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  async function saveHudConfig(button) {
    try {
      await hudInvoke("hud_save_config", { settings: readHudForm() });
      $("hud-status").textContent = "Configuración del HUD guardada y aplicada al overlay.";
      toast("Configuración del HUD actualizada.", "ok");
      await loadHudConfig();
    } catch (error) {
      $("hud-status").textContent = `No se pudo guardar: ${errorMessage(error)}`;
      toast(`No se pudo guardar la configuración del HUD: ${errorMessage(error)}`, "error");
    }
  }

  async function refreshHud(button) {
    try {
      await hudInvoke("hud_refresh");
      $("hud-status").textContent = "HUD refrescado: el overlay recargó con la configuración actual.";
      toast("HUD refrescado.", "ok");
    } catch (error) {
      $("hud-status").textContent = `No se pudo refrescar el HUD: ${errorMessage(error)}`;
      toast(`No se pudo refrescar el HUD: ${errorMessage(error)}`, "error");
    }
  }

  async function restartHud(button) {
    try {
      await hudInvoke("hud_restart");
      $("hud-status").textContent = "HUD reiniciado: ventana recreada desde cero.";
      toast("HUD reiniciado: ventana recreada desde cero.", "ok");
      await loadHudConfig();
    } catch (error) {
      $("hud-status").textContent = `No se pudo reiniciar el HUD: ${errorMessage(error)}`;
      toast(`No se pudo reiniciar el HUD: ${errorMessage(error)}`, "error");
    }
  }

  async function resetHud(button) {
    try {
      await hudInvoke("hud_reset_defaults");
      $("hud-status").textContent = "Valores predeterminados restaurados y aplicados.";
      toast("Valores predeterminados restaurados.", "ok");
      await loadHudConfig();
    } catch (error) {
      $("hud-status").textContent = `No se pudieron restaurar los valores por defecto: ${errorMessage(error)}`;
      toast(`No se pudieron restaurar los valores por defecto: ${errorMessage(error)}`, "error");
    }
  }

  async function restoreHudTemplate(button) {
    const helpers = await loadHudHelpers();
    const template = helpers.baseTemplate;
    $("hud-custom-html").value = template?.html || "";
    $("hud-custom-css").value = template?.css || "";
    $("hud-custom-js").value = template?.js || "";
    toast(
      template
        ? "Plantilla base restaurada. Pulsa «Guardar configuración» para aplicarla."
        : "Plantilla base restaurada (editores vacíos). Pulsa «Guardar configuración» para aplicarla.",
    );
  }

  // El overlay puede moverse, cerrarse o mostrarse solo (minimizar la app): la vista
  // refresca el estado real mientras está abierta para que el badge no mienta.
  let hudSyncTimer = null;

  function stopHudSync() {
    if (hudSyncTimer) {
      clearInterval(hudSyncTimer);
      hudSyncTimer = null;
    }
  }

  function startHudSync() {
    if (!IS_DESKTOP_APP || hudSyncTimer) return;
    hudSyncTimer = setInterval(async () => {
      try {
        const config = await hudInvoke("hud_get_config");
        const badge = $("hud-state-badge");
        if (badge) badge.textContent = config.visible ? "Activo" : "Inactivo";
        const visibleBox = $("hud-visible");
        if (visibleBox && visibleBox.checked !== Boolean(config.visible)) {
          visibleBox.checked = Boolean(config.visible);
          hudConfig = config;
        }
      } catch {
        stopHudSync();
      }
    }, 3000);
  }

  async function applyHudPreset(preset) {
    const screen = {
      width: window.screen?.availWidth || window.screen?.width || 1920,
      height: window.screen?.availHeight || window.screen?.height || 1080,
      hudWidth: boundedNumber($("hud-width").value, 200, 4000, 420),
      hudHeight: boundedNumber($("hud-height").value, 120, 4000, 600),
      margin: 16,
    };
    const helpers = await loadHudHelpers();
    const position = helpers.positionForPreset
      ? helpers.positionForPreset(preset, screen)
      : hudPresetPosition(preset, screen);
    $("hud-x").value = String(Math.round(position.x));
    $("hud-y").value = String(Math.round(position.y));
    document.querySelectorAll("#hud-position-preset [data-hud-preset]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.hudPreset === preset);
    });
  }

  function selectHudCodeTab(tab) {
    if (!HUD_CODE_TABS.includes(tab)) return;
    document.querySelectorAll("#hud-code-tabs [data-hud-code]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.hudCode === tab);
    });
    HUD_CODE_TABS.forEach((key) => {
      const area = $(`hud-custom-${key}`);
      if (area) area.hidden = key !== tab;
    });
  }

  function wireHudPanel() {
    $("hud-save").addEventListener("click", (event) => void hudBusy(event.currentTarget, "Guardando…", saveHudConfig));
    $("hud-refresh").addEventListener(
      "click",
      (event) => void hudBusy(event.currentTarget, "Refrescando…", refreshHud),
    );
    $("hud-restart").addEventListener(
      "click",
      (event) => void hudBusy(event.currentTarget, "Reiniciando…", restartHud),
    );
    $("hud-reset").addEventListener(
      "click",
      (event) => void hudBusy(event.currentTarget, "Restaurando…", resetHud),
    );
    $("hud-restore-template").addEventListener(
      "click",
      (event) => void hudBusy(event.currentTarget, "Cargando plantilla…", restoreHudTemplate),
    );
    // El interruptor de visibilidad actúa al instante (hud_show/hud_hide) en lugar de
    // esperar a guardar, y revierte si el shell rechaza la orden.
    const visibleBox = $("hud-visible");
    if (visibleBox) {
      visibleBox.addEventListener("change", async (event) => {
        const wanted = event.target.checked;
        if (!IS_DESKTOP_APP) return;
        visibleBox.disabled = true;
        try {
          await hudInvoke(wanted ? "hud_show" : "hud_hide");
          const badge = $("hud-state-badge");
          if (badge) badge.textContent = wanted ? "Activo" : "Inactivo";
          $("hud-status").textContent = wanted ? "HUD mostrado." : "HUD oculto.";
        } catch (error) {
          visibleBox.checked = !wanted;
          toast(`No se pudo ${wanted ? "mostrar" : "ocultar"} el HUD: ${errorMessage(error)}`, "error");
        } finally {
          visibleBox.disabled = false;
        }
      });
    }
    $("hud-opacity").addEventListener("input", (event) => updateHudOpacityLabel(event.target.value));
    document.querySelectorAll("#hud-position-preset [data-hud-preset]").forEach((button) => {
      button.addEventListener("click", () => void applyHudPreset(button.dataset.hudPreset));
    });
    document.querySelectorAll("#hud-code-tabs [data-hud-code]").forEach((button) => {
      button.addEventListener("click", () => selectHudCodeTab(button.dataset.hudCode));
    });
  }

  // ---------- Boot ----------
  async function boot() {
    // Restore appearance toggles from localStorage.
    try {
      const saved = JSON.parse(localStorage.getItem("multichat.appearance") || "{}");
      $("appearance-compact").checked = saved.compact === true;
      $("appearance-timestamps").checked = saved.timestamps !== false;
      if (saved.accent) {
        document.querySelectorAll("#accent-swatches [data-accent]").forEach((button) => {
          button.classList.toggle("is-active", button.dataset.accent === saved.accent);
        });
      }
    } catch {
      /* ignore */
    }
    applyAppearance();
    await loadStatus();
    await loadSettings();
    await loadHistory();
    await loadEventCatalog();
    await loadMediaLibrary();
    await loadRules();
    await loadInteractivity();
    resetRuleForm();
    ttsBindUnlock();
    connectWs();
    fillTtsSettings();
    wireTtsForm();
    wireSoundboard();
    void loadSoundboard();
    wireInteractivity();
    wireHudPanel();
    void loadHudConfig();
    renderOverlayControls();
    renderOverlayLinks();
    void refreshOverlayCustomizations();
    setInterval(() => {
      if (document.visibilityState === "visible" && !state.serverOnline) loadStatus();
    }, 15000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") loadStatus();
    });
  }

  boot();
})();
