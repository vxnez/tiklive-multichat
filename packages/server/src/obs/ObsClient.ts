/**
 * OBS Studio WebSocket v5 client. Used by the server to switch scenes and list
 * scenes without depending on a browser source. The original overlays keep using
 * `window.obsstudio`, so this is additive.
 */
import type { ObsStatus } from "@tiklive/contracts";
import { createHash, createHmac } from "node:crypto";

export interface ObsSocket {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type ObsSocketFactory = (url: string) => ObsSocket;

/** One source inside a scene, as OBS reports it in `GetSceneItemList`. */
export interface ObsSceneItem {
  readonly sceneItemId: number;
  readonly inputName: string;
  readonly enabled: boolean;
}

export interface ObsClientOptions {
  readonly url: string;
  readonly password: string;
  readonly onStatus: (status: ObsStatus) => void;
  readonly socketFactory?: ObsSocketFactory;
  readonly now?: () => number;
  readonly reconnect?: boolean;
}

interface PendingRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const defaultFactory: ObsSocketFactory = (url) => new WebSocket(url) as unknown as ObsSocket;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

export class ObsClient {
  readonly #options: ObsClientOptions;
  readonly #now: () => number;
  #socket: ObsSocket | undefined;
  #status: ObsStatus = { state: "disconnected", scenes: [] };
  #pending = new Map<string, PendingRequest>();
  #requestId = 0;
  #wantsConnection = false;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempts = 0;
  #generation = 0;
  #disposed = false;

