//! Piper TTS runner with immediate, orphan-free cancellation.
//!
//! The server spawns `tiklive-native tts` and kills it on skip/clear. Killing the native
//! process must also kill the `piper.exe` child it started — otherwise a stream of
//! cancelled requests would leave a pile of CPU-eating orphans. On Windows the child is
//! bound to a kill-on-close Job Object, so the OS reaps it even when our process is
//! terminated abruptly. On Unix we put the child in its own process group and kill that
//! group from SIGTERM/SIGINT handlers before exiting.
//!
//! Everything else (voice paths, sanitization, length scale clamping) stays in
//! TypeScript; this module only runs the binary and forwards stdin to it.

use std::io::Write;
use std::process::{Child, Command, Stdio};

#[cfg(unix)]
use std::sync::atomic::{AtomicU32, Ordering};

/// The piper child currently attached to cancellation handling (Unix only; Windows
/// relies on the Job Object, which works without a signal handler).
#[cfg(unix)]
static CHILD_PGID: AtomicU32 = AtomicU32::new(0);

#[derive(Debug, Clone)]
pub struct TtsRequest {
    pub piper: String,
    pub model: String,
    pub config: String,
    pub espeak_data: String,
    pub length_scale: f64,
    pub output: String,
    pub text: String,
}

pub struct TtsFailure {
    pub message: String,
}

/// Same clamps as PiperTts.ts (`0.5..=2`) and the same Piper arguments.
pub fn piper_args(request: &TtsRequest) -> Vec<String> {
    vec![
        "--model".to_string(),
        request.model.clone(),
        "--config".to_string(),
        request.config.clone(),
        "--output_file".to_string(),
        request.output.clone(),
        "--espeak_data".to_string(),
        request.espeak_data.clone(),
        "--length_scale".to_string(),
        format!("{:.3}", request.length_scale.clamp(0.5, 2.0)),
        "--quiet".to_string(),
    ]
}

pub fn run_piper(request: &TtsRequest) -> Result<(), TtsFailure> {
    let fail = |message: String| TtsFailure { message };

    if !std::path::Path::new(&request.piper).exists() {
        return Err(fail(format!("Piper no está instalado en {}", request.piper)));
    }

    #[cfg(unix)]
    install_signal_handlers();

    let mut command = Command::new(&request.piper);
    command
        .args(piper_args(request))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    configure_no_window(&mut command);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Err(fail(format!("No se pudo iniciar Piper: {error}"))),
    };

    attach_cancellation(&mut child);

    if let Some(mut stdin) = child.stdin.take() {
        // A closed stdin after a kill is normal cancellation noise, not a failure.
        let _ = stdin.write_all(request.text.as_bytes());
        let _ = stdin.write_all(b"\n");
        let _ = stdin.flush();
    }

    let status = child
        .wait()
        .map_err(|error| fail(format!("Fallo al esperar a Piper: {error}")))?;

    if !status.success() {
        let stderr = child
            .stderr
            .as_mut()
            .map(|pipe| {
                let mut buffer = Vec::new();
                use std::io::Read;
                let _ = pipe.take(4096).read_to_end(&mut buffer);
                String::from_utf8_lossy(&buffer).trim().to_string()
            })
            .unwrap_or_default();
        let code = status.code().map(|c| c.to_string()).unwrap_or_else(|| "signal".into());
        return Err(fail(if stderr.is_empty() {
            format!("Piper exited with code {code}")
        } else {
            stderr
        }));
    }

    finish_cancellation(&mut child);
    Ok(())
}

#[cfg(windows)]
fn configure_no_window(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn configure_no_window(_command: &mut Command) {}

/// Bind the child to the cancellation mechanism for this platform.
#[cfg(windows)]
fn attach_cancellation(child: &mut Child) {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
        JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    // The job handle lives in a thread-local so it stays open while the child runs and
    // is closed in finish_cancellation (or leaked on an abrupt process kill, which is
    // exactly what triggers KILL_ON_JOB_CLOSE).
    let unsafe_setup = || -> Option<HANDLE> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, child.id());
            if process.is_null() {
                CloseHandle(job);
                return None;
            }
            let assigned = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if assigned == 0 {
                CloseHandle(job);
                return None;
            }
            Some(job)
        }
    };

    let job = unsafe_setup();
    JOB_HANDLE.with(|slot| {
        *slot.borrow_mut() = job;
    });
}

#[cfg(windows)]
thread_local! {
    static JOB_HANDLE: std::cell::RefCell<Option<windows_sys::Win32::Foundation::HANDLE>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(windows)]
fn finish_cancellation(_child: &mut Child) {
    use windows_sys::Win32::Foundation::CloseHandle;
    JOB_HANDLE.with(|slot| {
        if let Some(job) = slot.borrow_mut().take() {
            unsafe {
                // The child already exited, so closing only releases the job itself.
                CloseHandle(job);
            }
        }
    });
}

#[cfg(unix)]
fn attach_cancellation(child: &mut Child) {
    // The child keeps our pgid unless the command set one; store its pid and kill the
    // whole group of the child on cancellation signals (see install_signal_handlers).
    CHILD_PGID.store(child.id(), Ordering::SeqCst);
}

#[cfg(unix)]
fn finish_cancellation(_child: &mut Child) {
    CHILD_PGID.store(0, Ordering::SeqCst);
}

#[cfg(unix)]
fn install_signal_handlers() {
    use std::sync::Once;
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        extern "C" fn handler(_sig: libc::c_int) {
            let pid = CHILD_PGID.swap(0, Ordering::SeqCst);
            if pid > 0 {
                unsafe {
                    // Same group as the child (we did not change it), so this reaches Piper.
                    libc::killpg(pid, libc::SIGKILL);
                }
            }
            unsafe {
                libc::_exit(143);
            }
        }
        unsafe {
            libc::signal(libc::SIGTERM, handler as *const () as libc::sighandler_t);
            libc::signal(libc::SIGINT, handler as *const () as libc::sighandler_t);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> TtsRequest {
        TtsRequest {
            piper: "piper".into(),
            model: "voices/es_MX-claude-high.onnx".into(),
            config: "voices/es_MX-claude-high.onnx.json".into(),
            espeak_data: "espeak-ng-data".into(),
            length_scale: 1.0,
            output: "/tmp/out.wav".into(),
            text: "hola".into(),
        }
    }

    #[test]
    fn builds_piper_args_like_the_typescript_runner() {
        let args = piper_args(&request());
        assert_eq!(
            args,
            vec![
                "--model",
                "voices/es_MX-claude-high.onnx",
                "--config",
                "voices/es_MX-claude-high.onnx.json",
                "--output_file",
                "/tmp/out.wav",
                "--espeak_data",
                "espeak-ng-data",
                "--length_scale",
                "1.000",
                "--quiet",
            ]
        );
    }

    #[test]
    fn clamps_length_scale_to_piper_bounds() {
        let mut req = request();
        req.length_scale = 9.0;
        assert_eq!(piper_args(&req)[9], "2.000");
        req.length_scale = 0.1;
        assert_eq!(piper_args(&req)[9], "0.500");
    }

    #[test]
    fn reports_missing_piper_binary() {
        let mut req = request();
        req.piper = "definitely-not-here-tiklive".into();
        let error = run_piper(&req).expect_err("missing piper must fail");
        assert!(error.message.contains("Piper no está instalado"));
    }
}
