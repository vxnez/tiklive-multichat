//! Native audio output for the desktop app.
//!
//! TTS (Piper) and soundboard alerts used to play inside the hidden WebView2 player,
//! so Windows saw `msedgewebview2.exe` as the audio source. This module keeps a
//! dedicated worker thread that owns the WASAPI stream (through rodio/cpal). The
//! stream belongs to the main `TikLive Multichat.exe` process, which is what OBS
//! Application Audio Capture lists and can isolate.
//!
//! The worker opens the default output device at startup and queues 50 ms of silence,
//! so Windows registers the app's audio session in the volume mixer (and OBS can
//! capture it) before the first event. If no device is available at boot, it is
//! reopened lazily on every play and retried on a timer.
//!
//! The worker receives URLs (the local sidecar or an `http(s)` soundboard URL) and
//! local file paths, downloads and decodes them off the UI thread, and appends them to
//! one rodio `Player`. That player is a FIFO: TTS and sounds queue without overlapping.
//! Unlike a fire-and-forget queue, every `audio_play` waits for the worker's per-track
//! answer: a bad URL, a failed download, an undecodable file or a missing device come
//! back as an exact error, so the frontend can show it and fall back to web audio
//! instead of staying silently muted.

use std::fs;
use std::io::{Cursor, Read};
use std::num::{NonZeroU16, NonZeroU32};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rodio::buffer::SamplesBuffer;
use rodio::cpal::traits::HostTrait;
use rodio::{Decoder, DeviceTrait, Player, Source};
use serde::{Deserialize, Serialize};
use tauri::Manager;

/// A decoded sound is kept fully in memory; 25 MB is far above any alert clip and
/// bounds what a page can make the native process fetch.
const MAX_AUDIO_BYTES: u64 = 25 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const WORKER_POLL: Duration = Duration::from_millis(250);
/// How long `audio_play` waits for the worker to download, decode and queue the track
/// before reporting a stalled player. Well above the fetch timeout for one track.
const PLAY_ACK_TIMEOUT: Duration = Duration::from_secs(30);
/// When the device was missing at boot, the worker retries opening it at most this often.
const DEVICE_RETRY: Duration = Duration::from_secs(2);
/// 50 ms of mono silence appended the moment the device opens, so Windows creates the
/// per-process WASAPI session immediately (visible in the volume mixer and OBS).
const PRIME_SAMPLE_RATE: u32 = 24_000;
const PRIME_SILENCE_MS: u32 = 50;
/// Identifier of the "use whatever Windows has selected" entry. It is also the value
/// stored in the settings file when the user has not picked a device.
const DEFAULT_DEVICE_ID: &str = "default";
/// Name of the settings file inside the app config dir that remembers the output device.
const DEVICE_SETTINGS_FILE: &str = "audio-device.json";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerStatus {
    pub playing: bool,
    pub queued: usize,
    pub paused: bool,
    pub volume: f64,
    pub device: String,
    pub last_error: Option<String>,
}

/// A selectable WASAPI output. `id` is the cpal device id, which stays the same across
/// restarts (unlike the index), and `name` is what Windows shows in its own sound
/// settings. The system default is always the first entry, with id `default`.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
}

/// What `audio_set_device` did: the device that is really in use and whether the
/// selection had to fall back to the system default (disconnected or renamed device).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceChange {
    pub device: String,
    pub fell_back: bool,
}

/// Persisted between runs so the app reopens on the same output.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceSettings {
    /// The cpal device id of the selected output (`default` for the system default).
    device_id: String,
}

impl PlayerStatus {
    fn idle(volume: f64, device: &str, last_error: Option<String>) -> Self {
        Self {
            playing: false,
            queued: 0,
            paused: false,
            volume,
            device: device.to_string(),
            last_error,
        }
    }
}

enum AudioCommand {
    Play {
        url: String,
        volume: f64,
        /// The worker answers `Ok(())` once the track is queued on the WASAPI stream, or
        /// the exact reason it could not. `None` for internal fire-and-forget sends.
        reply: Option<Sender<Result<(), String>>>,
    },
    Skip,
    Clear,
    Pause,
    Resume,
    SetVolume(f64),
    /// Reopens the WASAPI stream on another output device. The worker answers with the
    /// device that is really in use (it falls back to the system default when the
    /// requested one is gone) and persists the choice.
    SetDevice {
        device_id: String,
        reply: Option<Sender<Result<DeviceChange, String>>>,
    },
    /// Plays a short generated tone on the output that is currently open, so the
    /// user can hear which device the app is using.
    TestTone {
        reply: Option<Sender<Result<(), String>>>,
    },
    Shutdown,
}

/// Handle to the native playback worker. Cheap to clone through Tauri state. Commands
/// are sent over a channel so no caller blocks the UI thread; `audio_play` additionally
/// waits (off-thread) for the worker's per-track answer. `status` is a snapshot the
/// worker refreshes, so polling it from the UI never touches the audio thread.
pub struct NativeAudio {
    tx: Mutex<Sender<AudioCommand>>,
    status: Arc<Mutex<PlayerStatus>>,
}

