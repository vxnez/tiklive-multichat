//! Server sidecar lifecycle. In a packaged build the sidecar is a `bun build --compile`
//! executable (`tiklive-server[.exe]`, see `scripts/build-binaries.ts`) found in the app
//! resources or pointed to by `TIKLIVE_SIDECAR`. In development it falls back to running
//! `packages/server/src/bin.ts` through the `bun` on PATH — the same command as
//! `bun run start`, so the hybrid shell works before any sidecar is packaged.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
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

/// Port range for automatic fallback when the preferred port is busy.
const PORT_RANGE_START: u16 = 8090;
const PORT_RANGE_END: u16 = 8099;

/// State shared between the boot thread and Tauri commands for server boot diagnostics.
#[derive(Clone, Default)]
pub struct ServerBootState {
    /// The port the server actually bound to (after fallback), or 0 if not yet known.
    port: Arc<Mutex<Option<u16>>>,
    /// Last error message from the sidecar process, if any.
    error: Arc<Mutex<Option<String>>>,
    /// Captured stdout/stderr from the sidecar (last 5000 chars).
    output: Arc<Mutex<String>>,
    /// Whether the health check has passed.
    healthy: Arc<Mutex<bool>>,
    /// Whether the sidecar process has exited.
    exited: Arc<Mutex<bool>>,
    /// Exit code of the sidecar process, if exited.
    exit_code: Arc<Mutex<Option<i32>>>,
}

