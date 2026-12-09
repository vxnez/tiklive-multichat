//! Native audio output for the desktop app.
//!
//! TTS (Piper) and soundboard alerts used to play inside the hidden WebView2 player,
//! so Windows saw `msedgewebview2.exe` as the audio source. This module keeps a
//! dedicated worker thread that owns the WASAPI stream (through rodio/cpal). The
//! stream belongs to the main `TikLive Multichat.exe` process, which is what OBS
//! Application Audio Capture lists and can isolate.
//!
//! The worker receives URLs (the local sidecar or an `http(s)` soundboard URL),
//! downloads and decodes them off the UI thread, and appends them to one rodio
//! `Player`. That player is a FIFO: TTS and sounds queue without overlapping, the
//! same order in which the actions player enqueues them. The audio device opens
//! lazily on the first play, so a missing output device at boot does not break the
//! rest of the app.

use std::io::{Cursor, Read};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rodio::{Decoder, Player, Source};
use serde::Serialize;

/// A decoded sound is kept fully in memory; 25 MB is far above any alert clip and
/// bounds what a page can make the native process fetch.
const MAX_AUDIO_BYTES: u64 = 25 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const WORKER_POLL: Duration = Duration::from_millis(250);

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
    Play { url: String, volume: f64 },
    Skip,
    Clear,
    Pause,
    Resume,
    SetVolume(f64),
    Shutdown,
}

/// Handle to the native playback worker. Cheap to clone through Tauri state, and
/// every command only sends a message: no caller ever waits for the audio device
/// or for a download. `status` is a snapshot the worker refreshes, so polling it
/// from the UI never touches the audio thread.
pub struct NativeAudio {
    tx: Mutex<Sender<AudioCommand>>,
    status: Arc<Mutex<PlayerStatus>>,
}

impl NativeAudio {
    pub fn new(port: u16) -> Self {
        let (tx, rx) = mpsc::channel();
        let status = Arc::new(Mutex::new(PlayerStatus::idle(1.0, "iniciando", None)));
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
    // Keeps the WASAPI stream alive for as long as the player is used.
    _stream: rodio::MixerDeviceSink,
    player: Player,
}

impl Engine {
    fn open() -> Result<Self, String> {
        let stream = rodio::DeviceSinkBuilder::open_default_sink()
            .map_err(|error| format!("No se pudo abrir la salida de audio: {error}"))?;
        let player = Player::connect_new(stream.mixer());
        Ok(Self {
            _stream: stream,
            player,
        })
    }
}

fn worker(rx: mpsc::Receiver<AudioCommand>, port: u16, status: Arc<Mutex<PlayerStatus>>) {
    let mut engine: Option<Engine> = None;
    let mut master_volume = 1.0_f64;
    let mut last_error: Option<String> = None;

    loop {
        let command = match rx.recv_timeout(WORKER_POLL) {
            Ok(command) => Some(command),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => break,
        };

        if let Some(command) = command {
            match command {
                AudioCommand::Shutdown => break,
                AudioCommand::Play { url, volume } => {
                    if engine.is_none() {
                        match Engine::open() {
                            Ok(opened) => {
                                opened.player.set_volume(master_volume as f32);
                                engine = Some(opened);
                                last_error = None;
                            }
                            Err(error) => {
                                last_error = Some(error.clone());
                                eprintln!("tiklive: {error}");
                            }
                        }
                    }
                    if let Some(engine) = engine.as_mut() {
                        match load_track(&url, port) {
                            Ok(bytes) => match decode_track(bytes) {
                                Ok(track) => {
                                    engine
                                        .player
                                        .append(track.amplify(volume.clamp(0.0, 1.0) as f32));
                                    engine.player.play();
                                    last_error = None;
                                }
                                Err(error) => {
                                    last_error = Some(error.clone());
                                    eprintln!("tiklive: {error}");
                                }
                            },
                            Err(error) => {
                                last_error = Some(error.clone());
                                eprintln!("tiklive: {error}");
                            }
                        }
                    }
                }
                AudioCommand::Skip => {
                    if let Some(engine) = engine.as_ref() {
                        engine.player.skip_one();
                    }
                }
                AudioCommand::Clear => {
                    if let Some(engine) = engine.as_ref() {
                        // `clear` pauses the player once the queue is empty; `stop` empties it
                        // and the next append resumes playback.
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
            }
        }

        publish_status(&status, engine.as_ref(), master_volume, &last_error);
    }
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
            device: "default".to_string(),
            last_error: last_error.clone(),
        },
        None => PlayerStatus::idle(master_volume, "sin salida", last_error.clone()),
    };
    if let Ok(mut slot) = slot.lock() {
        *slot = next;
    }
}

/// Accepts absolute `http(s)` URLs and paths served by the local sidecar.
fn normalize_url(raw: &str, port: u16) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("La URL de audio está vacía".to_string());
    }
    let candidate = if trimmed.starts_with('/') {
        format!("http://127.0.0.1:{port}{trimmed}")
    } else {
        trimmed.to_string()
    };
    if candidate.starts_with("http://") || candidate.starts_with("https://") {
        Ok(candidate)
    } else {
        Err(format!("URL de audio no admitida: {trimmed}"))
    }
}