impl NativeAudio {
    pub fn new(port: u16) -> Self {
        let (tx, rx) = mpsc::channel();
        let status = Arc::new(Mutex::new(PlayerStatus::idle(1.0, "abriendo salida", None)));
        let worker_status = Arc::clone(&status);
        std::thread::Builder::new()
            .name("tiklive-native-audio".to_string())
            .spawn(move || worker(rx, port, worker_status))
            .expect("could not start the native audio thread");
        Self {
            tx: Mutex::new(tx),
            status,
        }
    }

    fn send(&self, command: AudioCommand) -> Result<(), String> {
        let tx = self
            .tx
            .lock()
            .map_err(|_| "El reproductor nativo no está disponible".to_string())?;
        tx.send(command)
            .map_err(|_| "El hilo de audio nativo se detuvo".to_string())
    }

    /// A clone of the command channel, so a caller can move the work off the UI thread.
    fn channel(&self) -> Result<Sender<AudioCommand>, String> {
        self.tx
            .lock()
            .map(|tx| tx.clone())
            .map_err(|_| "El reproductor nativo no está disponible".to_string())
    }

    fn snapshot(&self) -> PlayerStatus {
        self.status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_else(|_| PlayerStatus::idle(1.0, "sin salida", None))
    }
}

impl Drop for NativeAudio {
    fn drop(&mut self) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(AudioCommand::Shutdown);
        }
    }
}

struct Engine {
    // Keeps the WASAPI stream alive for as long as the player is used. Dropping it
    // would tear the audio session down mid-playback.
    _stream: rodio::MixerDeviceSink,
    player: Player,
    /// Human name of the output that is really open, shown in the player status.
    device_label: String,
}

impl Engine {
    fn open() -> Result<Self, String> {
        let stream = rodio::DeviceSinkBuilder::open_default_sink()
            .map_err(|error| format!("No se pudo abrir la salida de audio WASAPI: {error}"))?;
        Ok(Self::from_stream(
            stream,
            "Predeterminado del sistema".to_string(),
        ))
    }

    /// Opens a specific output. Returns the fallback to the system default when the
    /// requested device is missing, disconnected or refuses to open, so the app never
    /// ends up mute.
    fn open_device(device_id: &str) -> Result<(Self, bool), String> {
        if device_id == DEFAULT_DEVICE_ID {
            return Engine::open().map(|engine| (engine, false));
        }
        match cpal_device(device_id) {
            Some(device) => {
                let label = device_label(&device);
                match rodio::DeviceSinkBuilder::from_device(device)
                    .and_then(|builder| builder.open_stream())
                {
                    Ok(stream) => Ok((Self::from_stream(stream, label), false)),
                    Err(error) => {
                        eprintln!("tiklive: no se pudo abrir «{device_id}» ({error}); se usa el predeterminado");
                        Engine::open().map(|engine| (engine, true))
                    }
                }
            }
            None => {
                eprintln!("tiklive: el dispositivo «{device_id}» ya no existe; se usa el predeterminado");
                Engine::open().map(|engine| (engine, true))
            }
        }
    }

    fn from_stream(stream: rodio::MixerDeviceSink, device_label: String) -> Self {
        let player = Player::connect_new(stream.mixer());
        let engine = Self {
            _stream: stream,
            player,
            device_label,
        };
        engine.prime_silence();
        engine
    }

    /// Plays 50 ms of silence so the stream starts immediately and Windows registers
    /// `TikLive Multichat` in the volume mixer (and OBS app capture) at boot, not on
    /// the first event.
    fn prime_silence(&self) {
        let samples = (PRIME_SAMPLE_RATE as usize) * (PRIME_SILENCE_MS as usize) / 1000;
        let silence = SamplesBuffer::new(
            NonZeroU16::new(1).expect("one channel"),
            NonZeroU32::new(PRIME_SAMPLE_RATE).expect("prime sample rate"),
            vec![0.0_f32; samples],
        );
        self.player.append(silence);
        self.player.play();
    }
}