  constructor(options: ObsClientOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  get status(): ObsStatus {
    return this.#status;
  }

  get isConnected(): boolean {
    return this.#status.state === "connected";
  }

  connect(): void {
    if (this.#disposed) return;
    this.#wantsConnection = true;
    if (this.#socket || this.#status.state === "connecting") return;
    this.#open();
  }

  disconnect(): void {
    this.#wantsConnection = false;
    this.#generation++;
    this.#clearReconnect();
    this.#rejectPending("OBS desconectado");
    this.#close();
    this.#reconnectAttempts = 0;
    this.#setStatus({ state: "disconnected", scenes: [], currentScene: undefined, error: undefined });
  }

  async getScenes(): Promise<ReadonlyArray<string>> {
    const data = await this.#request("GetSceneList");
    const scenes = Array.isArray(data.scenes) ? data.scenes : [];
    const names = scenes.flatMap((scene) => {
      const item = object(scene);
      return typeof item?.sceneName === "string" ? [item.sceneName] : [];
    });
    const current =
      typeof data.currentProgramSceneName === "string" ? data.currentProgramSceneName : undefined;
    this.#setStatus({ scenes: names, ...(current ? { currentScene: current } : {}) });
    return names;
  }

  async setScene(scene: string): Promise<void> {
    await this.#request("SetCurrentProgramScene", { sceneName: scene });
    this.#setStatus({ currentScene: scene });
  }

  /** The sources of a scene (name, id and current visibility), for the `obs` rule step. */
  async getSceneItems(sceneName: string): Promise<ReadonlyArray<ObsSceneItem>> {
    const data = await this.#request("GetSceneItemList", { sceneName });
    const items = Array.isArray(data.sceneItems) ? data.sceneItems : [];
    return items.flatMap((entry) => {
      const item = object(entry);
      return typeof item?.inputName === "string" && typeof item?.sceneItemId === "number"
        ? [
            {
              sceneItemId: item.sceneItemId,
              inputName: item.inputName,
              enabled: item.sceneItemEnabled === true,
            },
          ]
        : [];
    });
  }

  /**
   * Shows or hides a source. `sceneName` defaults to the current program scene. Matches the
   * source by exact name first, then by the first name that contains it.
   */
  async setSceneItemVisible(
    sceneName: string | undefined,
    sourceName: string,
    visible: boolean | "toggle",
  ): Promise<void> {
    const target = sceneName?.trim() || this.#status.currentScene;
    if (!target) throw new Error("OBS no conoce la escena actual; indica el nombre de la escena.");
    const items = await this.getSceneItems(target);
    const wanted = sourceName.trim().toLowerCase();
    const item =
      items.find((candidate) => candidate.inputName.toLowerCase() === wanted) ??
      items.find((candidate) => candidate.inputName.toLowerCase().includes(wanted));
    if (!item) throw new Error(`La fuente «${sourceName}» no existe en la escena «${target}».`);
    const next = visible === "toggle" ? !item.enabled : visible;
    await this.#request("SetSceneItemEnabled", {
      sceneName: target,
      sceneItemId: item.sceneItemId,
      sceneItemEnabled: next,
    });
  }

  dispose(): void {
    this.#disposed = true;
    this.disconnect();
  }

  #open(): void {
    const generation = ++this.#generation;
    this.#setStatus({ state: "connecting", url: this.#options.url, error: undefined });
    let socket: ObsSocket;
    try {
      socket = (this.#options.socketFactory ?? defaultFactory)(this.#options.url);
    } catch (cause) {
      this.#fail(cause);
      return;
    }
    this.#socket = socket;
    let identified = false;
    const openTimeout = setTimeout(() => {
      if (generation !== this.#generation || identified) return;
      this.#close();
      this.#fail(new Error("OBS no respondió al conectar."));
    }, 10_000);

    socket.onmessage = (message) => {
      if (generation !== this.#generation) return;
      const payload = parse(message.data);
      if (!payload) return;
      const op = payload.op;
      const data = object(payload.d) ?? {};
      if (op === 0) {
        const authentication = object(data.authentication);
        if (authentication) {
          const challenge = typeof authentication.challenge === "string" ? authentication.challenge : "";
          const salt = typeof authentication.salt === "string" ? authentication.salt : "";
          if (!this.#options.password) {
            clearTimeout(openTimeout);
            this.#fail(new Error("OBS requiere contraseña."));
            this.#close();
            return;
          }
          socket.send(
            JSON.stringify({
              op: 1,
              d: {
                rpcVersion: 1,
                authentication: obsAuth(this.#options.password, salt, challenge),
              },
            }),
          );
        } else {
          socket.send(JSON.stringify({ op: 1, d: { rpcVersion: 1 } }));
        }
        return;
      }
      if (op === 2) {
        identified = true;
        clearTimeout(openTimeout);
        this.#reconnectAttempts = 0;
        this.#setStatus({
          state: "connected",
          url: this.#options.url,
          error: undefined,
          connectedSince: this.#now(),
        });
        void this.getScenes().catch((cause: unknown) => this.#fail(cause));
        return;
      }
      if (op === 5) {
        const eventType = typeof data.eventType === "string" ? data.eventType : "";
        const eventData = object(data.eventData) ?? {};
        if (eventType === "CurrentProgramSceneChanged") {
          const sceneName = typeof eventData.sceneName === "string" ? eventData.sceneName : undefined;
          if (sceneName) this.#setStatus({ currentScene: sceneName });
        }
        return;
      }
      if (op === 7) {
        const requestId = typeof data.requestId === "string" ? data.requestId : "";
        const pending = this.#pending.get(requestId);
        if (!pending) return;
        this.#pending.delete(requestId);
        clearTimeout(pending.timer);
        const status = object(data.requestStatus);
        const result = status?.result === true;
        if (result) {
          pending.resolve(object(data.responseData) ?? {});
        } else {
          const comment = typeof status?.comment === "string" ? status.comment : "OBS rechazó la petición";
          pending.reject(new Error(comment));
        }
      }
    };

    socket.onerror = () => {
      if (generation !== this.#generation) return;
      this.#fail(new Error("No se pudo conectar con OBS WebSocket."));
    };

    socket.onclose = (event) => {
      if (generation !== this.#generation) return;
      clearTimeout(openTimeout);
      this.#socket = undefined;
      this.#rejectPending("OBS cerró la conexión");
      if (!this.#wantsConnection || this.#disposed) {
        this.#setStatus({ state: "disconnected", scenes: [], currentScene: undefined });
        return;
      }
      this.#fail(new Error(`OBS cerró la conexión (${event.code ?? "sin código"}).`));
      this.#scheduleReconnect();
    };
  }

  #request(requestType: string, requestData?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.#socket) return Promise.reject(new Error("OBS no está conectado."));
    const requestId = `tl-${++this.#requestId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error(`OBS no respondió a ${requestType}.`));
      }, 10_000);
      this.#pending.set(requestId, { resolve, reject, timer });
      try {
        this.#socket?.send(
          JSON.stringify({
            op: 6,
            d: {
              requestType,
              requestId,
              ...(requestData ? { requestData } : {}),
            },
          }),
        );
      } catch (cause) {
        clearTimeout(timer);
        this.#pending.delete(requestId);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  #scheduleReconnect(): void {
    if (this.#disposed || !this.#wantsConnection) return;
    this.#clearReconnect();
    this.#reconnectAttempts++;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.#reconnectAttempts - 1, 5));
    this.#reconnectTimer = setTimeout(() => {
      if (!this.#wantsConnection || this.#disposed) return;
      this.#open();
    }, delay);
  }

  #clearReconnect(): void {
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
  }

  #rejectPending(message: string): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.#pending.clear();
  }

  #close(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(1000, "client disconnect");
    } catch {
      // Already closed.
    }
  }

  #fail(cause: unknown): void {
    this.#setStatus({
      state: "error",
      error: cause instanceof Error ? cause.message : String(cause),
    });
  }

  #setStatus(patch: { readonly [K in keyof ObsStatus]?: ObsStatus[K] | undefined }): void {
    const next: Record<string, unknown> = { ...this.#status };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.#status = next as unknown as ObsStatus;
    this.#options.onStatus(this.#status);
  }
}

export function obsAuth(password: string, salt: string, challenge: string): string {
  const secret = createHash("sha256")
    .update(password + salt)
    .digest("base64");
  return createHmac("sha256", secret).update(challenge).digest("base64");
}

function parse(data: unknown): { op?: number; d?: unknown } | undefined {
  let text: string | undefined;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data);
  if (!text) return undefined;
  try {
    const parsed = object(JSON.parse(text));
    return parsed
      ? { ...(typeof parsed.op === "number" ? { op: parsed.op } : {}), ...(parsed.d ? { d: parsed.d } : {}) }
      : undefined;
  } catch {
    return undefined;
  }
}
