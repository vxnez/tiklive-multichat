//! Server sidecar lifecycle. In a packaged build the sidecar is a `bun build --compile`
//! executable (`tiklive-server[.exe]`, see `scripts/build-binaries.ts`) found in the app
//! resources or pointed to by `TIKLIVE_SIDECAR`. In development it falls back to running
//! `packages/server/src/bin.ts` through the `bun` on PATH — the same command as
//! `bun run start`, so the hybrid shell works before any sidecar is packaged.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use tauri::Manager;

/// CLI passed to every sidecar flavor: loopback bind, desktop port, dedicated data dir.
fn server_args(port: u16, data_dir: &Path) -> Vec<String> {
    vec![
        "--host".to_string(),
        "127.0.0.1".to_string(),
        "--port".to_string(),
        port.to_string(),
        "--data-dir".to_string(),
        data_dir.display().to_string(),
    ]
}

#[cfg(windows)]
fn exe(name: &str) -> String {
    format!("{name}.exe")
}

#[cfg(not(windows))]
fn exe(name: &str) -> String {
    name.to_string()
}

fn configure_no_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// Starts the sidecar process. Never shows a console window on Windows.
pub fn start(app: &tauri::AppHandle, port: u16, data_dir: &Path) -> Result<Child, String> {
    let mut command = resolve_command(app, port, data_dir)?;
    configure_no_console(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        // Keep stderr attached in dev (console visible); in packaged builds there is no
        // console and the writes are simply discarded.
        .stderr(Stdio::inherit());
    command
        .spawn()
        .map_err(|e| format!("could not launch the tiklive server sidecar: {e}"))
}

fn resolve_command(app: &tauri::AppHandle, port: u16, data_dir: &Path) -> Result<Command, String> {
    // 1. Explicit override (used by scripts and by custom installs).
    if let Ok(path) = std::env::var("TIKLIVE_SIDECAR") {
        let path = Path::new(&path);
        if path.is_file() {
            let mut command = Command::new(path);
            command.args(server_args(port, data_dir));
            return Ok(command);
        }
    }

    // 2. Packaged layouts: `bundle.externalBin` installs `tiklive-server[.exe]` next to
    //    the app executable; `bundle.resources` historically put it in the resource dir
    //    (root or bin/). Check all of them.
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(current) = std::env::current_exe() {
        if let Some(dir) = current.parent() {
            candidates.push(dir.join(exe("tiklive-server")));
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join(exe("tiklive-server")));
        candidates.push(resource_dir.join("bin").join(exe("tiklive-server")));
    }
    for candidate in candidates {
        if candidate.is_file() {
            let mut command = Command::new(candidate);
            command.args(server_args(port, data_dir));
            return Ok(command);
        }
    }

    // 3. Development fallback: run the repo server through bun.
    let bun = std::env::var("TIKLIVE_BUN").unwrap_or_else(|_| "bun".to_string());
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .ok_or("unexpected manifest layout")?;
    let entry = repo_root
        .join("packages")
        .join("server")
        .join("src")
        .join("bin.ts");
    if !entry.is_file() {
        return Err(format!(
            "no sidecar found: set TIKLIVE_SIDECAR, build scripts/build-binaries.ts, \
             or run `bun run build:binaries`; expected entry {entry:?}"
        ));
    }
    let mut command = Command::new(bun);
    command.current_dir(repo_root).args([
        "--conditions=@tiklive/source".to_string(),
        entry.display().to_string(),
        "--static".to_string(),
        repo_root
            .join("examples")
            .join("overlays")
            .display()
            .to_string(),
    ]);
    command.args(server_args(port, data_dir));
    Ok(command)
}

/// True once `GET /api/health` answers 200 on the sidecar port.
pub fn probe_health(port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/api/health");
    ureq::get(&url)
        .timeout(Duration::from_millis(700))
        .call()
        .map(|response| response.status() == 200)
        .unwrap_or(false)
}

/// Polls the health endpoint until the server answers or `timeout` elapses.
pub fn wait_for_health(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if probe_health(port) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_args_target_loopback() {
        let args = server_args(8090, Path::new("/tmp/data"));
        let joined = args.join(" ");
        assert!(joined.contains("--host 127.0.0.1"));
        assert!(joined.contains("--port 8090"));
        assert!(joined.contains("--data-dir"));
    }

    #[test]
    fn health_probe_is_false_when_nothing_listens() {
        // Port 1 is never a tiklive server; this guards against hangs more than logic.
        assert!(!probe_health(1));
    }
}