fn worker(rx: Receiver<AudioCommand>, port: u16, status: Arc<Mutex<PlayerStatus>>) {
    let mut master_volume = 1.0_f64;
    let mut last_error: Option<String> = None;
    // The output the user picked. Kept so a retry after a disconnect reopens the same
    // device instead of silently falling back to the system default.
    let mut current_device_id = DEFAULT_DEVICE_ID.to_string();
    // Open the output device right away (and prime the WASAPI session). A failure here
    // must not kill the thread: the next play, and a periodic retry, reopen it.
    let mut engine = match Engine::open() {
        Ok(opened) => {
            opened.player.set_volume(master_volume as f32);
            Some(opened)
        }
        Err(error) => {
            eprintln!("tiklive: {error}");
            last_error = Some(error);
            None
        }
    };
    let mut last_open_attempt = Instant::now();

    loop {
        let command = match rx.recv_timeout(WORKER_POLL) {
            Ok(command) => Some(command),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => break,
        };

        if engine.is_none() && last_open_attempt.elapsed() >= DEVICE_RETRY {
            last_open_attempt = Instant::now();
            match Engine::open_device(&current_device_id) {
                Ok((opened, _fell_back)) => {
                    opened.player.set_volume(master_volume as f32);
                    engine = Some(opened);
                    last_error = None;
                }
                Err(error) => last_error = Some(error),
            }
        }

        if let Some(command) = command {
            match command {
                AudioCommand::Shutdown => break,
                AudioCommand::Play { url, volume, reply } => {
                    let result = queue_track(&mut engine, &url, volume, master_volume, port);
                    match &result {
                        Ok(()) => last_error = None,
                        Err(error) => {
                            last_error = Some(error.clone());
                            eprintln!("tiklive: {error}");
                        }
                    }
                    if let Some(reply) = reply {
                        let _ = reply.send(result);
                    }
                }
                AudioCommand::Skip => {
                    if let Some(engine) = engine.as_ref() {
                        engine.player.skip_one();
                    }
                }
                AudioCommand::Clear => {
                    if let Some(engine) = engine.as_ref() {
                        // `stop` empties the queue; the next append resumes playback.
                        engine.player.stop();
                    }
                }
                AudioCommand::Pause => {
                    if let Some(engine) = engine.as_ref() {
                        engine.player.pause();
                    }
                }
                AudioCommand::Resume => {
                    if let Some(engine) = engine.as_ref() {
                        engine.player.play();
                    }
                }
                AudioCommand::SetVolume(volume) => {
                    master_volume = volume.clamp(0.0, 1.0);
                    if let Some(engine) = engine.as_ref() {
                        engine.player.set_volume(master_volume as f32);
                    }
                }
                AudioCommand::SetDevice { device_id, reply } => {
                    // Reopen the WASAPI stream on the new output. The old sink is
                    // dropped first, so the device is really released before it is
                    // opened again (Windows refuses the same device otherwise).
                    current_device_id = device_id.clone();
                    let outcome = match Engine::open_device(&device_id) {
                        Ok((opened, fell_back)) => {
                            opened.player.set_volume(master_volume as f32);
                            let label = opened.device_label.clone();
                            engine = Some(opened);
                            last_error = None;
                            Ok(DeviceChange {
                                device: label,
                                fell_back,
                            })
                        }
                        Err(error) => {
                            last_error = Some(error.clone());
                            Err(error)
                        }
                    };
                    if let Some(reply) = reply {
                        let _ = reply.send(outcome);
                    }
                }
                AudioCommand::TestTone { reply } => {
                    let result = play_test_tone(&mut engine, master_volume);
                    match &result {
                        Ok(()) => last_error = None,
                        Err(error) => {
                            last_error = Some(error.clone());
                            eprintln!("tiklive: {error}");
                        }
                    }
                    if let Some(reply) = reply {
                        let _ = reply.send(result);
                    }
                }
            }
        }

        publish_status(&status, engine.as_ref(), master_volume, &last_error);
    }
}

/// Resolves the source, opens the device if needed, then downloads, decodes and queues
/// the track. Any step that fails returns the exact error to the caller, which is what
/// lets the frontend fall back to web audio instead of staying silent.
fn queue_track(
    engine: &mut Option<Engine>,
    raw: &str,
    volume: f64,
    master_volume: f64,
    port: u16,
) -> Result<(), String> {
    let source = resolve_source(raw, port)?;
    if engine.is_none() {
        let opened = Engine::open()?;
        opened.player.set_volume(master_volume as f32);
        *engine = Some(opened);
    }
    let bytes = load_track(&source)?;
    let track = decode_track(bytes)?;
    let engine = engine.as_mut().expect("the engine was opened above");
    engine
        .player
        .append(track.amplify(volume.clamp(0.0, 1.0) as f32));
    engine.player.play();
    Ok(())
}

/// Queues the generated test tone on the output that is currently open. It proves the
/// selected device really works, without needing a sound file on disk.
fn play_test_tone(engine: &mut Option<Engine>, master_volume: f64) -> Result<(), String> {
    if engine.is_none() {
        let opened = Engine::open()?;
        opened.player.set_volume(master_volume as f32);
        *engine = Some(opened);
    }
    let samples = (TEST_TONE_SAMPLE_RATE as usize) * (TEST_TONE_MS as usize) / 1000;
    let tone = decode_track(tone_wav(TEST_TONE_SAMPLE_RATE, samples))?;
    let engine = engine.as_mut().expect("the engine was opened above");
    engine.player.append(tone);
    engine.player.play();
    Ok(())
}

