// Rust shell: the server sidecar lifecycle, the tray and the global soundboard
// shortcuts. Everything user-facing lives in the dashboard the sidecar serves
// (http://127.0.0.1:<port>/multichat.html); this process only supervises it.

mod audio;
mod hud;
mod localhttp;
mod server;
mod shortcuts;
mod updates;

use crate::server::ServerBootState;
use std::sync::Mutex;

use tauri::{ 
    Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};

/// Desktop default port. 8090 keeps the sidecar clear of the CLI server's 8080
/// (set TIKLIVE_DESKTOP_PORT to change).
pub const DEFAULT_PORT: u16 = 8090;

pub struct DesktopState {
    pub port: u16,
    /// The port the server actually bound to (after fallback). 0 = not yet known.
    pub actual_port: Mutex<Option<u16>>,
    /// The running server sidecar, if it started. Killed on every exit path.
    pub child: Mutex<Option<std::process::Child>>,
    /// Parsed accelerator → soundboard pad id, rebuilt on every refresh.
    pub pads: Mutex<Vec<(Shortcut, String)>>,
    /// HUD overlay settings (persisted per user).
    pub hud: Mutex<HudSettings>,
    /// True while the HUD is on screen because the main window was minimized.
    pub hud_auto_shown: Mutex<bool>,
    /// Visibility the HUD had before a minimize raised it automatically.
    pub hud_visible_before_auto: Mutex<Option<bool>>,
    /// Counter used to discard a stale minimize check: every new event bumps it, so a
    /// pending check that wakes up late does not act on an outdated state.
    pub minimize_epoch: Mutex<u64>,
    /// Server boot diagnostics state.
    pub boot_state: server::ServerBootState,
}

/// Content filters for what event types appear in the HUD.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HudFilters {
    pub viewers: bool,
    pub chat: bool,
    pub gifts: bool,
    pub follows: bool,
    pub subscriptions: bool,
    pub shares: bool,
    pub special: bool,
}

impl Default for HudFilters {
    fn default() -> Self {
        Self {
            viewers: true,
            chat: true,
            gifts: true,
            follows: true,
            subscriptions: true,
            shares: true,
            special: true,
        }
    }
}

/// Position preset for quick corner placement.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HudPositionPreset {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

/// Persisted HUD overlay settings.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HudSettings {
    /// Whether to show the HUD automatically when the main window is minimized.
    pub auto_show_on_minimize: bool,
    /// Whether the HUD is currently visible (for manual toggle).
    pub visible: bool,
    /// Window position X.
    pub x: f64,
    /// Window position Y.
    pub y: f64,
    /// Window width.
    pub width: f64,
    /// Window height.
    pub height: f64,
    /// Whether click-through is enabled.
    pub click_through: bool,
    /// Background opacity (0.0 to 1.0).
    pub opacity: f64,
    /// Whether the HUD should stay always on top.
    pub always_on_top: bool,
    /// Content filters.
    pub filters: HudFilters,
    /// Custom HTML template for the HUD.
    pub custom_html: String,
    /// Custom CSS styles for the HUD.
    pub custom_css: String,
    /// Custom JavaScript for the HUD.
    pub custom_js: String,
    /// Last used position preset (for UI).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_preset: Option<HudPositionPreset>,
}

impl Default for HudSettings {
    fn default() -> Self {
        Self {
            auto_show_on_minimize: true,
            visible: false,
            x: 100.0,
            y: 100.0,
            width: 420.0,
            height: 600.0,
            click_through: false,
            opacity: 0.85,
            always_on_top: true,
            filters: HudFilters::default(),
            custom_html: String::new(),
            custom_css: String::new(),
            custom_js: String::new(),
            position_preset: None,
        }
    }
}

