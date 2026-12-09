/**
 * PiperTts: voice discovery, honest availability, input limits, and a real
 * synthesis with the bundled runtime when the vendor directory is present.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { layer, PiperTts, validateWavBytes } from "./PiperTts.ts";

const VENDOR_PIPER = fileURLToPath(new URL("../../vendor/piper/piper/", import.meta.url));
const VENDOR_VOICES = fileURLToPath(new URL("../../vendor/voices/", import.meta.url));

const tempDir = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "tiklive-tts-"))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
);

const voiceConfig = (dataset: string) =>
  JSON.stringify({
    dataset,
    audio: { sample_rate: 22050, quality: "high" },
    language: { code: "es_MX" },
  });

describe("PiperTts", () => {
  it("rejects empty, truncated and non-WAV output", () => {
    const header = new Uint8Array(44);
    header.set(new TextEncoder().encode("RIFF"), 0);
    header.set(new TextEncoder().encode("WAVE"), 8);
    expect(validateWavBytes(header)).toBe(header);

    expect(() => validateWavBytes(new Uint8Array(0))).toThrow(/empty or truncated/);
    expect(() => validateWavBytes(new Uint8Array(10))).toThrow(/empty or truncated/);
    const notWav = new Uint8Array(44);
    notWav.set(new TextEncoder().encode("ID3!"), 0);
    expect(() => validateWavBytes(notWav)).toThrow(/not a RIFF\/WAVE/);
  });

  it.effect("lists voices from every folder and prefers the first one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* tempDir;
        const first = join(root, "first");
        const second = join(root, "second");
        yield* Effect.promise(() => mkdir(first));
        yield* Effect.promise(() => mkdir(second));
        yield* Effect.promise(() => writeFile(join(first, "es_MX-claude-high.onnx"), ""));
        yield* Effect.promise(() =>
          writeFile(join(first, "es_MX-claude-high.onnx.json"), voiceConfig("claude")),
        );
        yield* Effect.promise(() => writeFile(join(second, "es_MX-claude-high.onnx"), ""));
        yield* Effect.promise(() =>
          writeFile(join(second, "es_MX-claude-high.onnx.json"), voiceConfig("other")),
        );
        // A model without its config is skipped, not half-listed.
        yield* Effect.promise(() => writeFile(join(first, "broken.onnx"), ""));

        const status = yield* PiperTts.pipe(
          Effect.flatMap((tts) => tts.status),
          Effect.provide(layer({ piperDir: join(root, "missing"), voicesDirs: [first, second] })),
        );

        expect(status.available).toBe(false);
        expect(status.error).toContain("not installed");
        expect(status.voices).toEqual([
          {
            id: "es_MX-claude-high",
            name: "claude",
            language: "es_MX",
            sampleRate: 22050,
            quality: "high",
          },
        ]);
      }),
    ),
  );

  it.effect("refuses empty text, long text and unknown voices before spawning", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* tempDir;
        const piperDir = join(root, "piper");
        const voicesDir = join(root, "voices");
        yield* Effect.promise(() => mkdir(piperDir));
        yield* Effect.promise(() => mkdir(join(piperDir, "espeak-ng-data")));
        yield* Effect.promise(() => mkdir(voicesDir));
        yield* Effect.promise(() => writeFile(join(piperDir, "piper.exe"), ""));
        yield* Effect.promise(() => writeFile(join(voicesDir, "voice.onnx"), ""));
        yield* Effect.promise(() =>
          writeFile(join(voicesDir, "voice.onnx.json"), voiceConfig("voice")),
        );

        const errors = yield* Effect.gen(function* () {
          const tts = yield* PiperTts;
          const empty = yield* Effect.flip(tts.synthesize("voice", "   ", 1));
          const long = yield* Effect.flip(tts.synthesize("voice", "x".repeat(601), 1));
          const unknown = yield* Effect.flip(tts.synthesize("missing", "hola", 1));
          return { empty, long, unknown };
        }).pipe(Effect.provide(layer({ piperDir, voicesDirs: [voicesDir] })));

        expect(errors.empty.reason).toBe("emptyText");
        expect(errors.long.reason).toBe("textTooLong");
        expect(errors.unknown.reason).toBe("unknownVoice");
      }),
    ),
  );

  it.effect(
    "synthesizes a real WAV when the bundled Piper runtime is present",
    () =>
      Effect.gen(function* () {
        if (!existsSync(join(VENDOR_PIPER, "piper.exe")) || !existsSync(VENDOR_VOICES)) return;
        const bytes = yield* PiperTts.pipe(
          Effect.flatMap((tts) => tts.synthesize("es_MX-claude-high", "Hola desde TikLive", 1)),
          Effect.provide(layer()),
        );
        expect(bytes.length).toBeGreaterThan(1000);
        expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
        expect(String.fromCharCode(...bytes.slice(8, 12))).toBe("WAVE");
      }),
    // Real CPU-bound synthesis: on slower machines (and cold native runs) it needs
    // more than the default 5s. The service itself aborts at 30s.
    { timeout: 30_000 },
  );
});
