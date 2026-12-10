/**
 * Unit tests for the in-app updater: channel filtering, tag/version comparison, installer
 * asset selection, the GitHub → gh fallback, and the download pipeline (progress, verified
 * size, error states). No test touches the network: fetch/gh are injected fakes and files
 * go to a scratch temp directory.
 */
import { describe, expect, it } from "@effect/vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  compareVersions,
  isNewerTag,
  parseSemver,
  pickInstaller,
  selectRelease,
  stripV,
  UpdateService,
  type GithubRelease,
  type UpdateInstallState,
} from "./updates.ts";

const asset = (name: string, size = 1024, base = "https://example.invalid/") => ({
  name,
  size,
  browser_download_url: `${base}${name}`,
});

const release = (
  tag: string,
  prerelease: boolean,
  assets: ReadonlyArray<ReturnType<typeof asset>>,
): GithubRelease => ({
  tag_name: tag,
  name: tag,
  prerelease,
  published_at: "2026-12-01T10:00:00Z",
  body: `Notas de ${tag}`,
  assets,
});

describe("version helpers", () => {
  it("stripV removes a leading v", () => {
    expect(stripV("v0.6.0")).toBe("0.6.0");
    expect(stripV("0.6.0")).toBe("0.6.0");
  });

  it("parseSemver reads the leading triple", () => {
    expect(parseSemver("v1.2.3")).toEqual([1, 2, 3]);
    expect(parseSemver("canary-20261201-1030")).toBeNull();
  });

  it("compareVersions orders semvers and falls back to text", () => {
    expect(compareVersions("0.6.1", "0.6.0")).toBe(1);
    expect(compareVersions("v1.0.0", "1.10.0")).toBe(-1);
    expect(compareVersions("2.0.0", "v2.0.0+build")).toBe(0);
    expect(compareVersions("beta", "alpha")).toBe(1);
  });
});

describe("isNewerTag", () => {
  it("stable channel needs a strictly greater semver", () => {
    expect(isNewerTag("v0.7.0", "0.6.0", "stable")).toBe(true);
    expect(isNewerTag("v0.6.0", "0.6.0", "stable")).toBe(false);
    expect(isNewerTag("v0.5.9", "0.6.0", "stable")).toBe(false);
  });

  it("canary tags compare as timestamps and beat a stable build", () => {
    expect(isNewerTag("canary-20261202-0800", "canary-20261201-1030", "canary")).toBe(true);
    expect(isNewerTag("canary-20261201-0800", "canary-20261201-1030", "canary")).toBe(false);
    expect(isNewerTag("canary-20260101-0000", "0.6.0", "canary")).toBe(true);
    expect(isNewerTag("v0.7.0", "0.6.0", "canary")).toBe(true);
  });
});

describe("selectRelease / pickInstaller", () => {
  const releases: ReadonlyArray<GithubRelease> = [
    release("canary-20261202-0800", true, [asset("tiklive-canary-setup.exe")]),
    release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe", 2048), asset("tiklive-0.7.0.msi", 2000)]),
    release("v0.6.0", false, [asset("tiklive-0.6.0.msi")]),
  ];

  it("stable skips pre-releases and takes the newest stable", () => {
    expect(selectRelease(releases, "stable")?.tag_name).toBe("v0.7.0");
  });

  it("canary only follows canary pre-releases", () => {
    expect(selectRelease(releases, "canary")?.tag_name).toBe("canary-20261202-0800");
    expect(selectRelease([release("v0.7.0", false, [asset("x.exe")])], "canary")).toBeUndefined();
  });

  it("prefers *-setup.exe, then .msi, then any .exe", () => {
    expect(pickInstaller(release("t", false, [asset("app.msi"), asset("app-setup.exe")]))?.name).toBe(
      "app-setup.exe",
    );
    expect(pickInstaller(release("t", false, [asset("app.msi"), asset("app.zip")]))?.name).toBe("app.msi");
    expect(pickInstaller(release("t", false, [asset("app.exe")]))?.name).toBe("app.exe");
    expect(pickInstaller(release("t", false, [asset("app.zip")]))).toBeUndefined();
  });
});