pub fn run() {
    configure_webview2_audio();

    let port = std::env::var("TIKLIVE_DESKTOP_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);

    let state = DesktopState {
        port,
        actual_port: Mutex::new(None),
        child: Mutex::new(None),
        pads: Mutex::new(Vec::new()),
        hud: Mutex::new(HudSettings::default()),
        hud_auto_shown: Mutex::new(false),
        hud_visible_before_auto: Mutex::new(None),
        minimize_epoch: Mutex::new(0),
        boot_state: ServerBootState::default(),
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
                    // Use the actual port the server bound to (after fallback)
                    let port = app.state::<DesktopState>().actual_port.lock().ok().and_then(|p| *p).unwrap_or(app.state::<DesktopState>().port);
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
            updates::open_installer_folder,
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
            hud::hud_show,
            hud::hud_hide,
            hud::hud_toggle,
            hud::hud_set_position,
            hud::hud_get_position,
            hud::hud_set_click_through,
            hud::hud_get_click_through,
            hud::hud_set_opacity,
            hud::hud_get_opacity,
            hud::hud_set_auto_show_on_minimize,
            hud::hud_get_auto_show_on_minimize,
            hud::hud_get_settings,
            hud::hud_get_config,
            hud::hud_save_config,
            hud::hud_refresh,
            hud::hud_restart,
            hud::hud_reset_defaults,
            hud::hud_set_always_on_top,
            hud::hud_get_always_on_top,
            hud::hud_set_filters,
            hud::hud_get_filters,
            hud::hud_set_custom_html,
            hud::hud_set_custom_css,
            hud::hud_set_custom_js,
            get_server_boot_status,
            get_server_port,
            retry_server_start,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            build_tray(&handle);

            // Reopen the output device remembered from the last run. The worker already
            // holds the system default, so this only swaps the stream when the user had
            // picked another device (a CABLE Input, for example).
            let audio_state = app.state::<audio::NativeAudio>();
            audio::restore_device(&handle, &audio_state);

            // Restore the HUD settings saved in the previous session. The HUD window itself
            // is created once the sidecar answers, because it needs the real port.
            let saved_hud = hud::load_settings(&handle).unwrap_or_default();
            if let Ok(mut hud) = app.state::<DesktopState>().hud.lock() {
                *hud = saved_hud;
            }

            // Boot off the main thread: spawn the sidecar with port fallback, wait for /api/health,
            // then open the dashboard window and sync the soundboard shortcuts.
            std::thread::spawn(move || boot(handle, port));
            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label().to_string();
            // Persist HUD window position/size when moved/resized. The OS reports physical
            // pixels, but the settings (and every set_position/set_size call) are logical,
            // so they are converted here or the overlay would drift on scaled displays.
            if label == "hud-overlay" {
                if let WindowEvent::Moved(position) = event {
                    let app = window.app_handle();
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let logical = position.to_logical(scale);
                    let state = app.state::<DesktopState>();
                    let mut hud = state.hud.lock().unwrap();
                    hud.x = logical.x;
                    hud.y = logical.y;
                    save_hud_settings(&app, &hud);
                } else if let WindowEvent::Resized(size) = event {
                    let app = window.app_handle();
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let logical = size.to_logical::<f64>(scale);
                    let state = app.state::<DesktopState>();
                    let mut hud = state.hud.lock().unwrap();
                    hud.width = logical.width;
                    hud.height = logical.height;
                    save_hud_settings(&app, &hud);
                }
                return;
            }
            // The dashboard floats on top of the game: minimizing it brings the HUD
            // overlay up, restoring it takes the HUD down again.
            if label == "main" {
                match event {
                    WindowEvent::Focused(false) => {
                        // Losing the focus is not the same as being minimized (clicking
                        // the HUD, alt-tabbing, opening a menu all trigger it), so the
                        // real state is checked after a short settle time.
                        schedule_minimize_check(window);
                    }
                    WindowEvent::Resized(size) => {
                        // Windows reports the minimized window with a zero size.
                        if size.width == 0 || size.height == 0 {
                            schedule_minimize_check(window);
                        } else {
                            on_main_restored(window);
                        }
                    }
                    WindowEvent::Focused(true) => on_main_restored(window),
                    _ => {}
                }
            }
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

    let state = app.state::<DesktopState>();
    let boot_state = &state.boot_state;

    // Start the sidecar with port fallback
    let started = server::start_with_fallback(&app, port, &data_dir, boot_state).and_then(|(child, actual_port)| {
        // Store the actual port for later use (shortcuts, etc.)
        if let Ok(mut p) = state.actual_port.lock() {
            *p = Some(actual_port);
        }
        app.state::<DesktopState>()
            .child
            .lock()
            .map(|mut slot| *slot = Some(child))
            .map_err(|e| e.to_string())
    });
    
    if let Err(error) = started {
        boot_state.set_error(error.clone());
        eprintln!("tiklive: could not start the local server: {error}");
        return;
    }

    // Wait for health check on the actual port
    let actual_port = state.actual_port.lock().ok().and_then(|p| *p).unwrap_or(port);
    let healthy = server::wait_for_health(actual_port, std::time::Duration::from_secs(30));
    if !healthy {
        let error = format!("the local server did not become healthy on port {actual_port}");
        boot_state.set_error(error.clone());
        eprintln!("tiklive: {error}");
        return;
    }
    
    boot_state.set_healthy(true);

    // The HUD overlay needs the real port, so it is created once the server answers.
    let hud_settings = app.state::<DesktopState>().hud.lock().unwrap().clone();
    if let Err(error) = hud::configure_hud_window(&app, &hud_settings, actual_port) {
        eprintln!("tiklive: could not create the HUD window: {error}");
    }

    // The dashboard itself only shows what the server queues. The hidden player is the
    // webview that actually turns rule speech and sounds into audio, so it must exist
    // for chat TTS to be heard in the installed app.
    let player_url = format!(
        "http://127.0.0.1:{actual_port}/overlays/actions.html?app=1&visuals=0&obs=0&sounds=1&speech=1"
    );
    if let Err(error) = open_player(&app, &player_url) {
        eprintln!("tiklive: could not open the audio player window: {error}");
    }

    let url = format!("http://127.0.0.1:{actual_port}/multichat.html");
    if let Err(error) = show_dashboard(&app, &url) {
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
    let hud_toggle = MenuItem::with_id(app, "hud-toggle", "Mostrar/Ocultar HUD", true, None::<&str>).unwrap();
    let quit = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>).unwrap();
    let menu = Menu::with_items(app, &[&open, &refresh, &hud_toggle, &quit]).unwrap();

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip("TikLive Multichat")
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "refresh" => shortcuts::refresh_shortcuts(app),
            "hud-toggle" => {
                let state = app.state::<DesktopState>();
                let mut hud = state.hud.lock().unwrap();
                hud.visible = !hud.visible;
                let visible = hud.visible;
                drop(hud);
                if visible {
                    let _ = hud::show_hud_window(app);
                } else {
                    let _ = hud::hide_hud_window(app);
                }
            }
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _ = builder.build(app);
}

/// Points the main window at the dashboard.
///
/// The window itself comes from `tauri.conf.json` (it shows the loading screen while the
/// sidecar boots), so it is navigated instead of built again: Tauri refuses to create a
/// window whose label already exists.
fn show_dashboard(app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    let target: tauri::Url = url.parse().map_err(|e| format!("invalid dashboard url: {e}"))?;
    if let Some(window) = app.get_webview_window("main") {
        window
            .navigate(target)
            .map_err(|e| format!("could not navigate the dashboard window: {e}"))?;
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }
    // The window was closed to the tray: rebuild it against the running sidecar.
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(target))
        .title("TikLive Multichat")
        .inner_size(1280.0, 860.0)
        .min_inner_size(720.0, 480.0)
        .visible(true)
        .initialization_script(&updates::bridge_script())
        .build()
        .map(|_| ())
        .map_err(|e| format!("could not open the dashboard window: {e}"))
}

/// Hidden webview that runs the actions player (rule speech, sounds and soundboard pads).
/// It is never focused or shown, but it must stay alive: closing it silences the app.
/// The injected bridge points its playback at the Rust WASAPI worker, so the audio
/// session belongs to `TikLive Multichat.exe` instead of `msedgewebview2.exe`.
fn open_player(app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    let target: tauri::Url = url.parse().map_err(|e| format!("invalid player url: {e}"))?;
    if let Some(window) = app.get_webview_window("player") {
        window
            .navigate(target)
            .map_err(|e| format!("could not navigate the audio player window: {e}"))?;
        return Ok(());
    }
    WebviewWindowBuilder::new(app, "player", WebviewUrl::External(target))
        .title("TikLive audio")
        .visible(false)
        .skip_taskbar(true)
        .initialization_script(&updates::bridge_script())
        .build()
        .map(|_| ())
        .map_err(|e| format!("could not open the audio player window: {e}"))
}

/// The main window went to the tray: bring the floating HUD up when the user asked for it.
///
/// The check is delayed: a minimize is reported through several events (focus lost,
/// zero size) and the window may be restored right after. Only a window that is still
/// minimized once the state settles raises the HUD.
fn schedule_minimize_check(window: &tauri::Window) {
    let app = window.app_handle().clone();
    let epoch = bump_minimize_epoch(&app);
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(hud::MINIMIZE_DEBOUNCE_MS));
        if current_minimize_epoch(&app) != epoch {
            // The window was restored (or another event arrived) meanwhile.
            return;
        }
        let minimized = app
            .get_webview_window("main")
            .map(|window| window.is_minimized().unwrap_or(false))
            .unwrap_or(false);
        if minimized {
            on_main_minimized(&app);
        }
    });
}

