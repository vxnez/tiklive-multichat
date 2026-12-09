//! The floating HUD has two moving parts that must stay in sync: the commands the
//! native shell exposes and the ACL that authorizes them.
//!
//! Tauri v2 rejects a command that is not listed in a permission set, so a command
//! added to `invoke_handler` without a matching entry in `permissions/tiklive.toml`
//! simply does not work from the dashboard. These tests read the ACL as it is
//! shipped and check that every HUD command is authorized in every permission set.

const PERMISSIONS: &str = include_str!("../permissions/tiklive.toml");
const HUD_SOURCE: &str = include_str!("../src/hud.rs");

/// Every HUD command the dashboard and the overlay may call.
const HUD_COMMANDS: &[&str] = &[
    // Window lifecycle
    "hud_show",
    "hud_hide",
    "hud_toggle",
    // Geometry and appearance
    "hud_set_position",
    "hud_get_position",
    "hud_set_click_through",
    "hud_get_click_through",
    "hud_set_opacity",
    "hud_get_opacity",
    "hud_set_auto_show_on_minimize",
    "hud_get_auto_show_on_minimize",
    "hud_set_always_on_top",
    "hud_get_always_on_top",
    // Full configuration
    "hud_get_settings",
    "hud_get_config",
    "hud_save_config",
    "hud_refresh",
    "hud_restart",
    "hud_reset_defaults",
    "hud_set_filters",
    "hud_get_filters",
    "hud_set_custom_html",
    "hud_set_custom_css",
    "hud_set_custom_js",
];

/// Splits the ACL into its permission sets and returns the commands each one allows.
fn allowed_commands_per_set() -> Vec<(String, Vec<String>)> {
    let mut sets: Vec<(String, Vec<String>)> = Vec::new();
    let mut identifier = String::new();
    let mut commands: Vec<String> = Vec::new();
    let mut in_commands = false;

    for line in PERMISSIONS.lines() {
        let line = line.trim();
        if line == "[[permission]]" {
            if !identifier.is_empty() {
                sets.push((identifier.clone(), commands.clone()));
            }
            identifier = String::new();
            commands.clear();
            in_commands = false;
            continue;
        }
        if let Some(rest) = line.strip_prefix("identifier") {
            if let Some(value) = rest.split('=').nth(1) {
                identifier = value.trim().trim_matches('"').to_string();
            }
            continue;
        }
        if line.starts_with("commands.allow") {
            in_commands = true;
            continue;
        }
        if in_commands {
            if line.starts_with(']') {
                in_commands = false;
                continue;
            }
            for part in line.split(',') {
                let value = part.trim().trim_matches('"').trim();
                if value.is_empty() {
                    continue;
                }
                commands.push(value.to_string());
            }
        }
    }
    if !identifier.is_empty() {
        sets.push((identifier, commands));
    }
    sets
}

#[test]
fn the_acl_declares_both_permission_sets() {
    let identifiers: Vec<String> = allowed_commands_per_set()
        .into_iter()
        .map(|(identifier, _)| identifier)
        .collect();
    assert!(
        identifiers.iter().any(|id| id == "allow-tiklive-app"),
        "the allow-tiklive-app permission set is missing: {identifiers:?}"
    );
    assert!(
        identifiers.iter().any(|id| id == "default"),
        "the default permission set is missing: {identifiers:?}"
    );
}

#[test]
fn every_permission_set_authorizes_every_hud_command() {
    let sets = allowed_commands_per_set();
    assert!(sets.len() >= 2, "the ACL must declare every permission set");
    for (identifier, commands) in sets {
        for command in HUD_COMMANDS {
            assert!(
                commands.iter().any(|allowed| allowed == command),
                "the permission set {identifier} does not authorize {command}"
            );
        }
    }
}

#[test]
fn the_lifecycle_commands_are_authorized() {
    // These three are the recovery path for a suspended or clipped overlay.
    for command in ["hud_refresh", "hud_restart", "hud_reset_defaults"] {
        assert!(
            PERMISSIONS.contains(&format!("\"{command}\"")),
            "{command} is not authorized in permissions/tiklive.toml"
        );
    }
}

#[test]
fn the_configuration_is_persisted_in_its_own_file() {
    assert!(
        HUD_SOURCE.contains("hud-config.json"),
        "the HUD configuration must be persisted in hud-config.json"
    );
}

#[test]
fn saving_the_configuration_rebuilds_a_missing_overlay() {
    // "Activar HUD flotante" has to work even after the user closed the overlay, so the
    // window is created again when it is gone.
    let apply = HUD_SOURCE
        .split("async fn apply_settings_to_window")
        .nth(1)
        .expect("apply_settings_to_window is missing");
    let body = apply.split("pub async fn hud_refresh").next().unwrap_or_default();
    assert!(
        body.contains("configure_hud_window"),
        "saving the configuration must rebuild the overlay when the window is gone"
    );
}

#[test]
fn refreshing_the_overlay_always_reloads_the_webview() {
    // A suspended WebView2 keeps rendering a stale page: the refresh must navigate
    // every time, not only when the URL changed.
    let refresh = HUD_SOURCE
        .split("pub async fn hud_refresh")
        .nth(1)
        .expect("hud_refresh is missing");
    let body = refresh.split("pub async fn hud_restart").next().unwrap_or_default();
    assert!(
        body.contains("navigate("),
        "hud_refresh must always navigate to reload the webview"
    );
}