fn load_track(raw: &str, port: u16) -> Result<Vec<u8>, String> {
    let url = normalize_url(raw, port)?;
    let response = ureq::get(&url)
        .timeout(FETCH_TIMEOUT)
        .call()
        .map_err(|error| format!("No se pudo descargar el audio ({url}): {error}"))?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_AUDIO_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("No se pudo leer el audio ({url}): {error}"))?;
    if bytes.len() as u64 > MAX_AUDIO_BYTES {
        return Err(format!(
            "El audio supera el límite de {MAX_AUDIO_BYTES} bytes"
        ));
    }
    if bytes.is_empty() {
        return Err(format!("El audio llegó vacío ({url})"));
    }
    Ok(bytes)
}

fn decode_track(bytes: Vec<u8>) -> Result<Decoder<Cursor<Vec<u8>>>, String> {
    Decoder::try_from(Cursor::new(bytes))
        .map_err(|error| format!("No se pudo decodificar el audio: {error}"))
}

#[tauri::command]
pub fn audio_play(
    audio: tauri::State<'_, NativeAudio>,
    url: String,
    volume: Option<f64>,
) -> Result<(), String> {
    audio.send(AudioCommand::Play {
        url,
        volume: volume.unwrap_or(1.0),
    })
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

#[cfg(test)]
mod tests {
    use rodio::Source;

    use super::{decode_track, normalize_url, PlayerStatus};

    fn wav_bytes() -> Vec<u8> {
        let sample_rate = 8_000_u32;
        let samples: Vec<i16> = (0..800)
            .map(|index| (((index as f32) * 0.08).sin() * 1200.0) as i16)
            .collect();
        let data_len = (samples.len() * 2) as u32;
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
        for sample in samples {
            wav.extend_from_slice(&sample.to_le_bytes());
        }
        wav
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
        assert_eq!(
            normalize_url("/media/alert.wav", 8090).unwrap(),
            "http://127.0.0.1:8090/media/alert.wav"
        );
        assert_eq!(
            normalize_url("https://example.test/alert.mp3", 8090).unwrap(),
            "https://example.test/alert.mp3"
        );
        assert!(normalize_url("file:///C:/secret.wav", 8090).is_err());
        assert!(normalize_url("javascript:alert(1)", 8090).is_err());
    }

    #[test]
    fn idle_status_is_serializable_and_empty() {
        let status = PlayerStatus::idle(0.5, "sin salida", None);
        let json = serde_json::to_value(status).unwrap();
        assert_eq!(json["playing"], false);
        assert_eq!(json["queued"], 0);
        assert_eq!(json["volume"], 0.5);
    }
}
