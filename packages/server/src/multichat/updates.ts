/**
 * In-app updater (Configuración → Actualizaciones).
 *
 * Queries the GitHub Releases of `vxnez/tiklive-multichat`, filters them by channel
 * (`stable` = official `v*` releases, `canary` = `canary-*` pre-releases) and downloads
 * the Windows installer into the system temp folder with progress reporting. The server
 * never runs the installer: the Tauri shell does, via the `install_update_package`
 * command exposed to the dashboard. Plain async code (no Effect) so it stays unit-testable;
 * http.ts wraps it. See docs/PROTOCOL.md.
 */
import type { UpdateChannel } from "@tiklive/contracts";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const UPDATE_REPO = "vxnez/tiklive-multichat";
const RELEASES_API = `https://api.github.com/repos/${UPDATE_REPO}/releases`;
const CANARY_TAG = /^canary-\d{8}-\d{4}$/;
/** Cap for the JSON body of the release list (GitHub returns megabytes of notes+assets). */
const MAX_RELEASES_BYTES = 8 * 1024 * 1024;
/**
 * How long a successful check stays valid for an install. Without it, pressing
 * "Descargar" right after "Buscar actualizaciones" hits GitHub twice and the second
 * request can rate-limit or fail, surfacing a false error in the middle of a download.
 */
export const CHECK_CACHE_TTL_MS = 10 * 60_000;

/** Minimal shape of a GitHub release we read. */
export interface GithubReleaseAsset {
  readonly name: string;
  readonly size: number;
  readonly browser_download_url: string;
}

export interface GithubRelease {
  readonly tag_name: string;
  readonly name?: string | null;
  readonly prerelease: boolean;
  readonly published_at?: string | null;
  readonly body?: string | null;
  readonly assets?: ReadonlyArray<GithubReleaseAsset>;
}

export interface UpdateCheckResult {
  readonly available: boolean;
  readonly channel: UpdateChannel;
  readonly currentVersion: string;
  readonly latestTag?: string;
  readonly latestTitle?: string;
  readonly publishedAt?: string;
  readonly notes?: string;
  readonly assetName?: string;
  readonly assetSize?: number;
  readonly downloadUrl?: string;
  /** Where the release list came from: the public API or the local `gh` CLI. */
  readonly source?: "github" | "gh";
  /** Present when the check could not complete (network down, private repo without gh...). */
  readonly error?: string;
}

export type UpdateInstallState =
  | { readonly status: "idle" }
  /** Set while an install is (re)validating the newest release before it downloads. */
  | { readonly status: "checking"; readonly channel: UpdateChannel }
  | {
      readonly status: "downloading";
      readonly tag: string;
      readonly assetName: string;
      readonly receivedBytes: number;
      readonly totalBytes: number;
      readonly percent: number;
    }
  | {
      readonly status: "downloaded";
      readonly tag: string;
      readonly assetName: string;
      readonly filePath: string;
      readonly size: number;
    }
  | { readonly status: "error"; readonly phase: "check" | "download"; readonly message: string };

/** Injectable seams so tests never touch the network or the filesystem. */
export interface UpdateServiceDeps {
  readonly currentVersion: string;
  readonly fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly listReleases?: () => Promise<ReadonlyArray<GithubRelease>>;
  /** Override for the `gh api` fallback (tests must not spawn the real CLI). */
  readonly runGh?: () => Promise<ReadonlyArray<GithubRelease>>;
  readonly tmpDir?: string;
  readonly onProgress?: (state: UpdateInstallState) => void;
  /** Timeout in ms for GitHub API calls (default: 10000). */
  readonly apiTimeoutMs?: number;
  /** Maximum number of retry attempts for transient failures (default: 1). */
  readonly maxRetries?: number;
  /** Base backoff in ms between retries (default: 400). */
  readonly retryBackoffMs?: number;
}

/** Strips a leading `v` so `v0.6.0` and `0.6.0` compare equal. */
export const stripV = (tag: string): string => tag.replace(/^v/i, "").trim();

/** Parses the leading `major.minor.patch` of a version string, or null when it has none. */
export const parseSemver = (value: string): readonly [number, number, number] | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(stripV(value));
  if (!match) return null;
  const [major, minor, patch] = match.slice(1);
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return [Number(major), Number(minor), Number(patch)] as const;
};

