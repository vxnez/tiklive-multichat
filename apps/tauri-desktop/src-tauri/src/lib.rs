// Rust shell: the server sidecar lifecycle, the tray and the global soundboard
// shortcuts. Everything user-facing lives in the dashboard the sidecar serves
// (http://127.0.0.1:<port>/multichat.html); this process only supervises it.

mod audio;
mod localhttp;
mod server;
mod shortcuts;
mod updates;

use std::sync::Mutex;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};

/// Desktop default port. 8090 keeps the sidecar clear of the CLI server's 8080
/// (set TIKLIVE_DESKTOP_PORT to change).
pub const DEFAULT_PORT: u16 = 8090;

pub struct DesktopState {
    pub port: u16,
    /// The running server sidecar, if it started. Killed on every exit path.
    pub child: Mutex<Option<std::process::Child>>,
    /// Parsed accelerator → soundboard pad id, rebuilt on every refresh.
    pub pads: Mutex<Vec<(Shortcut, String)>>,
}

pub fn run() {
    configure_webview2_audio();

    let port = std::env::var("TIKLIVE_DESKTOP_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);

    let state = DesktopState {
        port,
        child: Mutex::new(None),
        pads: Mutex::new(Vec::new()),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let pad_id = app
                        .state::<DesktopState>()
                        .pads
                        .lock()
                        .ok()
                        .and_then(|pads| {
                            pads.iter()
                                .find(|(registered, _)| registered == shortcut)
                                .map(|(_, id)| id.clone())
                        });
                    let Some(pad_id) = pad_id else { return };
                    let port = app.state::<DesktopState>().port;
                    // The POST is instant (the server broadcasts over WebSocket), but keep
                    // the event loop free even if the local server is momentarily busy.
                    std::thread::spawn(move || {
                        let _ = localhttp::play_pad(port, &pad_id);
                    });
                })
                .build(),
        )
        .manage(state)
        .manage(audio::NativeAudio::new(port))
        .invoke_handler(tauri::generate_handler![
            updates::install_update_package,
            audio::audio_play,
            audio::audio_skip,
            audio::audio_clear,
            audio::audio_pause,
            audio::audio_resume,
            audio::audio_set_volume,
            audio::audio_status,
            audio::audio_list_devices,
            audio::audio_set_device,
            audio::audio_test_tone,
            audio::audio_selected_device,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            build_tray(&handle);

            // Reopen the output device remembered from the last run. The worker already
            // holds the system default, so this only swaps the stream when the user had
            // picked another device (a CABLE Input, for example).
            let audio_state = app.state::<audio::NativeAudio>();
            audio::restore_device(&handle, &audio_state);

            // Boot off the main thread: spawn the sidecar, wait for /api/health,
            // then open the dashboard window and sync the soundboard shortcuts.
            std::thread::spawn(move || boot(handle, port));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tiklive desktop")
        .run(|app, event| match event {
            RunEvent::ExitRequested { .. } | RunEvent::Exit => stop_sidecar(app),
            _ => {}
        });
}

/// WebView2 blocks autoplay until the page receives a click. The hidden audio player never
/// gets one, so allow autoplay for every webview the app creates. Existing arguments set by
/// the environment are preserved.
fn configure_webview2_audio() {
    #[cfg(target_os = "windows")]
    {
        const FLAGS: [&str; 3] = [
            "--autoplay-policy=no-user-gesture-required",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
        ];
        let current = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        let mut args: Vec<&str> = current.split_whitespace().collect();
        for flag in FLAGS {
            if !args.contains(&flag) {
                args.push(flag);
            }
        }
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", args.join(" "));
    }
}

fn boot(app: tauri::AppHandle, port: u16) {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("tiklive-desktop"));
    let _ = std::fs::create_dir_all(&data_dir);

    let started = server::start(&app, port, &data_dir).and_then(|child| {
        app.state::<DesktopState>()
            .child
            .lock()
            .map(|mut slot| *slot = Some(child))
            .map_err(|e| e.to_string())
    });
    if let Err(error) = started {
        eprintln!("tiklive: could not start the local server: {error}");
    }

    let healthy = server::wait_for_health(port, std::time::Duration::from_secs(30));
    if !healthy {
        eprintln!("tiklive: the local server did not become healthy on port {port}");
    }

    // The dashboard itself only shows what the server queues. The hidden player is the
    // webview that actually turns rule speech and sounds into audio, so it must exist
    // for chat TTS to be heard in the installed app.
    let player_url = format!(
        "http://127.0.0.1:{port}/overlays/actions.html?app=1&visuals=0&obs=0&sounds=1&speech=1"
    );
    if let Err(error) = open_player(&app, &player_url) {
        eprintln!("tiklive: could not open the audio player window: {error}");
    }

    let url = format!("http://127.0.0.1:{port}/multichat.html");
    if let Err(error) = open_dashboard(&app, &url) {
        eprintln!("tiklive: could not open the dashboard window: {error}");
    }

    // Initial sync, then keep pads fresh without stealing focus from a game: refresh is
    // idempotent and cheap (one local GET), and re-registering unchanged combos is a
    // no-op at the OS level. The thread dies with the process on exit.
    shortcuts::refresh_shortcuts(&app);
    loop {
        std::thread::sleep(std::time::Duration::from_secs(10));
        shortcuts::refresh_shortcuts(&app);
    }
}

fn build_tray(app: &tauri::AppHandle) {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;

    let open = MenuItem::with_id(app, "open", "Abrir panel", true, None::<&str>).unwrap();
    let refresh = MenuItem::with_id(app, "refresh", "Recargar atajos", true, None::<&str>).unwrap();
    let quit = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>).unwrap();
    let menu = Menu::with_items(app, &[&open, &refresh, &quit]).unwrap();

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip("TikLive Multichat")
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "refresh" => shortcuts::refresh_shortcuts(app),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _ = builder.build(app);
}

fn open_dashboard(app: &tauri::AppHandle, url: &str) -> tauri::Result<()> {
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse().unwrap()))
        .title("TikLive Multichat")
        .inner_size(1280.0, 860.0)
        .min_inner_size(720.0, 480.0)
        .visible(true)
        .initialization_script(&updates::bridge_script())
        .build()
        .map(|_| ())
}

/// Hidden webview that runs the actions player (rule speech, sounds and soundboard pads).
/// It is never focused or shown, but it must stay alive: closing it silences the app.
/// The injected bridge points its playback at the Rust WASAPI worker, so the audio
/// session belongs to `TikLive Multichat.exe` instead of `msedgewebview2.exe`.
fn open_player(app: &tauri::AppHandle, url: &str) -> tauri::Result<()> {
    WebviewWindowBuilder::new(app, "player", WebviewUrl::External(url.parse().unwrap()))
        .title("TikLive audio")
        .visible(false)
        .skip_taskbar(true)
        .initialization_script(&updates::bridge_script())
        .build()
        .map(|_| ())
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    // The window was closed to the tray; rebuild it against the running sidecar.
    let port = app.state::<DesktopState>().port;
    let url = format!("http://127.0.0.1:{port}/multichat.html");
    let _ = open_dashboard(app, &url);
}

/// Terminates the sidecar once from any exit path. The compiled Bun server (or the
/// `bun` dev process) does not need a graceful handshake here: it flushes stores on
/// SIGTERM-like shutdown and pre-import snapshots keep user data safe.
fn stop_sidecar(app: &tauri::AppHandle) {
    // Release the game's keys first so nothing fires while the server goes down.
    shortcuts::unregister_all(app);
    let child = app
        .state::<DesktopState>()
        .child
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
}
