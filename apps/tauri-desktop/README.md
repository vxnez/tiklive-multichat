# tiklive-tauri-desktop

Tauri v2 shell for TikLive Multichat: a lightweight native window that supervises the Bun server as a
sidecar process, shows the dashboard, lives in the system tray and registers the soundboard's global
shortcuts natively (no keyboard focus required, no console window).

It replaced the Electron app (`apps/desktop`), which has since been removed from the repo.

## Run in development

```sh
bun install          # once, at the repo root (installs @tauri-apps/cli)
bun run tauri:dev    # from the repo root, or `bun run dev` here
```

The first compile downloads the Tauri crates and takes a few minutes; afterwards it is incremental.

In dev the sidecar is launched as `bun --conditions=@tiklive/source packages/server/src/bin.ts --static
examples/overlays`, so no packaging step is needed. The server listens on **127.0.0.1:8090** by default —
deliberately different from the CLI server's 8080 (`bun run dev`) so both can run side by side.

## Behavior

1. Spawns the server sidecar (resolved in this order: `TIKLIVE_SIDECAR` file → `tiklive-server[.exe]` next
   to the app executable, as installed by `bundle.externalBin` → the same name in the bundled resources or
   `resources/bin/` → `bun` + `packages/server/src/bin.ts` for development).
2. Polls `GET /api/health` (up to 30 s) before opening the window, then loads
   `http://127.0.0.1:<port>/multichat.html` in the webview.
3. Reads `GET /api/soundboard` and registers every pad shortcut (e.g. `Ctrl+Shift+1`, `Alt+F7`) as a native
   global shortcut; on press it POSTs `/api/soundboard/:id/play` without touching window focus. The list is
   refreshed every 10 s and from the tray's *Recargar atajos* item.
4. Single instance: a second launch focuses/reopens the main window instead of starting another server.
5. On exit (tray *Salir* or closing the app), global shortcuts are unregistered and the sidecar child process
   is killed — no orphaned Bun processes.

Server data lives in the platform app-data directory for `app.tiklive.desktop` (`%APPDATA%\app.tiklive.desktop`
on Windows), separate from the command-line server's `~/.tiklive` data.

## Build the installer

```sh
bun run tauri:sidecars      # cargo --release + bun build --compile, staged into
                            # src-tauri/binaries/ with the target-triple suffix Tauri
                            # requires (tiklive-server-x86_64-pc-windows-msvc.exe,
                            # tiklive-native-x86_64-pc-windows-msvc.exe)
bun run tauri:build         # NSIS + MSI bundles land in src-tauri/target/release/bundle/
```

`tauri:sidecars` runs `cargo build --release -p tiklive-native`, builds the client, embeds the dashboard
and overlays into the standalone server (`scripts/embed-assets.ts`) and copies both binaries into
`src-tauri/binaries/` (gitignored).

### Installed layout and resource resolution

`tauri.conf.json` declares `bundle.externalBin` (`binaries/tiklive-server`, `binaries/tiklive-native`)
and `bundle.resources` (`packages/server/vendor` → `vendor`). Tauri strips the target-triple suffix at
bundle time and installs, side by side with the app executable:

```
<install dir>/
├── TikLive Multichat.exe        (Tauri shell)
├── tiklive-server.exe           (standalone Bun server; overlays and /tiklive.js are embedded)
├── tiklive-native.exe           (Piper TTS + ZIP accelerator; nativeEngine.ts finds it as a sibling)
└── vendor/                      (piper/ runtime + voices/*.onnx; PiperTts.ts falls back to the
                                  executable directory when the repo-relative path is absent)
```

Because the overlays are baked into `tiklive-server.exe`, no `examples/overlays` resource is needed. The
`TIKLIVE_NATIVE_BIN`, `TIKLIVE_PIPER_DIR` and `TIKLIVE_VOICES_DIR` environment variables still override
those locations. The data directory is passed explicitly by the shell (`--data-dir`, `%APPDATA%` for
`app.tiklive.desktop`).

The shell opens two webviews: the dashboard (`main`) and a hidden `player` that loads
`/overlays/actions.html?app=1&visuals=0&obs=0`. The player is what turns rule TTS and sounds into audio;
keep it alive. WebView2 autoplay is enabled for every webview by adding
`--autoplay-policy=no-user-gesture-required` to `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, and background
timer/renderer throttling is disabled so the hidden player keeps playing.

Prerequisites on Windows: Rust with the MSVC toolchain (Build Tools for Visual Studio, "Desktop development
with C++") and the WebView2 runtime (bootstrapped by the installer).

## Environment variables

| Variable               | Default                          | Meaning                                        |
| ---------------------- | -------------------------------- | ---------------------------------------------- |
| `TIKLIVE_DESKTOP_PORT` | `8090`                           | Loopback port for the sidecar and window URL   |
| `TIKLIVE_SIDECAR`      | —                                | Path to a prebuilt server binary               |
| `TIKLIVE_BUN`          | `bun`                            | Bun executable used by the development fallback |
