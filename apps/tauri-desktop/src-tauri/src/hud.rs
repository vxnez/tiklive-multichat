//! HUD overlay window management for TikLive Multichat.
//!
//! Provides a transparent, always-on-top, click-through capable overlay window
//! that shows the unified multichat feed and active viewer counts.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::{DesktopState, HudSettings};

const HUD_SETTINGS_FILE: &str = "hud-settings.json";

/// Shows the HUD overlay window.
#[tauri::command]
pub async fn hud_show(app: AppHandle) -> Result<(), String> {
    show_hud_window(&app)
}

/// Hides the HUD overlay window.
#[tauri::command]
pub async fn hud_hide(app: AppHandle) -> Result<(), String> {
    hide_hud_window(&app)
}

/// Toggles the HUD overlay window visibility.
#[tauri::command]
pub async fn hud_toggle(app: AppHandle) -> Result<bool, String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.visible = !hud.visible;
    let visible = hud.visible;
    drop(hud);
    if visible {
        show_hud_window(&app)?;
    } else {
        hide_hud_window(&app)?;
    }
    Ok(visible)
}

/// Sets the HUD overlay window position and size.
#[tauri::command]
pub async fn hud_set_position(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.x = x;
    hud.y = y;
    hud.width = width;
    hud.height = height;
    let settings = hud.clone();
    drop(hud);

    if let Some(window) = app.get_webview_window("hud-overlay") {
        let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
            x: x as i32,
            y: y as i32,
        }));
        let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize {
            width: width as u32,
            height: height as u32,
        }));
    }

    save_settings(&app, &settings)
}

/// Gets the current HUD overlay window position and size.
#[tauri::command]
pub fn hud_get_position(app: AppHandle) -> HudPosition {
    if let Some(window) = app.get_webview_window("hud-overlay") {
        if let Ok(pos) = window.outer_position() {
            if let Ok(size) = window.outer_size() {
                return HudPosition {
                    x: pos.x as f64,
                    y: pos.y as f64,
                    width: size.width as f64,
                    height: size.height as f64,
                };
            }
        }
    }
    // Fallback to saved settings
    let state = app.state::<DesktopState>();
    let hud = state.hud.lock().unwrap();
    HudPosition {
        x: hud.x,
        y: hud.y,
        width: hud.width,
        height: hud.height,
    }
}

/// Sets whether the HUD overlay window has click-through enabled.
#[tauri::command]
pub async fn hud_set_click_through(app: AppHandle, click_through: bool) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.click_through = click_through;
    let settings = hud.clone();
    drop(hud);

    if let Some(window) = app.get_webview_window("hud-overlay") {
        let _ = window.set_ignore_cursor_events(click_through);
    }

    save_settings(&app, &settings)
}

/// Gets whether the HUD overlay window has click-through enabled.
#[tauri::command]
pub fn hud_get_click_through(app: AppHandle) -> bool {
    let state = app.state::<DesktopState>();
    let hud = state.hud.lock().unwrap();
    hud.click_through
}

/// Sets the HUD overlay window background opacity.
#[tauri::command]
pub async fn hud_set_opacity(app: AppHandle, opacity: f64) -> Result<(), String> {
    let clamped = opacity.clamp(0.0, 1.0);
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.opacity = clamped;
    let settings = hud.clone();
    drop(hud);

    if let Some(window) = app.get_webview_window("hud-overlay") {
        // Send opacity to the webview via event
        let _ = window.emit("hud:opacity", clamped);
    }

    save_settings(&app, &settings)
}

/// Gets the HUD overlay window background opacity.
#[tauri::command]
pub fn hud_get_opacity(app: AppHandle) -> f64 {
    let state = app.state::<DesktopState>();
    let hud = state.hud.lock().unwrap();
    hud.opacity
}

/// Sets whether the HUD should auto-show when the main window is minimized.
#[tauri::command]
pub async fn hud_set_auto_show_on_minimize(
    app: AppHandle,
    auto_show: bool,
) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.auto_show_on_minimize = auto_show;
    let settings = hud.clone();
    drop(hud);
    save_settings(&app, &settings)
}