/// Invalidates any pending minimize check and returns the new epoch.
fn bump_minimize_epoch(app: &tauri::AppHandle) -> u64 {
    app.state::<DesktopState>()
        .minimize_epoch
        .lock()
        .map(|mut epoch| {
            *epoch += 1;
            *epoch
        })
        .unwrap_or(0)
}

/// Reads the current minimize epoch.
fn current_minimize_epoch(app: &tauri::AppHandle) -> u64 {
    app.state::<DesktopState>()
        .minimize_epoch
        .lock()
        .map(|epoch| *epoch)
        .unwrap_or(0)
}

/// The main window went to the tray: bring the floating HUD up when the user asked for it.
fn on_main_minimized(app: &tauri::AppHandle) {
    let auto = app
        .state::<DesktopState>()
        .hud
        .lock()
        .map(|hud| hud.auto_show_on_minimize)
        .unwrap_or(false);
    if !auto {
        return;
    }
    // Remember the visibility the HUD had, so restoring the dashboard puts it back the
    // way the user left it instead of leaving it off for good.
    let visible = app
        .state::<DesktopState>()
        .hud
        .lock()
        .map(|hud| hud.visible)
        .unwrap_or(false);
    if let Ok(mut previous) = app.state::<DesktopState>().hud_visible_before_auto.lock() {
        *previous = Some(visible);
    }
    if let Ok(mut flag) = app.state::<DesktopState>().hud_auto_shown.lock() {
        *flag = true;
    }
    let _ = hud::show_hud_window(app);
}

