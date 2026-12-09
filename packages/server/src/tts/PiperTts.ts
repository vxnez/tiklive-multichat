/**
 * Local text-to-speech with Piper.
 *
 * Voices are Piper models: an `.onnx` file with its `.onnx.json` config next to it.
 * Synthesis runs the bundled `piper.exe`, writes a temporary WAV and returns its bytes.
 * Nothing leaves the machine. When the Piper runtime or a voice is missing, the service
 * reports it instead of pretending to speak.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeUnavailableError, nativeBinaryPath, nativeErrorFrom, runNative } from "../native/nativeEngine.ts";

/** Longer texts are refused: a live overlay should never read a wall of text. */
export const MAX_TTS_TEXT = 600;
const MAX_ERROR_LENGTH = 4000;
const DEFAULT_TIMEOUT_MS = 30_000;
const VOICE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.onnx$/;
const VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Source lives in src/tts; the bundle lives in dist. In both cases the vendor folder
// sits at the package root, next to src/ or dist/. Packaged installs (`bun build
// --compile`) have no meaningful module path: Tauri's `bundle.resources` copies the
// vendor folder next to the server executable, so fall back to that when the module
// one is absent. In dev `process.execPath` is bun itself and never matches.
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = basename(MODULE_DIR) === "tts" ? join(MODULE_DIR, "..", "..") : join(MODULE_DIR, "..");
const EXEC_DIR = dirname(process.execPath);
const vendorDir = (...segments: ReadonlyArray<string>): string => {
  const moduleDir = join(PACKAGE_ROOT, "vendor", ...segments);
  if (existsSync(moduleDir)) return moduleDir;
  const exeDir = join(EXEC_DIR, "vendor", ...segments);
  return existsSync(exeDir) ? exeDir : moduleDir;
};
const DEFAULT_PIPER_DIR = vendorDir("piper", "piper");
const DEFAULT_VOICES_DIR = vendorDir("voices");

/** A TTS request was refused or Piper failed. `message` is safe to show the user. */
export class TtsError extends Schema.TaggedError<TtsError>()("TtsError", {
  reason: Schema.Literals([
    "disabled",
    "unknownVoice",
    "textTooLong",
    "emptyText",
    "timeout",
    "failed",
  ]),
  message: Schema.String,
}) {}

export interface PiperVoice {
  readonly id: string;
  readonly name: string;
  readonly language: string;
  readonly sampleRate: number;
  readonly quality: string;
}

export interface PiperStatus {
  readonly available: boolean;
  readonly voices: ReadonlyArray<PiperVoice>;
  readonly error?: string;
}

export interface PiperOptions {
  /** Folder with `piper.exe` and `espeak-ng-data`. */
  readonly piperDir?: string;
  /** Folders scanned for `.onnx` voices, in priority order. */
  readonly voicesDirs?: ReadonlyArray<string>;
  readonly timeoutMs?: number;
}

interface LocatedVoice extends PiperVoice {
  readonly modelPath: string;
  readonly configPath: string;
}

interface VoiceConfig {
  readonly dataset?: string;
  readonly language?: string;
  readonly sampleRate?: number;
  readonly quality?: string;
}

const ttsError = (reason: TtsError["reason"], message: string) => new TtsError({ reason, message });

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const ascii = (bytes: Uint8Array, start: number, end: number): string => {
  let text = "";
  for (let index = start; index < end; index += 1) text += String.fromCharCode(bytes[index] ?? 0);
  return text;
};

/**
 * A WAV file starts with a 44-byte RIFF/WAVE header. Piper can exit with code 0 and still
 * write nothing (for example when its model or espeak data is broken), so callers must
 * treat a missing, empty or non-WAV file as a failure instead of a silent success.
 */
export const validateWavBytes = (bytes: Uint8Array): Uint8Array => {
  if (bytes.length < 44) {
    throw new Error(`Piper produced an empty or truncated WAV (${bytes.length} bytes)`);
  }
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WAVE") {
    throw new Error("Piper output is not a RIFF/WAVE file");
  }
  return bytes;
};

const stderrHint = (stderr: string): string => {
  const trimmed = stderr.trim();
  return trimmed ? ` Piper said: ${trimmed.slice(0, MAX_ERROR_LENGTH)}` : "";
};

