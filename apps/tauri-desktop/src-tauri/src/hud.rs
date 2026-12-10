//! HUD overlay window management for TikLive Multichat.
//!
//! Provides a transparent, always-on-top, click-through capable overlay window
//! that shows the unified multichat feed and active viewer counts.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::{DesktopState, HudFilters, HudSettings};

/// Name of the file that holds the HUD configuration in the app config directory.
pub const HUD_SETTINGS_FILE: &str = "hud-config.json";
/// Label of the floating overlay window.
const HUD_WINDOW_LABEL: &str = "hud-overlay";
/// How long the main window has to stay minimized before the HUD comes up. Windows
/// fires focus events for many reasons (clicking the HUD, alt-tabbing), so the state
/// has to settle before the overlay is raised or taken down.
pub const MINIMIZE_DEBOUNCE_MS: u64 = 150;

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

    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        // The settings are logical pixels (the builder, the dashboard form and the overlay's
        // drag handler all use CSS px); applying them as physical drifted the window on
        // displays with scaling.
        let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition { x, y }));
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width,
            height,
        }));
    }

    save_settings(&app, &settings)
}

/// Gets the current HUD overlay window position and size (logical pixels, matching the
/// persisted settings; the OS reports physical).
#[tauri::command]
pub fn hud_get_position(app: AppHandle) -> HudPosition {
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        if let Ok(pos) = window.outer_position() {
            if let Ok(size) = window.outer_size() {
                let scale = window.scale_factor().unwrap_or(1.0);
                let pos = pos.to_logical(scale);
                let size = size.to_logical::<f64>(scale);
                return HudPosition {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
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

    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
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

    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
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

/// Resolves the port the sidecar really bound to (it falls back when a port is busy).
fn resolve_port(app: &AppHandle) -> u16 {
    let state = app.state::<DesktopState>();
    state
        .actual_port
        .lock()
        .ok()
        .and_then(|p| *p)
        .unwrap_or(state.port)
}

/// Gets all HUD settings.
#[tauri::command]
pub fn hud_get_settings(app: AppHandle) -> HudSettings {
    app.state::<DesktopState>().hud.lock().unwrap().clone()
}

/// Gets the full HUD configuration (alias for hud_get_settings, includes all fields).
#[tauri::command]
pub fn hud_get_config(app: AppHandle) -> HudSettings {
    app.state::<DesktopState>().hud.lock().unwrap().clone()
}

/// Saves the full HUD configuration and applies it to the running window.
#[tauri::command]
pub async fn hud_save_config(app: AppHandle, settings: HudSettings) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    {
        let mut hud = state.hud.lock().unwrap();
        *hud = settings.clone();
    }
    
    // Apply to running window
    apply_settings_to_window(&app, &settings).await?;
    
    // Persist to disk
    save_settings(&app, &settings)
}

/// Applies settings to the HUD window, building it first when it is missing.
///
/// The overlay is recreated on demand: the user may have closed it, and a HUD that
/// cannot be rebuilt would never come back.
async fn apply_settings_to_window(app: &AppHandle, settings: &HudSettings) -> Result<(), String> {
    if app.get_webview_window(HUD_WINDOW_LABEL).is_none() && settings.visible {
        let port = resolve_port(app);
        configure_hud_window(app, settings, port)?;
    }

    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        // Apply position and size (logical, like every other geometry call here).
        let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition {
            x: settings.x,
            y: settings.y,
        }));
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width: settings.width,
            height: settings.height,
        }));
        
        // Apply click-through
        let _ = window.set_ignore_cursor_events(settings.click_through);
        
        // Apply always-on-top
        let _ = window.set_always_on_top(settings.always_on_top);
        
        // Send settings to webview
        let _ = window.emit("hud:config-updated", settings);
        
        // Ensure visible state matches
        if settings.visible {
            let _ = window.show();
        } else {
            let _ = window.hide();
        }
    }
    Ok(())
}

/// Refreshes the HUD webview content without losing position/size.
///
/// The webview is always reloaded (not only when the URL changed): a suspended
/// WebView2 keeps rendering a stale page, and the user needs a way out that does not
/// destroy the window and its geometry.
#[tauri::command]
pub async fn hud_refresh(app: AppHandle) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let settings = state.hud.lock().unwrap().clone();
    let port = resolve_port(&app);

    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let hud_url = format!("http://127.0.0.1:{port}/overlays/hud.html");
        let target: tauri::Url = hud_url
            .parse()
            .map_err(|e| format!("invalid HUD url: {e}"))?;

        // Always navigate: reloading the same URL is what refreshes the webview.
        let _ = window.navigate(target);

        // Re-apply settings after navigation so the reload keeps the same geometry.
        let _ = window.set_ignore_cursor_events(settings.click_through);
        let _ = window.set_always_on_top(settings.always_on_top);
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width: settings.width,
            height: settings.height,
        }));
        let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition {
            x: settings.x,
            y: settings.y,
        }));
        let _ = window.emit("hud:opacity", settings.opacity);
        let _ = window.emit("hud:config-updated", &settings);

        if settings.visible {
            let _ = window.show();
        }
    } else {
        // Window doesn't exist, recreate it
        configure_hud_window(&app, &settings, port)?;
    }

    Ok(())
}