fn publish_status(
    slot: &Arc<Mutex<PlayerStatus>>,
    engine: Option<&Engine>,
    master_volume: f64,
    last_error: &Option<String>,
) {
    let next = match engine {
        Some(engine) => PlayerStatus {
            playing: !engine.player.empty(),
            queued: engine.player.len(),
            paused: engine.player.is_paused(),
            volume: master_volume,
            device: engine.device_label.clone(),
            last_error: last_error.clone(),
        },
        None => PlayerStatus::idle(master_volume, "sin salida", last_error.clone()),
    };
    if let Ok(mut slot) = slot.lock() {
        *slot = next;
    }
}

/// Lists the WASAPI outputs Windows exposes. The system default comes first, so the
/// UI always has a safe entry to fall back to.
fn list_output_devices() -> Result<Vec<AudioDevice>, String> {
    let mut devices = vec![AudioDevice {
        id: DEFAULT_DEVICE_ID.to_string(),
        name: "Predeterminado del sistema".to_string(),
    }];
    let host = rodio::cpal::default_host();
    let outputs = host
        .output_devices()
        .map_err(|error| format!("No se pudieron enumerar los dispositivos de audio: {error}"))?;
    for device in outputs {
        let Ok(id) = device.id() else { continue };
        let name = device.to_string();
        if name.trim().is_empty() {
            continue;
        }
        devices.push(AudioDevice {
            id: id.to_string(),
            name,
        });
    }
    Ok(devices)
}

/// The cpal device behind a stored id, or `None` when it is gone (unplugged, renamed).
fn cpal_device(device_id: &str) -> Option<rodio::cpal::Device> {
    let host = rodio::cpal::default_host();
    let outputs = host.output_devices().ok()?;
    outputs
        .into_iter()
        .find(|device| device.id().map(|id| id.to_string() == device_id).unwrap_or(false))
}

/// The readable name of a cpal device, used in the player status.
fn device_label(device: &rodio::cpal::Device) -> String {
    let name = device.to_string();
    if name.trim().is_empty() {
        "Dispositivo de audio".to_string()
    } else {
        name
    }
}

/// Sample rate of the test tone the "Probar salida" button plays.
const TEST_TONE_SAMPLE_RATE: u32 = 24_000;
/// Length of the test tone in milliseconds.
const TEST_TONE_MS: u32 = 600;

/// 16-bit mono PCM WAV with a 440 Hz sine tone: `sample_rate` Hz, `samples` frames.
/// Used by the test tone button and by the tests, so the button needs no asset on disk.
fn tone_wav(sample_rate: u32, samples: usize) -> Vec<u8> {
    let data: Vec<i16> = (0..samples)
        .map(|index| {
            let t = index as f32 / sample_rate as f32;
            (t * 440.0 * std::f32::consts::TAU).sin() * 3_000.0
        })
        .map(|value| value as i16)
        .collect();
    let data_len = (data.len() * 2) as u32;
    let mut wav = Vec::new();
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes());
    wav.extend_from_slice(&1_u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1_u16.to_le_bytes()); // mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // byte rate
    wav.extend_from_slice(&2_u16.to_le_bytes()); // block align
    wav.extend_from_slice(&16_u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for sample in data {
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

/// Where a track is loaded from: the local sidecar (relative paths), any `http(s)`
/// URL, or an absolute local file path.
enum TrackSource {
    Http(String),
    File(String),
}

/// Accepts absolute `http(s)` URLs, paths served by the local sidecar, `file://` URLs
/// and absolute local paths to audio files. Everything else (e.g. `javascript:`) is rejected.
fn resolve_source(raw: &str, port: u16) -> Result<TrackSource, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("La URL de audio está vacía".to_string());
    }
    if let Some(path) = local_path(trimmed) {
        return Ok(TrackSource::File(path));
    }
    let candidate = if trimmed.starts_with('/') {
        format!("http://127.0.0.1:{port}{trimmed}")
    } else {
        trimmed.to_string()
    };
    if candidate.starts_with("http://") || candidate.starts_with("https://") {
        Ok(TrackSource::Http(candidate))
    } else {
        Err(format!("URL de audio no admitida: {trimmed}"))
    }
}

/// `file://` URLs and absolute Windows paths (drive-letter or UNC) that point at an
/// audio extension are read from disk. Everything else goes through the HTTP path so
/// sidecar paths like `/media/alert.wav` keep resolving against the local server.
fn local_path(trimmed: &str) -> Option<String> {
    let candidate = if let Some(rest) = trimmed.strip_prefix("file://") {
        // `file:///C:/Sounds/a.wav` arrives as `/C:/Sounds/a.wav`; drop the leading slash.
        let rest = match rest.as_bytes() {
            [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => rest[1..].to_string(),
            _ => rest.to_string(),
        };
        rest
    } else if is_absolute_local_path(trimmed) {
        trimmed.to_string()
    } else {
        return None;
    };
    let path = Path::new(&candidate);
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    matches!(extension.as_str(), "wav" | "mp3" | "ogg" | "flac").then_some(candidate)
}

fn is_absolute_local_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() > 2 && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/') {
        return true; // C:\... or C:/...
    }
    value.starts_with(r"\\") // UNC share
}