/** -1 when a < b, 0 when equal (ignoring any suffix), 1 when a > b. Unparseable parts sort by text. */
export const compareVersions = (a: string, b: string): number => {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) {
    for (let i = 0; i < 3; i++) {
      const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    }
    return 0;
  }
  const sa = stripV(a);
  const sb = stripV(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
};

/**
 * Whether `latestTag` is an update over the running `currentVersion` on `channel`.
 * Stable channels need a strictly greater semver. Canary tags are timestamps: a canary
 * tag is newer when it sorts after the running canary tag; over a stable build any
 * canary pre-release counts as newer.
 */
export const isNewerTag = (latestTag: string, currentVersion: string, channel: UpdateChannel): boolean => {
  const latest = stripV(latestTag);
  const current = stripV(currentVersion);
  if (channel === "canary") {
    if (!CANARY_TAG.test(latest)) return compareVersions(latest, current) > 0;
    if (CANARY_TAG.test(current)) return latest > current;
    return true;
  }
  return compareVersions(latest, current) > 0;
};

/** Picks the newest release the channel follows. GitHub orders the list newest-first. */
export const selectRelease = (
  releases: ReadonlyArray<GithubRelease>,
  channel: UpdateChannel,
): GithubRelease | undefined => {
  for (const release of releases) {
    const tag = stripV(release.tag_name);
    if (channel === "stable") {
      if (!release.prerelease && /^\d+\.\d+\.\d+/.test(tag)) return release;
    } else if (release.prerelease && (CANARY_TAG.test(tag) || tag.startsWith("canary"))) {
      return release;
    }
  }
  return undefined;
};

/** The asset to run: NSIS `*-setup.exe` preferred (silent `/S`), `*.msi` as fallback. */
export const pickInstaller = (release: GithubRelease): GithubReleaseAsset | undefined => {
  const assets = release.assets ?? [];
  return (
    assets.find((asset) => asset.name.toLowerCase().endsWith("-setup.exe")) ??
    assets.find((asset) => asset.name.toLowerCase().endsWith(".msi")) ??
    assets.find((asset) => asset.name.toLowerCase().endsWith(".exe"))
  );
};