/// The main window is back: the HUD that came up automatically goes down with it.
fn on_main_restored(window: &tauri::Window) {
    let app = window.app_handle();
    // Any pending minimize check is now stale.
    bump_minimize_epoch(app);
    let auto_shown = app
        .state::<DesktopState>()
        .hud_auto_shown
        .lock()
        .map(|flag| *flag)
        .unwrap_or(false);
    if !auto_shown {
        return;
    }
    if let Ok(mut flag) = app.state::<DesktopState>().hud_auto_shown.lock() {
        *flag = false;
    }
    let previous = app
        .state::<DesktopState>()
        .hud_visible_before_auto
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    match previous {
        Some(true) => {
            let _ = hud::show_hud_window(app);
        }
        _ => {
            let _ = hud::hide_hud_window(app);
        }
    }
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    // The window was closed to the tray; rebuild it against the running sidecar.
    let port = app.state::<DesktopState>().actual_port.lock().ok().and_then(|p| *p).unwrap_or(app.state::<DesktopState>().port);
    let url = format!("http://127.0.0.1:{port}/multichat.html");
    let _ = show_dashboard(app, &url);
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

/// Saves HUD settings to the app config directory.
fn save_hud_settings(app: &tauri::AppHandle, settings: &HudSettings) {
    let _ = hud::save_settings(app, settings);
}

/// Server boot status response for the frontend loading screen.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerBootStatus {
    /// The port the server actually bound to (after fallback), or 0 if not yet known.
    pub port: u16,
    /// Whether the health check has passed.
    pub healthy: bool,
    /// Whether the sidecar process has exited.
    pub exited: bool,
    /// Exit code of the sidecar process, if exited.
    pub exit_code: Option<i32>,
    /// Last error message from the sidecar process, if any.
    pub error: Option<String>,
    /// Captured stdout/stderr from the sidecar (last 5000 chars).
    pub output: String,
}

/// Gets the current server boot status for the loading screen.
#[tauri::command]
fn get_server_boot_status(app: tauri::AppHandle) -> ServerBootStatus {
    let state = app.state::<DesktopState>();
    let boot_state = &state.boot_state;
    ServerBootStatus {
        port: boot_state.get_port().unwrap_or(0),
        healthy: boot_state.is_healthy(),
        exited: boot_state.has_exited(),
        exit_code: boot_state.get_exit_code(),
        error: boot_state.get_error(),
        output: boot_state.get_output(),
    }
}