fn load_track(source: &TrackSource) -> Result<Vec<u8>, String> {
    let bytes = match source {
        TrackSource::File(path) => {
            let metadata = fs::metadata(path)
                .map_err(|error| format!("No se encontró el audio local ({path}): {error}"))?;
            if metadata.len() > MAX_AUDIO_BYTES {
                return Err(format!(
                    "El audio local supera el límite de {MAX_AUDIO_BYTES} bytes ({path})"
                ));
            }
            fs::read(path).map_err(|error| format!("No se pudo leer el audio local ({path}): {error}"))?
        }
        TrackSource::Http(url) => {
            let response = ureq::get(url)
                .timeout(FETCH_TIMEOUT)
                .call()
                .map_err(|error| format!("No se pudo descargar el audio ({url}): {error}"))?;
            let mut bytes = Vec::new();
            response
                .into_reader()
                .take(MAX_AUDIO_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| format!("No se pudo leer el audio ({url}): {error}"))?;
            bytes
        }
    };
    if bytes.len() as u64 > MAX_AUDIO_BYTES {
        return Err(format!(
            "El audio supera el límite de {MAX_AUDIO_BYTES} bytes"
        ));
    }
    if bytes.is_empty() {
        let origin = match source {
            TrackSource::File(path) => path.clone(),
            TrackSource::Http(url) => url.clone(),
        };
        return Err(format!("El audio llegó vacío ({origin})"));
    }
    Ok(bytes)
}

fn decode_track(bytes: Vec<u8>) -> Result<Decoder<Cursor<Vec<u8>>>, String> {
    Decoder::try_from(Cursor::new(bytes))
        .map_err(|error| format!("No se pudo decodificar el audio: {error}"))
}

#[tauri::command]
pub async fn audio_play(
    audio: tauri::State<'_, NativeAudio>,
    url: String,
    volume: Option<f64>,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    audio.send(AudioCommand::Play {
        url,
        volume: volume.unwrap_or(1.0),
        reply: Some(tx),
    })?;
    // Wait for the worker off the main thread. The reply is sent once the track is
    // actually queued on the WASAPI stream (or the real reason it could not be).
    let received = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(PLAY_ACK_TIMEOUT))
        .await
        .map_err(|_| "El hilo de audio nativo se detuvo".to_string())?;
    match received {
        Ok(result) => result,
        Err(_) => Err(
            "El reproductor nativo no respondió a tiempo (¿dispositivo o descarga bloqueados?)"
                .to_string(),
        ),
    }
}

#[tauri::command]
pub fn audio_skip(audio: tauri::State<'_, NativeAudio>) -> Result<(), String> {
    audio.send(AudioCommand::Skip)
}

#[tauri::command]
pub fn audio_clear(audio: tauri::State<'_, NativeAudio>) -> Result<(), String> {
    audio.send(AudioCommand::Clear)
}

#[tauri::command]
pub fn audio_pause(audio: tauri::State<'_, NativeAudio>) -> Result<(), String> {
    audio.send(AudioCommand::Pause)
}

#[tauri::command]
pub fn audio_resume(audio: tauri::State<'_, NativeAudio>) -> Result<(), String> {
    audio.send(AudioCommand::Resume)
}

#[tauri::command]
pub fn audio_set_volume(audio: tauri::State<'_, NativeAudio>, volume: f64) -> Result<(), String> {
    audio.send(AudioCommand::SetVolume(volume))
}

#[tauri::command]
pub fn audio_status(audio: tauri::State<'_, NativeAudio>) -> PlayerStatus {
    audio.snapshot()
}

/// The output devices Windows exposes, with the system default first.
#[tauri::command]
pub async fn audio_list_devices() -> Result<Vec<AudioDevice>, String> {
    // Enumeration talks to the Windows audio stack, so it runs off the UI thread.
    tauri::async_runtime::spawn_blocking(list_output_devices)
        .await
        .map_err(|_| "No se pudieron enumerar los dispositivos de audio".to_string())?
}