/** Reads Piper's output file and refuses empty or malformed audio. */
const readWavOutput = async (outputPath: string, stderr: string): Promise<Uint8Array> => {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(outputPath));
  } catch (cause) {
    throw new Error(
      `Piper exited successfully but wrote no audio file (${describe(cause)}).${stderrHint(stderr)}`,
    );
  }
  try {
    return validateWavBytes(bytes);
  } catch (cause) {
    throw new Error(`${describe(cause)}.${stderrHint(stderr)}`);
  }
};

const readVoiceConfig = async (configPath: string): Promise<VoiceConfig> => {
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const root = parsed as Record<string, unknown>;
    const audio =
      typeof root.audio === "object" && root.audio !== null
        ? (root.audio as Record<string, unknown>)
        : {};
    const language =
      typeof root.language === "object" && root.language !== null
        ? (root.language as Record<string, unknown>)
        : {};
    return {
      ...(typeof root.dataset === "string" ? { dataset: root.dataset } : {}),
      ...(typeof language.code === "string" ? { language: language.code } : {}),
      ...(typeof audio.sample_rate === "number" ? { sampleRate: audio.sample_rate } : {}),
      ...(typeof audio.quality === "string" ? { quality: audio.quality } : {}),
    };
  } catch {
    return {};
  }
};

/** Every voice in `dirs`, first folder wins for duplicate ids. Missing folders are skipped. */
const scanVoices = async (dirs: ReadonlyArray<string>): Promise<ReadonlyArray<LocatedVoice>> => {
  const found = new Map<string, LocatedVoice>();
  for (const dir of dirs) {
    let entries: ReadonlyArray<string>;
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!VOICE_FILE.test(entry)) continue;
      const id = basename(entry, ".onnx");
      if (found.has(id)) continue;
      const modelPath = join(dir, entry);
      const configPath = `${modelPath}.json`;
      if (!existsSync(configPath)) continue;
      const config = await readVoiceConfig(configPath);
      found.set(id, {
        id,
        name: config.dataset ?? id,
        language: config.language ?? "unknown",
        sampleRate: config.sampleRate ?? 22050,
        quality: config.quality ?? "unknown",
        modelPath,
        configPath,
      });
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
};

/**
 * Runs Piper for one text. The effect's interrupt signal kills the process, so a timeout
 * or a cancelled HTTP request can't leave an orphan behind.
 */
const runPiper = (
  binary: string,
  args: ReadonlyArray<string>,
  text: string,
  outputPath: string,
  signal: AbortSignal,
): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let settled = false;
    let stderr = "";

    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      finish();
    };

    const abort = () => {
      child.kill();
      settle(() => reject(new Error("Piper was cancelled")));
    };

    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < MAX_ERROR_LENGTH) stderr += chunk;
    });
    child.on("error", (cause) => settle(() => reject(cause)));
    child.on("close", (code) => {
      if (code !== 0) {
        settle(() => reject(new Error(stderr.trim() || `Piper exited with code ${code}`)));
        return;
      }
      void readWavOutput(outputPath, stderr).then(
        (bytes) => settle(() => resolve(bytes)),
        (cause) => settle(() => reject(cause)),
      );
    });

    child.stdin?.end(`${text}\n`);
  });

/**
 * Same synthesis through the optional Rust engine (`crates/tiklive-native tts`). The native
 * process supervises Piper with a job object / process group, so aborting the Effect kills
 * the whole tree. Falls back to plain `runPiper` when the binary cannot be launched.
 */
const runPiperNative = async (
  binary: string,
  located: { readonly modelPath: string; readonly configPath: string },
  espeakData: string,
  lengthScale: number,
  outputPath: string,
  text: string,
  signal: AbortSignal,
): Promise<Uint8Array> => {
  let result: Awaited<ReturnType<typeof runNative>>;
  try {
    result = await runNative(
      [
        "tts",
        "--piper",
        binary,
        "--model",
        located.modelPath,
        "--config",
        located.configPath,
        "--espeak-data",
        espeakData,
        "--length-scale",
        lengthScale.toFixed(3),
        "--output",
        outputPath,
      ],
      { stdin: new TextEncoder().encode(`${text}\n`), signal },
    );
  } catch (cause) {
    // Keep PiperTts' cancellation contract identical on both paths.
    if (signal.aborted) throw new Error("Piper was cancelled");
    throw cause;
  }
  if (signal.aborted) throw new Error("Piper was cancelled");
  if (result.code !== 0) {
    throw new Error(nativeErrorFrom(result, `Piper exited with code ${result.code}`));
  }
  const stderr = result.stderr;
  return readWavOutput(outputPath, stderr);
};

