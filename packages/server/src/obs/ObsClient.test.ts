/**
 * OBS WebSocket v5 handshake and scene requests against a scripted socket.
 */
import { describe, expect, it } from "@effect/vitest";
import { ObsClient, obsAuth, type ObsSocket } from "./ObsClient.ts";

class FakeSocket implements ObsSocket {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

describe("obsAuth", () => {
  it("returns a base64 SHA-256/HMAC response", () => {
    const response = obsAuth("password", "salt", "challenge");
    expect(response).toHaveLength(44);
    expect(response).not.toBe(obsAuth("password", "salt", "challenge2"));
  });
});

describe("ObsClient", () => {
  it("identifies with authentication and loads scenes", async () => {
    const socket = new FakeSocket();
    const statuses: Array<string> = [];
    const client = new ObsClient({
      url: "ws://127.0.0.1:4455",
      password: "secret",
      socketFactory: () => socket,
      onStatus: (status) => statuses.push(status.state),
    });
    client.connect();
    socket.receive({
      op: 0,
      d: { obsWebSocketVersion: "5.0.0", rpcVersion: 1, authentication: { challenge: "chal", salt: "salt" } },
    });
    const identify = socket.sent.find((message) => message.op === 1);
    expect(identify).toBeDefined();
    const identifyData = identify?.d as { authentication?: string };
    expect(identifyData.authentication).toBe(obsAuth("secret", "salt", "chal"));

    socket.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    const sceneRequest = socket.sent.find((message) => message.op === 6);
    expect(sceneRequest).toBeDefined();
    const requestId = (sceneRequest?.d as { requestId: string }).requestId;
    socket.receive({
      op: 7,
      d: {
        requestId,
        requestType: "GetSceneList",
        requestStatus: { result: true, code: 100 },
        responseData: {
          currentProgramSceneName: "Live",
          scenes: [{ sceneName: "Live" }, { sceneName: "Starting" }],
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statuses).toContain("connected");
    expect(client.status.scenes).toEqual(["Live", "Starting"]);
    expect(client.status.currentScene).toBe("Live");
    client.dispose();
  });

  it("switches scenes and tracks the program scene", async () => {
    const socket = new FakeSocket();
    const client = new ObsClient({
      url: "ws://127.0.0.1:4455",
      password: "",
      socketFactory: () => socket,
      onStatus: () => undefined,
    });
    client.connect();
    socket.receive({ op: 0, d: { rpcVersion: 1 } });
    expect(
      (socket.sent.find((message) => message.op === 1)?.d as { authentication?: string }).authentication,
    ).toBeUndefined();
    socket.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    const list = socket.sent.filter((message) => message.op === 6).at(-1);
    socket.receive({
      op: 7,
      d: {
        requestId: (list?.d as { requestId: string }).requestId,
        requestStatus: { result: true },
        responseData: { currentProgramSceneName: "Live", scenes: [{ sceneName: "Live" }] },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const pending = client.setScene("Starting");
    const request = socket.sent.filter((message) => message.op === 6).at(-1);
    const data = request?.d as { requestType: string; requestData: { sceneName: string }; requestId: string };
    expect(data.requestType).toBe("SetCurrentProgramScene");
    expect(data.requestData.sceneName).toBe("Starting");
    socket.receive({
      op: 7,
      d: { requestId: data.requestId, requestStatus: { result: true }, responseData: {} },
    });
    await pending;
    expect(client.status.currentScene).toBe("Starting");
    socket.receive({
      op: 5,
      d: { eventType: "CurrentProgramSceneChanged", eventData: { sceneName: "Live" } },
    });
    expect(client.status.currentScene).toBe("Live");
    client.dispose();
  });

  it("fails closed when OBS requires a password and none is configured", () => {
    const socket = new FakeSocket();
    const statuses: Array<string> = [];
    const client = new ObsClient({
      url: "ws://127.0.0.1:4455",
      password: "",
      socketFactory: () => socket,
      onStatus: (status) => statuses.push(`${status.state}:${status.error ?? ""}`),
    });
    client.connect();
    socket.receive({ op: 0, d: { authentication: { challenge: "c", salt: "s" } } });
    expect(statuses.at(-1)).toContain("error:OBS requiere contraseña");
    client.dispose();
  });

  it("lists scene items and toggles a source by name, defaulting to the program scene", async () => {
    const socket = new FakeSocket();
    const client = new ObsClient({
      url: "ws://127.0.0.1:4455",
      password: "",
      socketFactory: () => socket,
      onStatus: () => undefined,
    });
    client.connect();
    socket.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    const list = socket.sent.filter((message) => message.op === 6).at(-1);
    socket.receive({
      op: 7,
      d: {
        requestId: (list?.d as { requestId?: string } | undefined)?.requestId,
        requestStatus: { result: true },
        responseData: { currentProgramSceneName: "Live", scenes: [{ sceneName: "Live" }] },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const pendingItems = client.getSceneItems("Live");
    const itemsRequest = socket.sent.filter((message) => message.op === 6).at(-1)?.d as {
      requestId: string;
      requestType: string;
      requestData: { sceneName: string };
    };
    expect(itemsRequest.requestType).toBe("GetSceneItemList");
    expect(itemsRequest.requestData.sceneName).toBe("Live");
    socket.receive({
      op: 7,
      d: {
        requestId: itemsRequest.requestId,
        requestStatus: { result: true },
        responseData: {
          sceneItems: [
            { sceneItemId: 7, inputName: "Webcam", sceneItemEnabled: true },
            { sceneItemId: 8, inputName: "Captura de ventana" },
          ],
        },
      },
    });
    expect(await pendingItems).toEqual([
      { sceneItemId: 7, inputName: "Webcam", enabled: true },
      { sceneItemId: 8, inputName: "Captura de ventana", enabled: false },
    ]);

    // Toggle uses the program scene, matches case-insensitively, and flips true to false.
    const pending = client.setSceneItemVisible(undefined, "webcam", "toggle");
    const toggleList = socket.sent.filter((message) => message.op === 6).at(-1)?.d as {
      requestId: string;
      requestType: string;
      requestData: { sceneName: string };
    };
    // The source is looked up in the current program scene before being toggled.
    expect(toggleList.requestType).toBe("GetSceneItemList");
    expect(toggleList.requestData.sceneName).toBe("Live");
    socket.receive({
      op: 7,
      d: {
        requestId: toggleList.requestId,
        requestStatus: { result: true },
        responseData: { sceneItems: [{ sceneItemId: 7, inputName: "Webcam", sceneItemEnabled: true }] },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const toggleRequest = socket.sent.filter((message) => message.op === 6).at(-1)?.d as {
      requestId: string;
      requestType: string;
      requestData: Record<string, unknown>;
    };
    expect(toggleRequest.requestType).toBe("SetSceneItemEnabled");
    expect(toggleRequest.requestData).toEqual({ sceneName: "Live", sceneItemId: 7, sceneItemEnabled: false });
    socket.receive({
      op: 7,
      d: { requestId: toggleRequest.requestId, requestStatus: { result: true }, responseData: {} },
    });
    await pending;

    // A missing source rejects with a clear message instead of hanging.
    const missing = client.setSceneItemVisible("Live", "no-existe", true);
    const missingRequest = socket.sent.filter((message) => message.op === 6).at(-1)?.d as {
      requestId: string;
      requestType: string;
    };
    socket.receive({
      op: 7,
      d: {
        requestId: missingRequest.requestId,
        requestStatus: { result: true },
        responseData: { sceneItems: [] },
      },
    });
    await expect(missing).rejects.toThrow("no existe en la escena «Live»");
    client.dispose();
  });
});