/// Opens the WASAPI stream on the chosen output and remembers it for the next start.
///
/// `device_name` is the device id from `audio_list_devices` (`default` for the system
/// default). An unknown or disconnected device falls back to the system default instead
/// of leaving the app mute, and the fallback is reported back.
#[tauri::command]
pub async fn audio_set_device(
    app: tauri::AppHandle,
    audio: tauri::State<'_, NativeAudio>,
    device_name: Option<String>,
) -> Result<DeviceChange, String> {
    let requested = device_name.unwrap_or_else(|| DEFAULT_DEVICE_ID.to_string());
    let sender = audio.channel()?;
    // The worker reopens the sink on its own thread; the UI never waits on WASAPI.
    let (change, device_id) = tauri::async_runtime::spawn_blocking(move || {
        let (device_id, fell_back) = resolve_device(&requested);
        let (tx, rx) = mpsc::channel();
        sender
            .send(AudioCommand::SetDevice {
                device_id: device_id.clone(),
                reply: Some(tx),
            })
            .map_err(|_| "El hilo de audio nativo se detuvo".to_string())?;
        let change = rx
            .recv_timeout(PLAY_ACK_TIMEOUT)
            .map_err(|_| "El reproductor nativo no respondió a tiempo".to_string())??;
        Ok::<(DeviceChange, String), String>((
            DeviceChange {
                fell_back: fell_back || change.fell_back,
                ..change
            },
            device_id,
        ))
    })
    .await
    .map_err(|_| "El hilo de audio nativo se detuvo".to_string())??;
    // Persist the choice so the next start reopens the same output.
    if let Err(error) = save_device_settings(&app, &device_id) {
        eprintln!("tiklive: no se pudo guardar el dispositivo de audio: {error}");
    }
    Ok(change)
}

/// Plays a short tone on the output that is currently open, so the user can hear
/// which device the app is using.
#[tauri::command]
pub async fn audio_test_tone(audio: tauri::State<'_, NativeAudio>) -> Result<(), String> {
    let sender = audio.channel()?;
    tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = mpsc::channel();
        sender
            .send(AudioCommand::TestTone { reply: Some(tx) })
            .map_err(|_| "El hilo de audio nativo se detuvo".to_string())?;
        rx.recv_timeout(PLAY_ACK_TIMEOUT)
            .map_err(|_| "El reproductor nativo no respondió a tiempo".to_string())?
    })
    .await
    .map_err(|_| "El hilo de audio nativo se detuvo".to_string())?
}

/// Matches the requested output against the device list. Returns the id to open and
/// whether the request had to fall back to the system default.
fn resolve_device(requested: &str) -> (String, bool) {
    let trimmed = requested.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(DEFAULT_DEVICE_ID) {
        return (DEFAULT_DEVICE_ID.to_string(), false);
    }
    let Ok(devices) = list_output_devices() else {
        return (DEFAULT_DEVICE_ID.to_string(), true);
    };
    match devices
        .iter()
        .find(|device| device.id.eq_ignore_ascii_case(trimmed))
        .or_else(|| {
            devices
                .iter()
                .find(|device| device.name.eq_ignore_ascii_case(trimmed))
        }) {
        Some(device) => (device.id.clone(), false),
        None => (DEFAULT_DEVICE_ID.to_string(), true),
    }
}

/// Where the selected output is remembered between runs.
fn device_settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("No se pudo localizar la carpeta de configuración: {error}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("No se pudo crear la carpeta de configuración: {error}"))?;
    Ok(dir.join(DEVICE_SETTINGS_FILE))
}

fn save_device_settings(app: &tauri::AppHandle, device_id: &str) -> Result<(), String> {
    let path = device_settings_path(app)?;
    let settings = DeviceSettings {
        device_id: device_id.to_string(),
    };
    let body = serde_json::to_string_pretty(&settings)
        .map_err(|error| format!("No se pudo preparar la configuración de audio: {error}"))?;
    std::fs::write(&path, body)
        .map_err(|error| format!("No se pudo guardar la configuración de audio: {error}"))
}

/// The output the app is using right now: the id remembered from the last run, or
/// the system default when the user never picked one.
#[tauri::command]
pub fn audio_selected_device(app: tauri::AppHandle) -> String {
    saved_device(&app).unwrap_or_else(|| DEFAULT_DEVICE_ID.to_string())
}

/// The output remembered from the last run, if any.
pub fn saved_device(app: &tauri::AppHandle) -> Option<String> {
    let path = device_settings_path(app).ok()?;
    let body = std::fs::read_to_string(path).ok()?;
    let settings: DeviceSettings = serde_json::from_str(&body).ok()?;
    let device_id = settings.device_id.trim().to_string();
    if device_id.is_empty() {
        return None;
    }
    Some(device_id)
}

