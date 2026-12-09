# tiklive-native

Optional Rust accelerator for the tiklive server. It does two jobs well — the ones that hurt in TypeScript:

- **`tts`**: drives `piper.exe` as a child process with clean cancellation (Windows job objects, Unix process
  groups), so skipping or clearing the queue never leaves an orphan synthesizer running.
- **`zip-export` / `zip-import`**: standard ZIP packaging for backup files, with strict zip-slip validation and
  entry limits that mirror `packages/server/src/multichat/backup.ts`.

Everything else stays in TypeScript. The server works **without this binary**: `nativeEngine.ts` probes for it
once, and every call falls back to the pure-TS implementation when it is absent or fails to launch.

## Build and test

```sh
bun run native:build    # cargo build --release -p tiklive-native → target/release/
bun run native:test     # cargo test -p tiklive-native (unit + CLI integration)
```

The server picks up `target/release/tiklive-native[.exe]`, `target/debug/…` or
`packages/server/bin/…` automatically.

## CLI contract (JSON on stdout)

Exit codes: `0` success, `1` infrastructure error (the caller may silently fall back to TS),
`2` data error (must be surfaced to the user).

```sh
tiklive-native tts --piper piper.exe --model voice.onnx --config voice.onnx.json \
  --espeak-data espeak-ng-data --length-scale 1.000 --output out.wav < text.txt
tiklive-native zip-export --bundle backup.tlnb --output backup.zip
tiklive-native zip-import --input backup.zip --bundle out.tlnb [--max-entries N] [--max-bytes N]
```

Success prints `{"ok":true,...}`; failures print `{"ok":false,"error":"..."}` with the same Spanish
validation messages the TS codec produces. `--text-file` is accepted by `tts` as an alternative to stdin.

## TLNB bundle format

The `--bundle` files are a tiny container the two sides exchange (implemented identically in
`bundle.rs` and `nativeEngine.ts`): `"TLNB" | u32 version(1) | u32 count | per entry: u32 nameLen, UTF-8
name, u64 dataLen, data` — all integers little-endian.

## Server-side environment variables

| Variable                  | Meaning                                               |
| ------------------------- | ----------------------------------------------------- |
| `TIKLIVE_NATIVE_BIN`      | Explicit path to the binary                           |
| `TIKLIVE_NATIVE_DISABLED` | `1`/`true` forces the pure-TypeScript implementations |
