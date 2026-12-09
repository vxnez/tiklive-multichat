//! Server sidecar lifecycle. In a packaged build the sidecar is a `bun build --compile`
//! executable (`tiklive-server[.exe]`, see `scripts/build-binaries.ts`) found in the app
//! resources or pointed to by `TIKLIVE_SIDECAR`. In development it falls back to running
//! `packages/server/src/bin.ts` through the `bun` on PATH — the same command as
//! `bun run start`, so the hybrid shell works before any sidecar is packaged.
//!
//! The boot sequence is resilient: it walks a range of ports, and if every one of them is
//! busy it asks the OS for an ephemeral port (`TIKLIVE_PORT=0`). A port is only accepted
//! after the sidecar reported the port it bound to (`TIKLIVE_READY_PORT=`) *and* the HTTP
//! health endpoint answered 200 on that port.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::Manager;

/// CLI passed to every sidecar flavor: loopback bind, optional desktop port, dedicated
/// data dir. Without `--port` the sidecar reads `TIKLIVE_PORT` from the environment,
/// where `0` means "bind an ephemeral port".
fn server_args(port: Option<u16>, data_dir: &Path) -> Vec<String> {
    let mut args = vec!["--host".to_string(), "127.0.0.1".to_string()];
    if let Some(port) = port {
        args.push("--port".to_string());
        args.push(port.to_string());
    }
    args.push("--data-dir".to_string());
    args.push(data_dir.display().to_string());
    args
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
const PORT_RANGE_END: u16 = 8120;

/// How long a single port attempt may take before the next one is tried.
const PORT_ATTEMPT_TIMEOUT: Duration = Duration::from_millis(4000);
/// How long the whole boot sequence may take (all ports plus the ephemeral fallback).
const BOOT_TIMEOUT: Duration = Duration::from_millis(30000);
/// Poll interval while waiting for the sidecar to bind and answer.
const POLL_INTERVAL: Duration = Duration::from_millis(60);

/// State shared between the boot thread and Tauri commands for server boot diagnostics.
#[derive(Clone, Default)]
pub struct ServerBootState {
    /// The port the server actually bound to (after fallback), or 0 if not yet known.
    port: Arc<Mutex<Option<u16>>>,
    /// Port reported by the sidecar itself (`TIKLIVE_READY_PORT=`), before any fallback.
    ready_port: Arc<Mutex<Option<u16>>>,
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
            ready_port: Arc::new(Mutex::new(None)),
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

    /// Port the sidecar announced when it bound the socket.
    pub fn set_ready_port(&self, port: u16) {
        if let Ok(mut p) = self.ready_port.lock() {
            *p = Some(port);
        }
    }

    pub fn get_ready_port(&self) -> Option<u16> {
        self.ready_port.lock().ok().and_then(|p| *p)
    }

    pub fn clear_ready_port(&self) {
        if let Ok(mut p) = self.ready_port.lock() {
            *p = None;
        }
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

/// True when the captured output says the port was already taken.
fn is_address_in_use(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    message.contains("eaddrinuse")
        || message.contains("address already in use")
        || (message.contains("puerto") && message.contains("en uso"))
        || (message.contains("port") && message.contains("in use"))
        || message.contains("only one usage of each socket address")
}

/// True when nothing is listening on `port` yet.
///
/// The check is local and instant, so a busy port is skipped in milliseconds instead of
/// paying the sidecar startup time for every candidate. It is only a hint: the sidecar
/// still reports `EADDRINUSE` and the loop moves on.
fn is_port_available(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// Starts the sidecar process with automatic port fallback.
/// Returns the actual port the server bound to.
pub fn start_with_fallback(
    app: &tauri::AppHandle,
    preferred_port: u16,
    data_dir: &Path,
    boot_state: &ServerBootState,
) -> Result<(Child, u16), String> {
    start_with_fallback_with(
        |port| resolve_command(app, port, data_dir),
        preferred_port,
        boot_state,
    )
}

/// Core of the boot sequence, with the sidecar command built by a closure.
///
/// Splitting the command creation out keeps the port fallback testable without a
/// running Tauri application: the cold boot test points the closure at the compiled
/// `tiklive-server` binary.
fn start_with_fallback_with<F>(
    mut make_command: F,
    preferred_port: u16,
    boot_state: &ServerBootState,
) -> Result<(Child, u16), String>
where
    F: FnMut(Option<u16>) -> Result<Command, String>,
{
    let deadline = Instant::now() + BOOT_TIMEOUT;
    let last_port = PORT_RANGE_END.max(preferred_port);
    let mut last_error = String::new();

    for port in preferred_port..=last_port {
        if Instant::now() >= deadline {
            break;
        }
        boot_state.set_exited_direct(false);
        boot_state.set_exit_code_direct(None);
        boot_state.clear_ready_port();

        // Cheap pre-check: a busy port is skipped without paying the sidecar startup.
        if !is_port_available(port) {
            last_error = format!("el puerto {port} ya está en uso");
            boot_state.append_output(&format!("Puerto {port} ocupado, probando siguiente..."));
            continue;
        }

        boot_state.append_output(&format!("Intentando puerto {port}..."));

        match try_start_on_port(&mut make_command, Some(port), boot_state) {
            Ok(child) => {
                let bound = boot_state.get_ready_port().unwrap_or(port);
                boot_state.set_port(bound);
                boot_state.append_output(&format!("Servidor iniciado en puerto {bound}"));
                return Ok((child, bound));
            }
            Err(e) => {
                last_error = e;
                boot_state.append_output(&format!("Puerto {port} falló: {last_error}"));

                if is_address_in_use(&last_error) {
                    boot_state.append_output(&format!("Puerto {port} ocupado, probando siguiente..."));
                    continue;
                }

                // Any other error is fatal: the sidecar itself is broken.
                boot_state.set_error(last_error.clone());
                return Err(last_error);
            }
        }
    }

    // Last resort: let the OS pick a free port (TIKLIVE_PORT=0).
    if Instant::now() < deadline {
        boot_state.append_output("Todos los puertos ocupados, pidiendo un puerto efímero...");
        boot_state.set_exited_direct(false);
        boot_state.set_exit_code_direct(None);
        boot_state.clear_ready_port();
        match try_start_on_port(&mut make_command, None, boot_state) {
            Ok(child) => {
                if let Some(bound) = boot_state.get_ready_port() {
                    boot_state.set_port(bound);
                    boot_state.append_output(&format!("Servidor iniciado en puerto efímero {bound}"));
                    return Ok((child, bound));
                }
                last_error = "el servidor no informó el puerto efímero que usó".to_string();
            }
            Err(e) => {
                last_error = e;
            }
        }
    }

    let final_error = format!(
        "No se pudo iniciar el servidor: puertos {PORT_RANGE_START}-{PORT_RANGE_END} ocupados \
         y el puerto efímero falló. Último error: {last_error}"
    );
    boot_state.set_error(final_error.clone());
    Err(final_error)
}

/// Spawns the sidecar on `port` (or on an ephemeral port when `None`) and waits until it
/// reports the port it bound to and answers the health check.
fn try_start_on_port<F>(
    make_command: &mut F,
    port: Option<u16>,
    boot_state: &ServerBootState,
) -> Result<Child, String>
where
    F: FnMut(Option<u16>) -> Result<Command, String>,
{
    let mut command = make_command(port)?;
    configure_no_console(&mut command);

    // The port travels through both env vars so every sidecar flavor honors it.
    // `0` asks the OS for an ephemeral port.
    let port_value = port.map(|p| p.to_string()).unwrap_or_else(|| "0".to_string());
    command.env("TIKLIVE_PORT", &port_value);
    command.env("PORT", &port_value);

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
                    if let Some(value) = line.strip_prefix("TIKLIVE_READY_PORT=") {
                        if let Ok(ready_port) = value.trim().parse::<u16>() {
                            boot_state.set_ready_port(ready_port);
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

    let deadline = Instant::now() + PORT_ATTEMPT_TIMEOUT;
    loop {
        // The sidecar only prints TIKLIVE_READY_PORT when it really bound the socket, so a
        // busy port can never be mistaken for a healthy one.
        if let Some(bound) = boot_state.get_ready_port() {
            if probe_health(bound) {
                return Ok(child);
            }
        }

        match child.try_wait() {
            Ok(Some(exit_status)) => {
                let code = exit_status.code();
                // Give the reader threads a moment to flush the last lines.
                std::thread::sleep(Duration::from_millis(60));
                let output = boot_state.get_output();
                boot_state.set_exit_code_direct(code);
                return Err(format!(
                    "sidecar exited immediately with code {code:?}: {}",
                    output.trim()
                ));
            }
            Ok(None) => {}
            Err(e) => {
                return Err(format!("failed to check sidecar status: {e}"));
            }
        }

        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let output = boot_state.get_output();
            return Err(format!(
                "the sidecar did not answer on port {:?} within {} ms: {}",
                port,
                PORT_ATTEMPT_TIMEOUT.as_millis(),
                output.trim()
            ));
        }

        std::thread::sleep(POLL_INTERVAL);
    }
}

fn resolve_command(app: &tauri::AppHandle, port: Option<u16>, data_dir: &Path) -> Result<Command, String> {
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
        std::thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_args_target_loopback() {
        let args = server_args(Some(8090), Path::new("/tmp/data"));
        let joined = args.join(" ");
        assert!(joined.contains("--host 127.0.0.1"));
        assert!(joined.contains("--port 8090"));
        assert!(joined.contains("--data-dir"));
    }

    #[test]
    fn server_args_without_port_omits_the_flag() {
        let args = server_args(None, Path::new("/tmp/data"));
        let joined = args.join(" ");
        assert!(!joined.contains("--port"));
        assert!(joined.contains("--host 127.0.0.1"));
        assert!(joined.contains("--data-dir"));
    }

    #[test]
    fn busy_ports_are_detected_in_every_language() {
        assert!(is_address_in_use("Error: listen EADDRINUSE: address already in use 127.0.0.1:8090"));
        assert!(is_address_in_use("Address already in use"));
        assert!(is_address_in_use("el puerto 8090 ya está en uso"));
        assert!(is_address_in_use("port 8090 is already in use"));
        assert!(!is_address_in_use("sidecar exited immediately with code 1"));
    }

    #[test]
    fn health_probe_is_false_when_nothing_listens() {
        // Port 1 is never a tiklive server; this guards against hangs more than logic.
        assert!(!probe_health(1));
    }

    /// Locates the compiled sidecar used by the cold boot test.
    fn compiled_sidecar() -> Option<std::path::PathBuf> {
        let mut candidates: Vec<std::path::PathBuf> = Vec::new();
        if let Ok(path) = std::env::var("TIKLIVE_TEST_SIDECAR") {
            candidates.push(std::path::PathBuf::from(path));
        }
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        candidates.push(root.join("binaries").join(exe("tiklive-server-x86_64-pc-windows-msvc")));
        candidates.push(
            root.join("..").join("..").join("..").join("dist").join("bin").join(exe("tiklive-windows-x64")),
        );
        candidates.into_iter().find(|candidate| candidate.is_file())
    }

    /// Cold boot test: with the preferred port blocked by another process, the sidecar
    /// must still come up on the next free port and answer the health check.
    #[test]
    fn cold_boot_skips_a_blocked_port() {
        let Some(sidecar) = compiled_sidecar() else {
            eprintln!("skipping cold boot test: no compiled sidecar found");
            return;
        };

        // Block the preferred port the same way a busy service would. When the port is
        // already taken by another program (a previous instance, for instance) that
        // process is the blocker and nothing has to be bound here.
        let blocker = std::net::TcpListener::bind(("127.0.0.1", PORT_RANGE_START)).ok();
        assert!(
            !is_port_available(PORT_RANGE_START),
            "the preferred port should look busy"
        );

        let data_dir = std::env::temp_dir().join("tiklive-cold-boot");
        std::fs::create_dir_all(&data_dir).expect("temp data dir");

        let boot_state = ServerBootState::new();
        let sidecar_for_command = sidecar.clone();
        let data_dir_for_command = data_dir.clone();
        let started_at = Instant::now();
        let result = start_with_fallback_with(
            move |port| {
                let mut command = Command::new(&sidecar_for_command);
                command.args(server_args(port, &data_dir_for_command));
                Ok(command)
            },
            PORT_RANGE_START,
            &boot_state,
        );
        let elapsed = started_at.elapsed();

        let (mut child, port) = match result {
            Ok(value) => value,
            Err(error) => panic!("cold boot failed: {error}\noutput: {}", boot_state.get_output()),
        };

        assert_ne!(port, PORT_RANGE_START, "the blocked port must not be used");
        assert!(probe_health(port), "the sidecar must answer the health check on {port}");
        assert!(
            elapsed < Duration::from_secs(2),
            "the boot must be fast, took {elapsed:?}"
        );

        let _ = child.kill();
        let _ = child.wait();
        drop(blocker);
    }

    /// Cold boot test: with the whole range blocked the sidecar must ask the OS for an
    /// ephemeral port and still answer the health check on it.
    #[test]
    fn cold_boot_falls_back_to_an_ephemeral_port() {
        let Some(sidecar) = compiled_sidecar() else {
            eprintln!("skipping cold boot test: no compiled sidecar found");
            return;
        };

        // Block every port of the range.
        let mut blockers: Vec<std::net::TcpListener> = Vec::new();
        for port in PORT_RANGE_START..=PORT_RANGE_END {
            if let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", port)) {
                blockers.push(listener);
            }
        }
        assert!(
            !is_port_available(PORT_RANGE_START),
            "the range should look busy"
        );

        let data_dir = std::env::temp_dir().join("tiklive-cold-boot-ephemeral");
        std::fs::create_dir_all(&data_dir).expect("temp data dir");

        let boot_state = ServerBootState::new();
        let sidecar_for_command = sidecar.clone();
        let data_dir_for_command = data_dir.clone();
        let result = start_with_fallback_with(
            move |port| {
                let mut command = Command::new(&sidecar_for_command);
                command.args(server_args(port, &data_dir_for_command));
                Ok(command)
            },
            PORT_RANGE_START,
            &boot_state,
        );

        let (mut child, port) = match result {
            Ok(value) => value,
            Err(error) => panic!("cold boot failed: {error}\noutput: {}", boot_state.get_output()),
        };

        assert!(
            port > PORT_RANGE_END,
            "the server must land outside the blocked range, got {port}"
        );
        assert!(probe_health(port), "the sidecar must answer the health check on {port}");

        let _ = child.kill();
        let _ = child.wait();
        drop(blockers);
    }
}