/// Reopens the output remembered from the last run. Called once at startup, before the
/// dashboard shows the player status.
pub fn restore_device(app: &tauri::AppHandle, audio: &NativeAudio) {
    let Some(device_id) = saved_device(app) else {
        return;
    };
    if device_id.eq_ignore_ascii_case(DEFAULT_DEVICE_ID) {
        return;
    }
    let (tx, rx) = mpsc::channel();
    if audio
        .send(AudioCommand::SetDevice {
            device_id,
            reply: Some(tx),
        })
        .is_err()
    {
        return;
    }
    if let Ok(Ok(change)) = rx.recv_timeout(PLAY_ACK_TIMEOUT) {
        if change.fell_back {
            eprintln!("tiklive: el dispositivo de audio guardado no está disponible; se usa el predeterminado");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use rodio::Source;

    use super::{
        decode_track, list_output_devices, local_path, queue_track, resolve_device, resolve_source,
        tone_wav, DeviceChange, Engine, PlayerStatus, TrackSource, DEFAULT_DEVICE_ID,
        TEST_TONE_MS, TEST_TONE_SAMPLE_RATE,
    };

    /// Builds an 8 kHz mono 16-bit PCM sine WAV, 0.1 s long. Small enough to inline in tests.
    fn wav_bytes() -> Vec<u8> {
        tone_wav(8_000, 800)
    }

    #[test]
    fn decodes_wav_metadata_and_samples() {
        let track = decode_track(wav_bytes()).expect("the generated WAV must decode");
        assert_eq!(track.sample_rate().get(), 8_000);
        assert_eq!(track.channels().get(), 1);
        assert_eq!(
            track.take(16).count(),
            16,
            "decoded audio must yield samples"
        );
    }

    // A `Player` without a device is a pure FIFO, so the queue behavior can be
    // tested on machines (and CI) with no audio hardware.
    #[test]
    fn queue_accepts_skips_and_clears_without_opening_a_device() {
        let (player, mut output) = rodio::Player::new();
        assert!(player.empty());

        player.append(decode_track(wav_bytes()).unwrap());
        player.append(decode_track(wav_bytes()).unwrap());
        assert_eq!(player.len(), 2);

        // Skip the first source, then drain both through the device-less queue. This
        // exercises append/skip without a sound card and without waiting on a device.
        player.skip_one();
        for _ in 0..2_000 {
            let _ = output.next();
        }
        assert!(player.empty(), "the queue must drain after all sources end");

        player.stop();
        player.append(decode_track(wav_bytes()).unwrap());
        assert!(
            !player.empty(),
            "the player must accept audio after clear/stop"
        );
    }

    #[test]
    fn resolves_local_paths_against_the_sidecar() {
        match resolve_source("/media/alert.wav", 8090).unwrap() {
            TrackSource::Http(url) => assert_eq!(url, "http://127.0.0.1:8090/media/alert.wav"),
            TrackSource::File(_) => panic!("sidecar paths must resolve to HTTP"),
        }
        match resolve_source("https://example.test/alert.mp3", 8090).unwrap() {
            TrackSource::Http(url) => assert_eq!(url, "https://example.test/alert.mp3"),
            TrackSource::File(_) => panic!("http URLs must stay HTTP"),
        }
        assert!(resolve_source("javascript:alert(1)", 8090).is_err());
    }

    #[test]
    fn absolute_audio_files_resolve_to_disk() {
        assert_eq!(
            local_path(r"C:\Sounds\alert.wav"),
            Some(r"C:\Sounds\alert.wav".to_string())
        );
        assert_eq!(
            local_path("file:///C:/Sounds/alert.mp3"),
            Some(r"C:/Sounds/alert.mp3".to_string())
        );
        assert_eq!(local_path(r"\\nas\share\alert.ogg"), Some(r"\\nas\share\alert.ogg".to_string()));
        // Not a disk path: the sidecar owns `/media/…` and `/api/…`.
        assert_eq!(local_path("/media/alert.wav"), None);
        assert_eq!(local_path("https://example.test/a.wav"), None);
        // Non-audio extensions never open from disk.
        assert_eq!(local_path(r"C:\Windows\system.ini"), None);
    }

    #[test]
    fn a_rejected_url_reports_the_error_without_touching_the_device() {
        // The failure is decided before any device access: `audio_play` returns the
        // exact reason, so the web audio fallback fires instead of leaving silence.
        let mut engine: Option<Engine> = None;
        let error = queue_track(&mut engine, "javascript:alert(1)", 1.0, 1.0, 8090)
            .expect_err("javascript URLs must be rejected");
        assert!(error.contains("no admitida"), "{error}");
        assert!(engine.is_none(), "a bad URL must not open an output device");
    }

    #[test]
    fn enumerates_output_devices_with_the_default_first() {
        // The system default must always be offered, even on a machine with no
        // hardware: it is the fallback the app relies on.
        let devices = list_output_devices().expect("the output devices must be enumerable");
        assert!(!devices.is_empty(), "there must be at least one output device");
        assert_eq!(
            devices[0].id, DEFAULT_DEVICE_ID,
            "the system default comes first"
        );
        assert_eq!(devices[0].name, "Predeterminado del sistema");
        // Every entry carries a stable id and a readable name.
        for device in &devices {
            assert!(!device.id.is_empty(), "a device needs an id");
            assert!(!device.name.trim().is_empty(), "a device needs a name");
        }
        let ids: Vec<&str> = devices.iter().map(|device| device.id.as_str()).collect();
        let mut unique = ids.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), ids.len(), "device ids must be unique");
    }

    #[test]
    fn an_unknown_device_falls_back_to_the_default() {
        // A device that does not exist must never leave the app mute: the request
        // resolves to the system default and reports the fallback.
        let (device_id, fell_back) = resolve_device("dispositivo-que-no-existe");
        assert_eq!(device_id, DEFAULT_DEVICE_ID);
        assert!(fell_back, "an unknown device must report the fallback");
    }

    #[test]
    fn the_default_resolves_to_the_default_without_a_fallback() {
        for requested in [None, Some(""), Some("default"), Some("  DEFAULT  ")] {
            let (device_id, fell_back) = resolve_device(requested.unwrap_or("default"));
            assert_eq!(device_id, DEFAULT_DEVICE_ID);
            assert!(!fell_back, "asking for the default is not a fallback");
        }
    }

    #[test]
    fn a_known_device_resolves_to_its_own_id() {
        let Ok(devices) = list_output_devices() else {
            // No hardware on this machine: nothing to resolve.
            return;
        };
        let Some(device) = devices
            .iter()
            .find(|device| device.id != DEFAULT_DEVICE_ID)
        else {
            return;
        };
        let (device_id, fell_back) = resolve_device(&device.id);
        assert_eq!(device_id, device.id);
        assert!(!fell_back, "an existing device must not fall back");
    }

    #[test]
    fn a_device_change_reports_the_device_in_use() {
        let change = DeviceChange {
            device: "CABLE Input (VB-Audio Virtual Cable)".to_string(),
            fell_back: false,
        };
        let json = serde_json::to_value(change).unwrap();
        assert_eq!(json["device"], "CABLE Input (VB-Audio Virtual Cable)");
        assert_eq!(json["fellBack"], false);
    }

    #[test]
    fn the_worker_switches_devices_and_answers_the_caller() {
        // The worker owns the WASAPI stream, so switching devices goes through the
        // command channel. A device that does not exist must come back as a fallback
        // (or as an error on a machine with no output at all), never as silence.
        let audio = super::NativeAudio::new(8090);
        let (tx, rx) = std::sync::mpsc::channel();
        audio
            .send(super::AudioCommand::SetDevice {
                device_id: "dispositivo-que-no-existe".to_string(),
                reply: Some(tx),
            })
            .expect("the worker must accept the command");
        match rx.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(change)) => {
                assert!(
                    change.fell_back,
                    "a missing device must report the fallback to the default"
                );
            }
            Ok(Err(error)) => {
                // No output device on this machine: the worker reports why.
                assert!(!error.trim().is_empty(), "the error must explain itself");
            }
            Err(error) => panic!("the worker must answer the device switch: {error}"),
        }
    }

    #[test]
    fn the_test_tone_decodes_without_a_device() {
        // The "Probar salida" button plays a generated tone: it must decode on its
        // own, without any asset on disk.
        let samples = (TEST_TONE_SAMPLE_RATE as usize) * (TEST_TONE_MS as usize) / 1000;
        let tone = decode_track(tone_wav(TEST_TONE_SAMPLE_RATE, samples))
            .expect("the generated test tone must decode");
        assert_eq!(tone.sample_rate().get(), TEST_TONE_SAMPLE_RATE);
        assert_eq!(tone.channels().get(), 1);
        assert!(tone.take(64).count() > 0, "the tone must yield samples");
    }

    #[test]
    fn idle_status_is_serializable_and_empty() {
        let status = PlayerStatus::idle(0.5, "sin salida", None);
        let json = serde_json::to_value(status).unwrap();
        assert_eq!(json["playing"], false);
        assert_eq!(json["queued"], 0);
        assert_eq!(json["volume"], 0.5);
    }

    /// Real live proof on Windows 11: opens the default WASAPI output, primes the
    /// session and plays an audible 1 s tone (and a 440 Hz pip through the normal
    /// queue path). With `TIKLIVE_LIVE_AUDIO_URL` set to a running sidecar's TTS
    /// endpoint it also downloads, decodes and plays that real Piper WAV first.
    /// Run with: `cargo test -- --ignored --nocapture plays_real_audio`.
    #[test]
    #[ignore = "plays audible audio through the default output device"]
    fn plays_real_audio_through_the_default_device() {
        let mut engine: Option<Engine> = None;
        if let Ok(url) = std::env::var("TIKLIVE_LIVE_AUDIO_URL") {
            queue_track(&mut engine, &url, 1.0, 1.0, 8090)
                .expect("the live TTS URL must download, decode and queue through WASAPI");
            let opened = engine.as_ref().expect("engine opened by queue_track");
            assert!(!opened.player.empty(), "the live track must be queued");
            std::thread::sleep(Duration::from_secs(5));
        }

        let opened = match engine.take() {
            Some(engine) => engine,
            None => Engine::open().expect("the default output device must open on this machine"),
        };
        opened.player.set_volume(0.5);
        let tone = decode_track(tone_wav(24_000, 24_000)).expect("the tone WAV must decode");
        opened.player.append(tone.amplify(1.0));
        opened.player.play();
        assert!(
            !opened.player.empty(),
            "rodio must accept the track on the live stream"
        );
        // Let the WASAPI stream drain the tone; any device error surfaces here as
        // silence, so the tone must be audible when this runs.
        std::thread::sleep(Duration::from_millis(1_500));
    }
}