impl ServerBootState {
    pub fn new() -> Self {
        Self {
            port: Arc::new(Mutex::new(None)),
            error: Arc::new(Mutex::new(None)),
            output: Arc::new(Mutex::new(String::new())),
            healthy: Arc::new(Mutex::new(false)),
            exited: Arc::new(Mutex::new(false)),
            exit_code: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_port(&self, port: u16) {
        if let Ok(mut p) = self.port.lock() {
            *p = Some(port);
        }
    }

    pub fn get_port(&self) -> Option<u16> {
        self.port.lock().ok().and_then(|p| *p)
    }

    pub fn set_error(&self, error: String) {
        if let Ok(mut e) = self.error.lock() {
            *e = Some(error);
        }
    }

    pub fn get_error(&self) -> Option<String> {
        self.error.lock().ok().and_then(|e| e.clone())
    }

    pub fn clear_error(&self) {
        if let Ok(mut e) = self.error.lock() {
            *e = None;
        }
    }

    pub fn clear_port(&self) {
        if let Ok(mut p) = self.port.lock() {
            *p = None;
        }
    }

    pub fn set_healthy_direct(&self, healthy: bool) {
        if let Ok(mut h) = self.healthy.lock() {
            *h = healthy;
        }
    }

    pub fn set_exited_direct(&self, exited: bool) {
        if let Ok(mut e) = self.exited.lock() {
            *e = exited;
        }
    }

    pub fn set_exit_code_direct(&self, code: Option<i32>) {
        if let Ok(mut c) = self.exit_code.lock() {
            *c = code;
        }
    }

    pub fn clear_output(&self) {
        if let Ok(mut o) = self.output.lock() {
            o.clear();
        }
    }

    pub fn append_output(&self, line: &str) {
        if let Ok(mut o) = self.output.lock() {
            o.push_str(line);
            o.push('\n');
            // Keep only last 5000 chars
            if o.len() > 5000 {
                let excess = o.len() - 5000;
                o.drain(0..excess);
            }
        }
    }

    pub fn get_output(&self) -> String {
        self.output.lock().map(|o| o.clone()).unwrap_or_default()
    }

    pub fn set_healthy(&self, healthy: bool) {
        if let Ok(mut h) = self.healthy.lock() {
            *h = healthy;
        }
    }

    pub fn is_healthy(&self) -> bool {
        self.healthy.lock().map(|h| *h).unwrap_or(false)
    }

    pub fn set_exited(&self, exit_code: Option<i32>) {
        if let Ok(mut e) = self.exited.lock() {
            *e = true;
        }
        if let Ok(mut c) = self.exit_code.lock() {
            *c = exit_code;
        }
    }

    pub fn has_exited(&self) -> bool {
        self.exited.lock().map(|e| *e).unwrap_or(false)
    }

    pub fn get_exit_code(&self) -> Option<i32> {
        self.exit_code.lock().ok().and_then(|c| *c)
    }
}

/// Starts the sidecar process with automatic port fallback.
/// Returns the actual port the server bound to.
pub fn start_with_fallback(
    app: &tauri::AppHandle,
    preferred_port: u16,
    data_dir: &Path,
    boot_state: &ServerBootState,
) -> Result<(Child, u16), String> {
    let mut last_error = String::new();

    for port in preferred_port..=PORT_RANGE_END {
        boot_state.append_output(&format!("Intentando puerto {port}..."));
        
        match try_start_on_port(app, port, data_dir, boot_state) {
            Ok(child) => {
                boot_state.set_port(port);
                boot_state.append_output(&format!("Servidor iniciado en puerto {port}"));
                return Ok((child, port));
            }
            Err(e) => {
                last_error = e;
                boot_state.append_output(&format!("Puerto {port} falló: {last_error}"));
                
                // Check if it's an "address already in use" error
                if last_error.contains("EADDRINUSE") 
                    || last_error.contains("address already in use")
                    || last_error.contains("puerto") && last_error.contains("en uso")
                    || last_error.contains("port") && last_error.contains("in use") {
                    boot_state.append_output(&format!("Puerto {port} ocupado, probando siguiente..."));
                    continue;
                }
                
                // For other errors, don't try other ports
                boot_state.set_error(last_error.clone());
                return Err(last_error);
            }
        }
    }

    let final_error = format!("No se pudo iniciar el servidor: todos los puertos {PORT_RANGE_START}-{PORT_RANGE_END} están ocupados. Último error: {last_error}");
    boot_state.set_error(final_error.clone());
    Err(final_error)
}

fn try_start_on_port(
    app: &tauri::AppHandle,
    port: u16,
    data_dir: &Path,
    boot_state: &ServerBootState,
) -> Result<Child, String> {
    let mut command = resolve_command(app, port, data_dir)?;
    configure_no_console(&mut command);
    
    // Pass the port via both TIKLIVE_PORT and PORT env vars for the sidecar
    command.env("TIKLIVE_PORT", port.to_string());
    command.env("PORT", port.to_string());
    
    // Capture stdout and stderr for diagnostics
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command
        .spawn()
        .map_err(|e| format!("could not launch the tiklive server sidecar: {e}"))?;

    // Capture stdout in background and parse TIKLIVE_READY_PORT
    if let Some(stdout) = child.stdout.take() {
        let boot_state = boot_state.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                if let Ok(line) = line {
                    boot_state.append_output(&format!("[stdout] {line}"));
                    // Parse TIKLIVE_READY_PORT=<port> from stdout
                    if line.starts_with("TIKLIVE_READY_PORT=") {
                        if let Ok(ready_port) = line["TIKLIVE_READY_PORT=".len()..].parse::<u16>() {
                            boot_state.set_port(ready_port);
                        }
                    }
                }
            }
        });
    }

    // Capture stderr in background
    if let Some(stderr) = child.stderr.take() {
        let boot_state = boot_state.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            let reader = BufReader::new(stderr);
            for line in reader.lines() {
                if let Ok(line) = line {
                    boot_state.append_output(&format!("[stderr] {line}"));
                }
            }
        });
    }

    // Give it a moment to fail fast if port is in use
    std::thread::sleep(Duration::from_millis(500));

    // Check if process already exited
    match child.try_wait() {
        Ok(Some(exit_status)) => {
            let code = exit_status.code();
            boot_state.set_exited(code);
            return Err(format!(
                "sidecar exited immediately with code {:?}",
                code
            ));
        }
        Ok(None) => {
            // Still running, good
        }
        Err(e) => {
            return Err(format!("failed to check sidecar status: {e}"));
        }
    }

    Ok(child)
}

/// Starts the sidecar process. Never shows a console window on Windows.
/// Kept for backward compatibility - uses start_with_fallback internally.
pub fn start(app: &tauri::AppHandle, port: u16, data_dir: &Path) -> Result<Child, String> {
    // This is the old signature; we can't return the actual port here.
    // Use start_with_fallback for new code.
    let boot_state = ServerBootState::new();
    start_with_fallback(app, port, data_dir, &boot_state).map(|(child, _)| child)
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