/// Gets whether the HUD should auto-show when the main window is minimized.
#[tauri::command]
pub fn hud_get_auto_show_on_minimize(app: AppHandle) -> bool {
    let state = app.state::<DesktopState>();
    let hud = state.hud.lock().unwrap();
    hud.auto_show_on_minimize
}

/// Gets all HUD settings.
#[tauri::command]
pub fn hud_get_settings(app: AppHandle) -> HudSettings {
    app.state::<DesktopState>().hud.lock().unwrap().clone()
}

/// HUD position response.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HudPosition {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Creates or configures the HUD overlay window.
pub fn configure_hud_window(app: &AppHandle, settings: &HudSettings, port: u16) -> Result<(), String> {
    let hud_url = format!("http://127.0.0.1:{port}/overlays/hud.html");
    let target: tauri::Url = hud_url
        .parse()
        .map_err(|e| format!("invalid HUD url: {e}"))?;
    let window = if let Some(w) = app.get_webview_window("hud-overlay") {
        // The window may have been built for another port (the server falls back when a
        // port is busy) or still show the loading screen: point it at the real HUD.
        let current = w.url().ok();
        if current
            .as_ref()
            .map(|url| url.as_str() != target.as_str())
            .unwrap_or(true)
        {
            let _ = w.navigate(target.clone());
        }
        // The overlay always floats above the game.
        let _ = w.set_always_on_top(true);
        w
    } else {
        WebviewWindowBuilder::new(app, "hud-overlay", WebviewUrl::External(target))
            .title("TikLive HUD")
            .inner_size(settings.width, settings.height)
            .position(settings.x, settings.y)
            .visible(settings.visible)
            .skip_taskbar(true)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .resizable(true)
            .initialization_script(&crate::updates::bridge_script())
            .build()
            .map_err(|e| format!("Failed to create HUD window: {e}"))?
    };

    // Apply settings
    let _ = window.set_ignore_cursor_events(settings.click_through);
    let _ = window.emit("hud:opacity", settings.opacity);

    if settings.visible {
        let _ = window.show();
    } else {
        let _ = window.hide();
    }

    Ok(())
}

/// Shows the HUD overlay window.
pub fn show_hud_window(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.visible = true;
    let settings = hud.clone();
    drop(hud);
    // The HUD is served by the sidecar: use the port it really bound to.
    let port = state
        .actual_port
        .lock()
        .ok()
        .and_then(|p| *p)
        .unwrap_or(state.port);

    // Create the window (or point the existing one at the right port) before showing it.
    configure_hud_window(app, &settings, port)?;

    if let Some(window) = app.get_webview_window("hud-overlay") {
        let _ = window.show();
        let _ = window.set_focus();
    }

    save_settings(app, &settings)
}

/// Hides the HUD overlay window.
pub fn hide_hud_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("hud-overlay") {
        let _ = window.hide();
    }

    // Update settings
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.visible = false;
    drop(hud);
    save_settings(app, &state.hud.lock().unwrap())?;

    Ok(())
}

/// Path to the HUD settings file.
fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to get config dir: {e}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create config dir: {e}"))?;
    Ok(dir.join(HUD_SETTINGS_FILE))
}

/// Saves HUD settings to disk.
pub fn save_settings(app: &AppHandle, settings: &HudSettings) -> Result<(), String> {
    let path = settings_path(app)?;
    let body = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Failed to serialize settings: {e}"))?;
    std::fs::write(&path, body)
        .map_err(|e| format!("Failed to write settings: {e}"))?;
    Ok(())
}

/// Loads HUD settings from disk.
pub fn load_settings(app: &AppHandle) -> Result<HudSettings, String> {
    let path = settings_path(app)?;
    if !path.exists() {
        return Ok(HudSettings::default());
    }
    let body = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read settings: {e}"))?;
    let settings: HudSettings = serde_json::from_str(&body)
        .map_err(|e| format!("Failed to parse settings: {e}"))?;
    Ok(settings)
}