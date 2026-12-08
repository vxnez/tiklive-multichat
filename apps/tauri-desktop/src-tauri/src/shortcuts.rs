//! Soundboard global shortcuts: translate the dashboard's Electron-style accelerators
//! (e.g. `Ctrl+Shift+1`, `Alt+F7`) into Tauri shortcut strings, register them natively,
//! and fire POSTs to the local server on press — without ever focusing the window.

use std::sync::Mutex;

use tauri::Manager;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use crate::localhttp;

/// Every accelerator this shell currently owns, so a refresh can unregister exactly
/// those before registering the new set (the tray can hold unrelated combos).
static REGISTERED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Maps Electron accelerator names to Tauri/keyboard-types modifier tokens.
fn normalize_mod(token: &str) -> Option<&'static str> {
    match token.to_ascii_lowercase().as_str() {
        "ctrl" | "control" => Some("Control"),
        "alt" | "option" => Some("Alt"),
        "shift" => Some("Shift"),
        "cmd" | "command" | "super" | "win" | "meta" => Some("Super"),
        "commandorcontrol" | "cmdorctrl" => Some("CmdOrCtrl"),
        _ => None,
    }
}

/// Maps the key token the dashboard stores (`A`, `1`, `F7`) to keyboard-types names.
fn normalize_key(token: &str) -> Option<String> {
    let upper = token.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    if bytes.len() == 1 && bytes[0].is_ascii_alphabetic() {
        Some(format!("Key{}", upper))
    } else if bytes.len() == 1 && bytes[0].is_ascii_digit() {
        Some(format!("Digit{}", upper))
    } else if upper.starts_with('F')
        && upper.len() <= 3
        && upper[1..].chars().all(|c| c.is_ascii_digit())
    {
        Some(upper)
    } else {
        None
    }
}

/// `Ctrl+Shift+1` → `Control+Shift+Digit1`; `None` if the combo is not expressible.
fn to_tauri_combo(electron: &str) -> Option<String> {
    let mut tokens = Vec::new();
    let parts: Vec<&str> = electron.split('+').collect();
    let (key, mods) = parts.split_last()?;
    // The dashboard itself refuses more than two modifiers (comboFromKey in multichat.js);
    // mirror that here so a hand-edited store cannot grab exotic system combos.
    if mods.len() > 2 {
        return None;
    }
    let key = normalize_key(key)?;
    for part in mods {
        tokens.push(normalize_mod(part)?.to_string());
    }
    tokens.push(key);
    let combo = tokens.join("+");
    combo.parse::<Shortcut>().ok()?;
    Some(combo)
}

/// Re-reads the pads from the server and swaps the registered accelerators.
pub fn refresh_shortcuts(app: &tauri::AppHandle) {
    let port = app.state::<crate::DesktopState>().port;
    let Ok(pads) = localhttp::list_pads(port) else {
        return; // server not up yet; the boot loop retries shortly
    };

    // Parse first, store (Shortcut → pad id) pairs; the press handler matches on the
    // parsed shortcut so string canonicalization can't drift between the two sides.
    let mut pad_ids: Vec<(Shortcut, String)> = Vec::new();
    let mut combos: Vec<String> = Vec::new();
    for (accelerator, pad_id) in &pads {
        let Some(combo) = to_tauri_combo(accelerator) else {
            continue;
        };
        let Ok(shortcut) = combo.parse::<Shortcut>() else {
            continue;
        };
        if combos.contains(&combo) {
            continue; // duplicate combo: first pad wins, same as Electron
        }
        combos.push(combo);
        pad_ids.push((shortcut, pad_id.clone()));
    }

    // Unregister exactly what the previous round registered, then register the new set.
    if let Ok(mut registered) = REGISTERED.lock() {
        for combo in registered.iter() {
            let _ = app.global_shortcut().unregister(combo.as_str());
        }
        *registered = Vec::new();
        for combo in &combos {
            if app.global_shortcut().register(combo.as_str()).is_ok() {
                registered.push(combo.clone());
            }
        }
    }

    if let Ok(mut map) = app.state::<crate::DesktopState>().pads.lock() {
        *map = pad_ids;
    }
}

/// Stops listening on the game's keys when the shell goes down.
pub fn unregister_all(app: &tauri::AppHandle) {
    if let Ok(mut registered) = REGISTERED.lock() {
        for combo in registered.iter() {
            let _ = app.global_shortcut().unregister(combo.as_str());
        }
        registered.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_keys_and_modifiers() {
        assert_eq!(
            to_tauri_combo("Ctrl+Shift+1").as_deref(),
            Some("Control+Shift+Digit1")
        );
        assert_eq!(to_tauri_combo("Alt+F7").as_deref(), Some("Alt+F7"));
        assert_eq!(to_tauri_combo("F5").as_deref(), Some("F5"));
        assert_eq!(
            to_tauri_combo("CommandOrControl+A").as_deref(),
            Some("CmdOrCtrl+KeyA")
        );
    }

    #[test]
    fn rejects_unknown_combos() {
        assert_eq!(to_tauri_combo("Cmd+Shift+Media"), None);
        assert_eq!(to_tauri_combo("Ctrl++"), None);
        assert_eq!(to_tauri_combo(""), None);
        assert_eq!(to_tauri_combo("Ctrl+Shift+Alt+F1"), None);
    }
}