/** Runs the GitHub CLI (`gh api`) and parses the release array. Rejects when gh is missing. */
const ghListReleases = (): Promise<ReadonlyArray<GithubRelease>> =>
  new Promise((resolve, reject) => {
    execFile(
      "gh",
      ["api", `repos/${UPDATE_REPO}/releases`, "--jq", "."],
      { maxBuffer: MAX_RELEASES_BYTES, windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(new Error(`gh api failed: ${error.message}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as unknown;
          if (!Array.isArray(parsed)) reject(new Error("gh api returned an unexpected payload"));
          else resolve(parsed as ReadonlyArray<GithubRelease>);
        } catch {
          reject(new Error("gh api returned invalid JSON"));
        }
      },
    );
  });

const defaultFetch = (url: string, init?: RequestInit): Promise<Response> =>
  fetch(url, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "tiklive-desktop-updater",
      ...init?.headers,
    },
  });

const releasesFromResponse = async (response: Response): Promise<ReadonlyArray<GithubRelease>> => {
  const text = await response.text();
  if (text.length > MAX_RELEASES_BYTES) throw new Error("Release list too large");
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed)) throw new Error("GitHub returned an unexpected payload");
  return parsed as ReadonlyArray<GithubRelease>;
};

/**
 * Checks GitHub and downloads installers. One instance lives in http.ts; its `state`
 * is polled by the dashboard while a download runs.
 */
export class UpdateService {
  #deps: UpdateServiceDeps;
  #state: UpdateInstallState = { status: "idle" };
  #busy = false;
  #checking = false;
  /** Last successful check, reused by install() while it is fresh (see CHECK_CACHE_TTL_MS). */
  #lastCheck: { readonly channel: UpdateChannel; readonly result: UpdateCheckResult; readonly at: number } | null =
    null;

  constructor(deps: UpdateServiceDeps) {
    this.#deps = {
      apiTimeoutMs: 10000,
      maxRetries: 1,
      retryBackoffMs: 400,
      ...deps,
    };
  }

  get state(): UpdateInstallState {
    return this.#state;
  }

  get installing(): boolean {
    return this.#busy;
  }

  get checking(): boolean {
    return this.#checking;
  }

  #setState(state: UpdateInstallState): void {
    this.#state = state;
    this.#deps.onProgress?.(state);
  }

  /** Newest-first releases: the API first, `gh` as fallback for private repos or rate limits. */
  async listReleases(): Promise<{ releases: ReadonlyArray<GithubRelease>; source: "github" | "gh" }> {
    const runGh = this.#deps.runGh ?? ghListReleases;
    if (this.#deps.listReleases) return { releases: await this.#deps.listReleases(), source: "github" };
    const fetchFn = this.#deps.fetchFn ?? defaultFetch;
    const timeoutMs = this.#deps.apiTimeoutMs ?? 10000;
    const maxRetries = this.#deps.maxRetries ?? 1;
    const backoffMs = this.#deps.retryBackoffMs ?? 400;

    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        const response = await fetchFn(RELEASES_API, {
          cache: "no-store",
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        // 401/403/404 usually means the repo is private or rate-limited: fall back to gh.
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          return { releases: await runGh(), source: "gh" };
        }
        if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
        return { releases: await releasesFromResponse(response), source: "github" };
      } catch (networkError) {
        lastError = networkError instanceof Error ? networkError : new Error(String(networkError));
        // On the last attempt, don't wait before falling back or throwing
        if (attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, backoffMs * (attempt + 1)));
        }
      }
    }
    // All retries exhausted, try gh fallback
    try {
      return { releases: await runGh(), source: "gh" };
    } catch {
      throw lastError ?? new Error("Failed to fetch releases after retries");
    }
  }

  /** Compares the newest release of `channel` with the running version. Never throws. */
  async check(channel: UpdateChannel): Promise<UpdateCheckResult> {
    // Prevent duplicate concurrent checks
    if (this.#checking) {
      return {
        available: false,
        channel,
        currentVersion: this.#deps.currentVersion,
        error: "Ya hay una comprobación en curso. Espere a que termine.",
      };
    }
    this.#checking = true;
    try {
      const currentVersion = this.#deps.currentVersion;
      const { releases, source } = await this.listReleases();
      const release = selectRelease(releases, channel);
      if (!release) {
        return {
          available: false,
          channel,
          currentVersion,
          source,
          error: `No hay versiones publicadas en el canal ${channel}.`,
        };
      }
      const asset = pickInstaller(release);
      const available = isNewerTag(release.tag_name, currentVersion, channel) && asset !== undefined;
      const result: UpdateCheckResult = {
        available,
        channel,
        currentVersion,
        latestTag: release.tag_name,
        latestTitle: release.name ?? release.tag_name,
        source,
        ...(release.published_at ? { publishedAt: release.published_at } : {}),
        ...(release.body ? { notes: release.body } : {}),
        ...(asset
          ? { assetName: asset.name, assetSize: asset.size, downloadUrl: asset.browser_download_url }
          : { error: "El release no incluye un instalador de Windows." }),
      };
      // Cache an actionable result so a download started right after this check does not
      // query GitHub a second time (see #resolveCheck).
      if (available && asset) this.#lastCheck = { channel, result, at: Date.now() };
      return result;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return {
        available: false,
        channel,
        currentVersion: this.#deps.currentVersion,
        error: `No se pudo consultar GitHub: ${message}`,
      };
    } finally {
      this.#checking = false;
    }
  }

  /**
   * Fire-and-forget download of the channel's installer into the temp dir. Progress and
   * the final path are read through `state`. A second call while busy is ignored.
   */
  startInstall(channel: UpdateChannel): void {
    if (this.#busy) return;
    this.#busy = true;
    void this.install(channel).finally(() => {
      this.#busy = false;
    });
  }

  /**
   * The check an install should trust. A fresh cached result avoids a second GitHub request
   * right after "Buscar actualizaciones" (rate limits there surfaced as false download errors);
   * otherwise the state moves to "checking" so the dashboard shows real progress instead of
   * reading "idle" as a failure while the network check is still running.
   */
  async #resolveCheck(channel: UpdateChannel): Promise<UpdateCheckResult> {
    const cached = this.#lastCheck;
    if (
      cached &&
      cached.channel === channel &&
      cached.result.available &&
      cached.result.downloadUrl &&
      Date.now() - cached.at <= CHECK_CACHE_TTL_MS
    ) {
      return cached.result;
    }
    this.#setState({ status: "checking", channel });
    return this.check(channel);
  }

  /** Downloads the installer, updating `state` as it goes. Never throws: failures land in state. */
  async install(channel: UpdateChannel): Promise<UpdateInstallState> {
    const check = await this.#resolveCheck(channel);
    const tag = check.latestTag;
    const assetName = check.assetName;
    const downloadUrl = check.downloadUrl;
    if (!check.available || !downloadUrl || !tag || !assetName) {
      this.#setState({
        status: "error",
        phase: "check",
        message: check.error ?? "No hay actualización disponible.",
      });
      return this.#state;
    }
    if (!/^[\w.-]+$/.test(assetName)) {
      this.#setState({
        status: "error",
        phase: "download",
        message: "Nombre de archivo de instalador inválido.",
      });
      return this.#state;
    }
    const fetchFn = this.#deps.fetchFn ?? defaultFetch;
    const target = path.join(this.#deps.tmpDir ?? os.tmpdir(), assetName);
    const maxRetries = this.#deps.maxRetries ?? 1;
    const backoffMs = this.#deps.retryBackoffMs ?? 400;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const size = await this.#download(fetchFn, downloadUrl, target, {
          tag,
          assetName,
          ...(check.assetSize !== undefined ? { totalBytesHint: check.assetSize } : {}),
        });
        this.#setState({
          status: "downloaded",
          tag,
          assetName,
          filePath: target,
          size,
        });
        return this.#state;
      } catch (cause) {
        lastError = cause;
        try {
          await rm(target, { force: true });
        } catch {
          // Best effort cleanup of the partial download.
        }
        if (attempt < maxRetries) {
          this.#setState({
            status: "error",
            phase: "download",
            message: `Falló la descarga (intento ${attempt + 1}/${maxRetries + 1}), reintentando…`,
          });
          await new Promise((resolve) => setTimeout(resolve, backoffMs * (attempt + 1)));
          continue;
        }
      }
    }

    const message = lastError instanceof Error ? lastError.message : String(lastError);
    this.#setState({ status: "error", phase: "download", message });
    return this.#state;
  }

  /** Downloads the installer into `target`, reporting progress in the shared state. */
  async #download(
    fetchFn: typeof defaultFetch,
    downloadUrl: string,
    target: string,
    info: { readonly tag: string; readonly assetName: string; readonly totalBytesHint?: number },
  ): Promise<number> {
    const { tag, assetName } = info;
    const response = await fetchFn(downloadUrl, { cache: "no-store" });
    if (response.status !== 200) throw new Error(`GitHub respondió ${response.status} al descargar el instalador`);
    if (!response.body) throw new Error("La descarga llegó vacía");
    const headerTotal = Number(response.headers.get("content-length") ?? info.totalBytesHint ?? 0);
    const totalBytes = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : 0;
    let receivedBytes = 0;
    this.#setState({
      status: "downloading",
      tag,
      assetName,
      receivedBytes: 0,
      totalBytes,
      percent: 0,
    });
    const source = Readable.fromWeb(response.body as never);
    const tracked = async function* (): AsyncGenerator<Buffer> {
      for await (const chunk of source) {
        const buffer = chunk as Buffer;
        receivedBytes += buffer.byteLength;
        yield buffer;
      }
    };
    const progressTimer = setIntervalSafe(() => {
      const percent = totalBytes > 0 ? Math.min(100, (receivedBytes / totalBytes) * 100) : 0;
      this.#setState({ status: "downloading", tag, assetName, receivedBytes, totalBytes, percent });
    }, 1000);
    try {
      await pipeline(tracked(), createWriteStream(target));
    } finally {
      progressTimer();
    }
    if (receivedBytes <= 0) throw new Error("El instalador descargado está vacío");
    if (totalBytes > 0 && receivedBytes < totalBytes) throw new Error("La descarga se interrumpió antes de terminar");
    return receivedBytes;
  }
}

/** setInterval that returns a clear function; avoids timers in code paths tests do not await. */
function setIntervalSafe(callback: () => void, ms: number): () => void {
  const timer = setInterval(callback, ms);
  return () => clearInterval(timer);
}

/** Shared instance used by the HTTP routes (current version injected at startup). */
export const createUpdateService = (currentVersion: string): UpdateService =>
  new UpdateService({ currentVersion });