const make = (options: PiperOptions) => {
  const piperDir =
    options.piperDir ?? process.env.TIKLIVE_PIPER_DIR?.trim() ?? DEFAULT_PIPER_DIR;
  const voicesDirs =
    options.voicesDirs ??
    (process.env.TIKLIVE_VOICES_DIR?.trim()
      ? [process.env.TIKLIVE_VOICES_DIR.trim()]
      : [DEFAULT_VOICES_DIR]);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const binary = join(piperDir, process.platform === "win32" ? "piper.exe" : "piper");
  const espeakData = join(piperDir, "espeak-ng-data");

  const available = () => existsSync(binary) && existsSync(espeakData);

  const status = Effect.promise(async (): Promise<PiperStatus> => {
    const voices = (await scanVoices(voicesDirs)).map(
      ({ id, name, language, sampleRate, quality }) => ({
        id,
        name,
        language,
        sampleRate,
        quality,
      }),
    );
    return available()
      ? { available: true, voices }
      : {
          available: false,
          voices,
          error: `Piper TTS is not installed at ${piperDir}`,
        };
  });

  const synthesize = (voiceId: string, text: string, lengthScale: number) =>
    Effect.gen(function* () {
      if (!available()) {
        return yield* Effect.fail(
          ttsError(
            "disabled",
            "Piper TTS is not installed. Add the Piper runtime to the app's piper folder.",
          ),
        );
      }
      if (!VOICE_ID.test(voiceId)) {
        return yield* Effect.fail(ttsError("unknownVoice", "That voice name is not valid."));
      }
      const clean = text
        .replace(/\p{Cc}/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!clean) return yield* Effect.fail(ttsError("emptyText", "There is no text to speak."));
      if ([...clean].length > MAX_TTS_TEXT) {
        return yield* Effect.fail(
          ttsError("textTooLong", `Text is over ${MAX_TTS_TEXT} characters.`),
        );
      }

      const located = (yield* Effect.promise(() => scanVoices(voicesDirs))).find(
        (voice) => voice.id === voiceId,
      );
      if (!located) {
        return yield* Effect.fail(ttsError("unknownVoice", `Voice "${voiceId}" was not found.`));
      }

      const outputPath = join(tmpdir(), `tiklive-tts-${randomUUID()}.wav`);
      const args = [
        "--model",
        located.modelPath,
        "--config",
        located.configPath,
        "--output_file",
        outputPath,
        "--espeak_data",
        espeakData,
        "--length_scale",
        Math.min(2, Math.max(0.5, lengthScale)).toFixed(3),
        "--quiet",
      ];

      return yield* Effect.tryPromise({
        try: async (signal) => {
          try {
            const native = nativeBinaryPath();
            if (native) {
              try {
                return await runPiperNative(
                  binary,
                  located,
                  espeakData,
                  Math.min(2, Math.max(0.5, lengthScale)),
                  outputPath,
                  clean,
                  signal,
                );
              } catch (cause) {
                if (!(cause instanceof NativeUnavailableError)) throw cause;
              }
            }
            return await runPiper(binary, args, clean, outputPath, signal);
          } finally {
            await rm(outputPath, { force: true }).catch(() => undefined);
          }
        },
        catch: (cause) =>
          cause instanceof TtsError ? cause : ttsError("failed", describe(cause)),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.fail(ttsError("timeout", "Piper took too long to generate the audio.")),
        }),
      );
    });

  return { status, synthesize };
};

/** Uses the vendored Piper runtime and voices unless paths are given. */
export const layer = (options: PiperOptions = {}): Layer.Layer<PiperTts> =>
  Layer.succeed(PiperTts)(make(options));

export class PiperTts extends Context.Service<
  PiperTts,
  {
    /** Available runtime and the voices found on disk. */
    readonly status: Effect.Effect<PiperStatus>;
    /** Synthesizes text to WAV bytes with one voice. `lengthScale` follows Piper's scale. */
    readonly synthesize: (
      voiceId: string,
      text: string,
      lengthScale: number,
    ) => Effect.Effect<Uint8Array, TtsError>;
  }
>()("@tiklive/server/PiperTts") {}