/// Gets the actual port the server bound to (after fallback).
#[tauri::command]
fn get_server_port(app: tauri::AppHandle) -> u16 {
    let state = app.state::<DesktopState>();
    state.actual_port.lock().ok().and_then(|p| *p).unwrap_or(state.port)
}

/// Retries starting the server (kills existing sidecar if any, starts fresh).
#[tauri::command]
fn retry_server_start(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let port = state.port;
    let boot_state = &state.boot_state;
    
    // Kill existing sidecar if running
    if let Ok(mut child_slot) = state.child.lock() {
        if let Some(mut child) = child_slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    
    // Reset boot state
    boot_state.clear_error();
    boot_state.clear_port();
    boot_state.clear_ready_port();
    boot_state.set_healthy_direct(false);
    boot_state.set_exited_direct(false);
    boot_state.set_exit_code_direct(None);
    boot_state.clear_output();
    if let Ok(mut actual) = state.actual_port.lock() {
        *actual = None;
    }
    
    // Spawn new boot thread
    let handle = app.app_handle().clone();
    std::thread::spawn(move || boot(handle, port));
    
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The ACL of the desktop app. A command missing here is rejected by Tauri v2.
    const PERMISSIONS: &str = include_str!("../permissions/tiklive.toml");
    /// The source of this file, used to check the invoke handler registration.
    const LIB_SOURCE: &str = include_str!("lib.rs");

    /// Every HUD command the dashboard and the overlay may call.
    const HUD_COMMANDS: [&str; 24] = [
        "hud_show",
        "hud_hide",
        "hud_toggle",
        "hud_set_position",
        "hud_get_position",
        "hud_set_click_through",
        "hud_get_click_through",
        "hud_set_opacity",
        "hud_get_opacity",
        "hud_set_auto_show_on_minimize",
        "hud_get_auto_show_on_minimize",
        "hud_get_settings",
        "hud_get_config",
        "hud_save_config",
        "hud_refresh",
        "hud_restart",
        "hud_reset_defaults",
        "hud_set_always_on_top",
        "hud_get_always_on_top",
        "hud_set_filters",
        "hud_get_filters",
        "hud_set_custom_html",
        "hud_set_custom_css",
        "hud_set_custom_js",
    ];

    #[test]
    fn permissions_allow_every_hud_command() {
        for command in HUD_COMMANDS {
            assert!(
                PERMISSIONS.contains(&format!("\"{command}\"")),
                "the HUD command {command} is not authorized in permissions/tiklive.toml"
            );
        }
    }

    #[test]
    fn permissions_define_the_app_and_the_default_set() {
        assert!(PERMISSIONS.contains("identifier = \"allow-tiklive-app\""));
        assert!(PERMISSIONS.contains("identifier = \"default\""));
    }

    #[test]
    fn invoke_handler_registers_every_hud_command() {
        for command in HUD_COMMANDS {
            assert!(
                LIB_SOURCE.contains(&format!("hud::{command},")),
                "the HUD command {command} is not registered in the invoke handler"
            );
        }
    }

    #[test]
    fn update_commands_are_registered_and_allowed() {
        for command in ["install_update_package", "open_installer_folder"] {
            assert!(
                PERMISSIONS.contains(&format!("\"{command}\"")),
                "the update command {command} is not authorized in permissions/tiklive.toml"
            );
            assert!(
                LIB_SOURCE.contains(&format!("updates::{command},")),
                "the update command {command} is not registered in the invoke handler"
            );
        }
    }

    #[test]
    fn hud_config_lives_in_its_own_file() {
        assert!(hud::HUD_SETTINGS_FILE.ends_with("hud-config.json"));
    }

    #[test]
    fn hud_settings_default_is_a_transparent_overlay() {
        let settings = HudSettings::default();
        assert!(!settings.visible);
        assert!(settings.auto_show_on_minimize);
        assert!(settings.always_on_top);
        assert!(!settings.click_through);
        assert_eq!(settings.opacity, 0.85);
        assert!(settings.filters.viewers);
        assert!(settings.filters.chat);
        assert!(settings.filters.gifts);
        assert!(settings.filters.follows);
        assert!(settings.filters.subscriptions);
        assert!(settings.filters.shares);
        assert!(settings.filters.special);
    }

    #[test]
    fn minimize_debounce_is_short() {
        assert!(hud::MINIMIZE_DEBOUNCE_MS <= 500);
        assert!(hud::MINIMIZE_DEBOUNCE_MS >= 50);
    }
}