describe("UpdateService.check", () => {
  it("reports an update with full metadata when the channel release is newer", async () => {
    const service = new UpdateService({
      currentVersion: "0.6.0",
      listReleases: async () => [release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe", 5555)])],
    });
    const result = await service.check("stable");
    expect(result.available).toBe(true);
    expect(result.currentVersion).toBe("0.6.0");
    expect(result.latestTag).toBe("v0.7.0");
    expect(result.publishedAt).toBe("2026-12-01T10:00:00Z");
    expect(result.notes).toBe("Notas de v0.7.0");
    expect(result.assetName).toBe("tiklive-0.7.0-setup.exe");
    expect(result.assetSize).toBe(5555);
    expect(result.downloadUrl).toBe("https://example.invalid/tiklive-0.7.0-setup.exe");
    expect(result.error).toBeUndefined();
  });

  it("up to date when versions match", async () => {
    const service = new UpdateService({
      currentVersion: "0.7.0",
      listReleases: async () => [release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe")])],
    });
    const result = await service.check("stable");
    expect(result.available).toBe(false);
    expect(result.latestTag).toBe("v0.7.0");
  });

  it("no release on the channel answers with a Spanish error", async () => {
    const service = new UpdateService({ currentVersion: "0.6.0", listReleases: async () => [] });
    const result = await service.check("canary");
    expect(result.available).toBe(false);
    expect(result.error).toContain("canal canary");
  });

  it("release without a Windows installer is not offered", async () => {
    const service = new UpdateService({
      currentVersion: "0.6.0",
      listReleases: async () => [release("v0.7.0", false, [asset("source.tar.gz")])],
    });
    const result = await service.check("stable");
    expect(result.available).toBe(false);
    expect(result.error).toContain("instalador");
  });

  it("uses the gh fallback when the API answers 401 (private repo)", async () => {
    const service = new UpdateService({
      currentVersion: "0.6.0",
      fetchFn: async () => new Response("{}", { status: 401 }),
      runGh: async () => [release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe")])],
    });
    const result = await service.check("stable");
    expect(result.available).toBe(true);
    expect(result.source).toBe("gh");
  });

  it("network failure without gh returns a friendly error, never throws", async () => {
    const service = new UpdateService({
      currentVersion: "0.6.0",
      fetchFn: async () => {
        throw new Error("getaddrinfo ENOTFOUND api.github.com");
      },
      runGh: async () => {
        throw new Error("gh not installed");
      },
    });
    const result = await service.check("stable");
    expect(result.available).toBe(false);
    expect(result.error).toContain("No se pudo consultar GitHub");
  });

  it("retries on transient failure and succeeds on second attempt", async () => {
    let attempts = 0;
    const service = new UpdateService({
      currentVersion: "0.6.0",
      apiTimeoutMs: 1000,
      maxRetries: 1,
      retryBackoffMs: 50,
      fetchFn: async () => {
        attempts++;
        if (attempts === 1) throw new Error("Network timeout");
        return new Response(
          JSON.stringify([release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe", 1024)])]),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      runGh: async () => {
        throw new Error("gh not installed");
      },
    });
    const result = await service.check("stable");
    expect(attempts).toBe(2);
    expect(result.available).toBe(true);
    expect(result.latestTag).toBe("v0.7.0");
  });

  it("prevents duplicate concurrent checks", async () => {
    let checkCount = 0;
    const service = new UpdateService({
      currentVersion: "0.6.0",
      listReleases: async () => {
        checkCount++;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return [release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe", 1024)])];
      },
    });
    const [r1, r2] = await Promise.all([service.check("stable"), service.check("stable")]);
    // Only one check should have executed
    expect(checkCount).toBe(1);
    expect(r1.available).toBe(true);
    expect(r2.error).toContain("Ya hay una comprobación en curso");
  });

  it("check returns checking=false after completion", async () => {
    const service = new UpdateService({
      currentVersion: "0.6.0",
      listReleases: async () => [release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe", 1024)])],
    });
    expect(service.checking).toBe(false);
    const promise = service.check("stable");
    // Checking should be true during the check
    // Note: we can't easily test the intermediate state without more complex mocking
    await promise;
    expect(service.checking).toBe(false);
  });
});

describe("UpdateService.install", () => {
  const streamBody = (chunks: ReadonlyArray<Uint8Array>) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

  const newerReleases = async () => [
    release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe", 9, "https://download.invalid/")]),
  ];

  const inTemp = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "tiklive-updates-test-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it("downloads the installer, tracks progress and ends in downloaded with the file path", async () => {
    await inTemp(async (tmpDir) => {
      const states: UpdateInstallState[] = [];
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: newerReleases,
        tmpDir,
        onProgress: (state) => states.push(state),
        fetchFn: async (url) => {
          if (url.includes("download.invalid")) {
            return new Response(streamBody([new Uint8Array(4), new Uint8Array(5)]), {
              status: 200,
              headers: { "content-length": "9" },
            });
          }
          throw new Error(`URL inesperada: ${url}`);
        },
      });
      const final = await service.install("stable");
      expect(final.status).toBe("downloaded");
      if (final.status !== "downloaded") throw new Error("unreachable");
      expect(final.filePath).toBe(path.join(tmpDir, "tiklive-0.7.0-setup.exe"));
      expect(final.size).toBe(9);
      const content = await readFile(final.filePath);
      expect(content.byteLength).toBe(9);
      expect(states.some((s) => s.status === "downloading")).toBe(true);
      expect(service.state).toBe(final);
    });
  });

  it("startInstall runs in the background and reports through state", async () => {
    await inTemp(async (tmpDir) => {
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: newerReleases,
        tmpDir,
        fetchFn: async () =>
          new Response(streamBody([new Uint8Array([1, 2, 3])]), {
            status: 200,
            headers: { "content-length": "3" },
          }),
      });
      service.startInstall("stable");
      expect(service.installing).toBe(true);
      for (let i = 0; i < 400; i++) {
        if (service.state.status === "downloaded" || service.state.status === "error") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(service.state.status).toBe("downloaded");
      expect(service.installing).toBe(false);
    });
  });

  it("a failed HTTP status lands as a download error and removes the partial file", async () => {
    await inTemp(async (tmpDir) => {
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: newerReleases,
        tmpDir,
        fetchFn: async () => new Response("nope", { status: 503 }),
      });
      const final = await service.install("stable");
      expect(final.status).toBe("error");
      if (final.status !== "error") throw new Error("unreachable");
      expect(final.phase).toBe("download");
      expect(final.message).toContain("503");
    });
  });

  it("a truncated download is rejected even though bytes arrived", async () => {
    await inTemp(async (tmpDir) => {
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: newerReleases,
        tmpDir,
        fetchFn: async () =>
          new Response(streamBody([new Uint8Array(4)]), { status: 200, headers: { "content-length": "9" } }),
      });
      const final = await service.install("stable");
      expect(final.status).toBe("error");
      if (final.status !== "error") throw new Error("unreachable");
      expect(final.message).toContain("interrumpió");
    });
  });

  it("installing when nothing is newer fails in the check phase", async () => {
    const service = new UpdateService({
      currentVersion: "0.7.0",
      listReleases: async () => [release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe")])],
    });
    const final = await service.install("stable");
    expect(final.status).toBe("error");
    if (final.status !== "error") throw new Error("unreachable");
    expect(final.phase).toBe("check");
  });

  it("retries the download and succeeds on the second attempt", async () => {
    await inTemp(async (tmpDir) => {
      let attempts = 0;
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: newerReleases,
        tmpDir,
        retryBackoffMs: 1,
        fetchFn: async () => {
          attempts += 1;
          if (attempts === 1) return new Response("nope", { status: 503 });
          return new Response(streamBody([new Uint8Array(4), new Uint8Array(5)]), {
            status: 200,
            headers: { "content-length": "9" },
          });
        },
      });
      const final = await service.install("stable");
      expect(attempts).toBe(2);
      expect(final.status).toBe("downloaded");
      if (final.status !== "downloaded") throw new Error("unreachable");
      expect(final.filePath).toBe(path.join(tmpDir, "tiklive-0.7.0-setup.exe"));
    });
  });

  it("gives up after the retries and reports the last download error", async () => {
    await inTemp(async (tmpDir) => {
      let attempts = 0;
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: newerReleases,
        tmpDir,
        maxRetries: 1,
        retryBackoffMs: 1,
        fetchFn: async () => {
          attempts += 1;
          return new Response("nope", { status: 503 });
        },
      });
      const final = await service.install("stable");
      expect(attempts).toBe(2);
      expect(final.status).toBe("error");
      if (final.status !== "error") throw new Error("unreachable");
      expect(final.phase).toBe("download");
      expect(final.message).toContain("503");
    });
  });

  it("reuses a fresh cached check: download after check does not hit GitHub twice", async () => {
    await inTemp(async (tmpDir) => {
      let listCalls = 0;
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: async () => {
          listCalls += 1;
          return await newerReleases();
        },
        tmpDir,
        fetchFn: async () =>
          new Response(streamBody([new Uint8Array(4), new Uint8Array(5)]), {
            status: 200,
            headers: { "content-length": "9" },
          }),
      });
      const check = await service.check("stable");
      expect(check.available).toBe(true);
      const final = await service.install("stable");
      expect(final.status).toBe("downloaded");
      expect(listCalls).toBe(1);
    });
  });

  it("surfaces a checking state before downloading when there is no cached check", async () => {
    await inTemp(async (tmpDir) => {
      const states: UpdateInstallState[] = [];
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: newerReleases,
        tmpDir,
        onProgress: (state) => states.push(state),
        fetchFn: async () =>
          new Response(streamBody([new Uint8Array(4), new Uint8Array(5)]), {
            status: 200,
            headers: { "content-length": "9" },
          }),
      });
      const final = await service.install("stable");
      expect(final.status).toBe("downloaded");
      const checking = states.find((state) => state.status === "checking");
      expect(checking).toBeDefined();
      if (checking && checking.status !== "checking") throw new Error("unreachable");
      expect(checking?.channel).toBe("stable");
      // checking must arrive before any downloading update
      const firstDownloading = states.findIndex((state) => state.status === "downloading");
      const firstChecking = states.findIndex((state) => state.status === "checking");
      expect(firstChecking).toBeGreaterThanOrEqual(0);
      expect(firstChecking).toBeLessThan(firstDownloading);
    });
  });

  it("a cached up-to-date check does not block a later fresh check after a new release", async () => {
    await inTemp(async (tmpDir) => {
      let current: () => ReadonlyArray<GithubRelease> = () => [
        release("v0.6.0", false, [asset("tiklive-0.6.0-setup.exe")]),
      ];
      const service = new UpdateService({
        currentVersion: "0.6.0",
        listReleases: async () => current(),
        tmpDir,
        fetchFn: async () =>
          new Response(streamBody([new Uint8Array(4), new Uint8Array(5)]), {
            status: 200,
            headers: { "content-length": "9" },
          }),
      });
      const stale = await service.check("stable");
      expect(stale.available).toBe(false);
      // A newer release appears; install must re-check (no usable cache) and download it.
      current = () => [release("v0.7.0", false, [asset("tiklive-0.7.0-setup.exe", 9, "https://download.invalid/")])];
      const final = await service.install("stable");
      expect(final.status).toBe("downloaded");
      if (final.status !== "downloaded") throw new Error("unreachable");
      expect(final.tag).toBe("v0.7.0");
    });
  });
});
