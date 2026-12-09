// In-app updates (Configuración → Actualizaciones).
//
// The server sidecar downloads the installer into the system temp dir through the
// /api/updates routes; this command is the only piece that may touch the OS: it launches
// the installer detached (NSIS `/S` or `msiexec /passive`) and then exits the app so the
// installer can replace the binaries. Exiting runs RunEvent::Exit, which kills the
// sidecar through the existing stop_sidecar path.

use std::path::{Path, PathBuf};

/// Script injected into the dashboard webview. It exposes a tiny `window.__tikliveTauri`
/// handle; shell.js turns it into the full `window.tikliveDesktop` bridge. IPC from a
/// remote (http://127.0.0.1) origin requires the `remote` block in capabilities/default.json
/// plus `withGlobalTauri` in tauri.conf.json.
const BRIDGE_SCRIPT: &str = r#"
(() => {
  if (window.__tikliveTauri) return;
  const invoke = (command, args) => {
    const core = window.__TAURI__ && window.__TAURI__.core;
    if (core && typeof core.invoke === "function") return core.invoke(command, args);
    const internals = window.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === "function") return Promise.resolve(internals.invoke(command, args));
    return Promise.reject(new Error("Tauri IPC no disponible"));
  };
  window.__tikliveTauri = { invoke, platform: "__TIKLIVE_PLATFORM__" };
})();
"#;

/// Electron-style platform name; the overlay JS compares against "win32"/"darwin".
fn platform_label() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

pub fn bridge_script() -> String {
    BRIDGE_SCRIPT.replace("__TIKLIVE_PLATFORM__", platform_label())
}

/// Normalizes a directory for comparison: lowercase, without trailing separators.
/// Windows paths differ only by case/redundant separators in practice here.
fn normalize_dir(path: &Path) -> String {
    let text = path.to_string_lossy().to_lowercase();
    text.trim_end_matches(['/', '\\']).to_string()
}

/// Pure planner: which program + args silently install this package, if we accept it at all.
/// Hard guards (the temp dir comes from our own server download; these keep a compromised
/// or confused page from invoking arbitrary executables):
/// - the file must exist;
/// - it must sit directly in the system temp dir;
/// - its name must contain "tiklive";
/// - `*.exe` (NSIS, silent `/S`) or `*.msi` (`msiexec /i /passive`) only.
pub fn installer_command(path: &Path) -> Result<(String, Vec<String>), String> {
    if !path.is_file() {
        return Err("El instalador no existe o no es un archivo".to_string());
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !file_name.contains("tiklive") {
        return Err("El archivo no parece un instalador de TikLive".to_string());
    }
    let parent_matches = path
        .parent()
        .map(|parent| normalize_dir(parent) == normalize_dir(&std::env::temp_dir()))
        .unwrap_or(false);
    if !parent_matches {
        return Err("El instalador debe estar en la carpeta temporal del sistema".to_string());
    }
    if file_name.ends_with(".exe") {
        let exe = path.to_string_lossy().into_owned();
        Ok((
            "cmd".to_string(),
            vec!["/C".to_string(), "start".to_string(), String::new(), exe, "/S".to_string()],
        ))
    } else if file_name.ends_with(".msi") {
        let msi = path.to_string_lossy().into_owned();
        Ok((
            "msiexec".to_string(),
            vec!["/i".to_string(), msi, "/passive".to_string()],
        ))
    } else {
        Err("Solo se admiten instaladores .exe o .msi".to_string())
    }
}

/// Launches the downloaded installer and quits the app so the install can replace files.
#[tauri::command]
pub fn install_update_package(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let candidate = PathBuf::from(&path);
    let (program, args) = installer_command(&candidate)?;
    let mut command = std::process::Command::new(&program);
    command.args(&args);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP: no console flash, and the installer
        // keeps running when this process tree goes down.
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000 | 0x0000_0200);
    }
    let child = command
        .spawn()
        .map_err(|error| format!("No se pudo iniciar el instalador: {error}"))?;
    // Do not wait for it: the installer outlives the app. Give the IPC reply a moment to
    // reach the page, then exit (this kills the sidecar via stop_sidecar).
    std::mem::forget(child);
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(600));
        app.exit(0);
    });
    Ok(format!("Instalador iniciado: {}", candidate.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_installer(name: &str) -> PathBuf {
        let dir = std::env::temp_dir();
        let path = dir.join(name);
        std::fs::write(&path, b"placeholder").expect("write temp installer");
        path
    }

    #[test]
    fn rejects_missing_file() {
        let path = std::env::temp_dir().join("tiklive-does-not-exist-setup.exe");
        let error = installer_command(&path).unwrap_err();
        assert!(error.contains("no existe"), "{error}");
    }

    #[test]
    fn rejects_foreign_names() {
        let path = temp_installer("notourapp-setup.exe");
        let error = installer_command(&path).unwrap_err();
        assert!(error.contains("TikLive"), "{error}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn rejects_other_extensions() {
        let path = temp_installer("tiklive-notes.txt");
        let error = installer_command(&path).unwrap_err();
        assert!(error.contains(".exe o .msi"), "{error}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn rejects_paths_outside_temp() {
        let path = PathBuf::from(std::env::current_dir().unwrap().join("tiklive-setup.exe"));
        // The file does not exist here, so we hit the existence guard first; that is fine
        // because both guards reject the call. Use a real file in the project dir instead.
        if !path.is_file() {
            std::fs::write(&path, b"x").unwrap();
        }
        let error = installer_command(&path).unwrap_err();
        let _ = std::fs::remove_file(&path);
        assert!(error.contains("temporal") || error.contains("no existe"), "{error}");
    }

    #[test]
    fn nsis_exe_runs_silent_via_start() {
        let path = temp_installer("tiklive-test-setup.exe");
        let (program, args) = installer_command(&path).expect("exe accepted");
        assert_eq!(program, "cmd");
        assert_eq!(args.first().map(String::as_str), Some("/C"));
        assert_eq!(args.get(1).map(String::as_str), Some("start"));
        assert_eq!(args.get(2).map(String::as_str), Some(""));
        assert!(args.get(3).map(|a| a.ends_with("tiklive-test-setup.exe")).unwrap_or(false));
        assert_eq!(args.last().map(String::as_str), Some("/S"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn msi_runs_msiexec_passive() {
        let path = temp_installer("tiklive-test.msi");
        let (program, args) = installer_command(&path).expect("msi accepted");
        assert_eq!(program, "msiexec");
        assert_eq!(args.first().map(String::as_str), Some("/i"));
        assert!(args.get(1).map(|a| a.ends_with("tiklive-test.msi")).unwrap_or(false));
        assert_eq!(args.last().map(String::as_str), Some("/passive"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn bridge_script_embeds_platform() {
        let script = bridge_script();
        assert!(script.contains("window.__tikliveTauri"));
        assert!(!script.contains("__TIKLIVE_PLATFORM__"));
        assert!(script.contains(platform_label()));
    }
}