/// Restarts the HUD window completely (destroys and recreates).
///
/// This is the escape hatch for a WebView2 that got suspended or clipped by Windows:
/// the old window is destroyed and a brand new one is built against the sidecar.
#[tauri::command]
pub async fn hud_restart(app: AppHandle) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let settings = state.hud.lock().unwrap().clone();
    let port = resolve_port(&app);

    rebuild_hud_window(&app, &settings, port).await
}

/// Destroys the overlay window and builds a fresh one.
///
/// The WebView2 instance needs a moment to be released, otherwise the new window can
/// inherit a broken renderer and stay invisible.
pub async fn rebuild_hud_window(
    app: &AppHandle,
    settings: &HudSettings,
    port: u16,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.close();
    }

    let _ = tauri::async_runtime::spawn_blocking(|| {
        std::thread::sleep(Duration::from_millis(120));
    })
    .await;

    configure_hud_window(app, settings, port)?;

    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width: settings.width,
            height: settings.height,
        }));
        let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition {
            x: settings.x,
            y: settings.y,
        }));
        let _ = window.set_always_on_top(settings.always_on_top);
        let _ = window.set_ignore_cursor_events(settings.click_through);
        let _ = window.emit("hud:opacity", settings.opacity);
        let _ = window.emit("hud:config-updated", settings);
        if settings.visible {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }

    Ok(())
}

/// Resets HUD settings to defaults and applies them.
#[tauri::command]
pub async fn hud_reset_defaults(app: AppHandle) -> Result<(), String> {
    let default_settings = HudSettings::default();
    hud_save_config(app, default_settings).await
}

/// Sets the always-on-top state.
#[tauri::command]
pub async fn hud_set_always_on_top(app: AppHandle, always_on_top: bool) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.always_on_top = always_on_top;
    let settings = hud.clone();
    drop(hud);
    
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.set_always_on_top(always_on_top);
    }
    
    save_settings(&app, &settings)
}

/// Gets the always-on-top state.
#[tauri::command]
pub fn hud_get_always_on_top(app: AppHandle) -> bool {
    let state = app.state::<DesktopState>();
    let hud = state.hud.lock().unwrap();
    hud.always_on_top
}

/// Sets the content filters.
#[tauri::command]
pub async fn hud_set_filters(app: AppHandle, filters: HudFilters) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.filters = filters;
    let settings = hud.clone();
    drop(hud);
    
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.emit("hud:config-updated", &settings);
    }
    
    save_settings(&app, &settings)
}

/// Gets the content filters.
#[tauri::command]
pub fn hud_get_filters(app: AppHandle) -> HudFilters {
    let state = app.state::<DesktopState>();
    let hud = state.hud.lock().unwrap();
    hud.filters.clone()
}

/// Sets custom HTML.
#[tauri::command]
pub async fn hud_set_custom_html(app: AppHandle, html: String) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.custom_html = html;
    let settings = hud.clone();
    drop(hud);
    
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.emit("hud:config-updated", &settings);
    }
    
    save_settings(&app, &settings)
}

/// Sets custom CSS.
#[tauri::command]
pub async fn hud_set_custom_css(app: AppHandle, css: String) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.custom_css = css;
    let settings = hud.clone();
    drop(hud);
    
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.emit("hud:config-updated", &settings);
    }
    
    save_settings(&app, &settings)
}

/// Sets custom JavaScript.
#[tauri::command]
pub async fn hud_set_custom_js(app: AppHandle, js: String) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.custom_js = js;
    let settings = hud.clone();
    drop(hud);
    
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.emit("hud:config-updated", &settings);
    }
    
    save_settings(&app, &settings)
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
    let window = if let Some(w) = app.get_webview_window(HUD_WINDOW_LABEL) {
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
        // The overlay always floats above the game unless the user turned it off.
        let _ = w.set_always_on_top(settings.always_on_top);
        w
    } else {
        WebviewWindowBuilder::new(app, HUD_WINDOW_LABEL, WebviewUrl::External(target))
            .title("TikLive HUD")
            .inner_size(settings.width, settings.height)
            .position(settings.x, settings.y)
            .visible(settings.visible)
            .skip_taskbar(true)
            .decorations(false)
            .transparent(true)
            .always_on_top(settings.always_on_top)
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
///
/// The window is (re)built when it is gone (the user closed it) and every visible
/// property is pushed explicitly: Windows keeps a hidden or clipped overlay that way,
/// so the HUD would appear for an instant and then vanish.
pub fn show_hud_window(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let mut hud = state.hud.lock().unwrap();
    hud.visible = true;
    let settings = hud.clone();
    drop(hud);
    // The HUD is served by the sidecar: use the port it really bound to.
    let port = resolve_port(app);

    // Create the window (or point the existing one at the right port) before showing it.
    configure_hud_window(app, &settings, port)?;

    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        // A minimized or clipped window only comes back when the size, the position and
        // the visibility are pushed again.
        let _ = window.unminimize();
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width: settings.width,
            height: settings.height,
        }));
        let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition {
            x: settings.x,
            y: settings.y,
        }));
        let _ = window.set_always_on_top(settings.always_on_top);
        let _ = window.set_ignore_cursor_events(settings.click_through);
        let _ = window.emit("hud:opacity", settings.opacity);
        let _ = window.emit("hud:config-updated", &settings);
        let _ = window.show();
        let _ = window.set_focus();
    }

    save_settings(app, &settings)
}

/// Hides the HUD overlay window.
pub fn hide_hud_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.hide();
    }

    // Update settings and let the webview (and any listener) know the overlay is off,
    // so the dashboard's visibility badge stops lying after a close from the HUD itself.
    let state = app.state::<DesktopState>();
    let settings = {
        let mut hud = state.hud.lock().unwrap();
        hud.visible = false;
        hud.clone()
    };
    if let Some(window) = app.get_webview_window(HUD_WINDOW_LABEL) {
        let _ = window.emit("hud:config-updated", &settings);
    }
    save_settings(app, &settings)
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
    save_settings_to(&path, settings)
}

/// Writes the HUD configuration to an explicit path.
pub fn save_settings_to(path: &Path, settings: &HudSettings) -> Result<(), String> {
    let body = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Failed to serialize settings: {e}"))?;
    std::fs::write(path, body).map_err(|e| format!("Failed to write settings: {e}"))?;
    Ok(())
}

/// Loads HUD settings from disk.
pub fn load_settings(app: &AppHandle) -> Result<HudSettings, String> {
    let path = settings_path(app)?;
    load_settings_from(&path)
}

/// Reads the HUD configuration from an explicit path. A missing file yields the
/// defaults, so a fresh install starts from the shipped configuration.
pub fn load_settings_from(path: &Path) -> Result<HudSettings, String> {
    if !path.exists() {
        return Ok(HudSettings::default());
    }
    let body =
        std::fs::read_to_string(path).map_err(|e| format!("Failed to read settings: {e}"))?;
    let settings: HudSettings =
        serde_json::from_str(&body).map_err(|e| format!("Failed to parse settings: {e}"))?;
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HudPositionPreset;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tiklive-hud-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn settings_round_trip_through_disk() {
        let dir = temp_dir("round-trip");
        let path = dir.join(HUD_SETTINGS_FILE);

        let mut settings = HudSettings::default();
        settings.visible = true;
        settings.x = 12.0;
        settings.y = 34.0;
        settings.width = 500.0;
        settings.height = 700.0;
        settings.opacity = 0.42;
        settings.click_through = true;
        settings.always_on_top = false;
        settings.auto_show_on_minimize = false;
        settings.custom_html = "<b>hola</b>".to_string();
        settings.custom_css = ".hud { color: red; }".to_string();
        settings.custom_js = "console.log('hola');".to_string();
        settings.position_preset = Some(HudPositionPreset::BottomRight);
        settings.filters.viewers = false;
        settings.filters.gifts = false;

        save_settings_to(&path, &settings).expect("save");
        assert!(path.exists(), "hud-config.json must be written to disk");

        let loaded = load_settings_from(&path).expect("load");
        assert_eq!(loaded.x, 12.0);
        assert_eq!(loaded.opacity, 0.42);
        assert!(loaded.click_through);
        assert!(!loaded.always_on_top);
        assert_eq!(loaded.custom_html, "<b>hola</b>");
        assert_eq!(loaded.custom_css, ".hud { color: red; }");
        assert_eq!(loaded.custom_js, "console.log('hola');");
        assert_eq!(loaded.position_preset, Some(HudPositionPreset::BottomRight));
        assert!(!loaded.filters.viewers);
        assert!(!loaded.filters.gifts);
        assert!(loaded.filters.chat);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_file_yields_defaults() {
        let dir = temp_dir("missing");
        let loaded = load_settings_from(&dir.join(HUD_SETTINGS_FILE)).expect("load");
        assert_eq!(loaded.width, 420.0);
        assert_eq!(loaded.height, 600.0);
        assert!(loaded.always_on_top);
        assert!(loaded.filters.viewers);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn serialized_settings_use_camel_case_keys() {
        let body = serde_json::to_string(&HudSettings::default()).expect("serialize");
        assert!(body.contains("\"autoShowOnMinimize\""));
        assert!(body.contains("\"clickThrough\""));
        assert!(body.contains("\"alwaysOnTop\""));
        assert!(body.contains("\"customHtml\""));
        assert!(body.contains("\"customCss\""));
        assert!(body.contains("\"customJs\""));
        assert!(body.contains("\"filters\""));
    }
}