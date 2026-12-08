//! JSON/CLI entry point. Every subcommand prints one JSON object on stdout and uses the
//! exit code as the machine-readable status:
//!
//!   0 = ok, 1 = infrastructure error (caller may fall back to the TypeScript engine),
//!   2 = data error (bad archive, zip-slip, over limits; the caller must surface it).
//!
//! stdout is reserved for the JSON result; diagnostics go to stderr.

use std::io::Read;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use serde_json::json;

use tiklive_native::tts::{run_piper, TtsRequest};
use tiklive_native::zip::{
    zip_export, zip_import, ZipError, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_ENTRY_BYTES,
};

#[derive(Parser)]
#[command(
    name = "tiklive-native",
    version,
    about = "Native helpers for tiklive: Piper TTS and fast ZIP backups"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run Piper once: text on stdin (or --text-file), WAV written to --output.
    Tts {
        #[arg(long)]
        piper: PathBuf,
        #[arg(long)]
        model: PathBuf,
        #[arg(long)]
        config: PathBuf,
        #[arg(long = "espeak-data")]
        espeak_data: PathBuf,
        #[arg(long, default_value_t = 1.0)]
        length_scale: f64,
        #[arg(long)]
        output: PathBuf,
        /// Read the text from a file instead of stdin.
        #[arg(long)]
        text_file: Option<PathBuf>,
    },
    /// Compress a TLNB bundle file into a standard ZIP.
    ZipExport {
        #[arg(long)]
        bundle: PathBuf,
        #[arg(long)]
        output: PathBuf,
    },
    /// Decompress a ZIP into a TLNB bundle, validating names and sizes.
    ZipImport {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        bundle: PathBuf,
        #[arg(long, default_value_t = DEFAULT_MAX_ENTRIES)]
        max_entries: usize,
        #[arg(long, default_value_t = DEFAULT_MAX_ENTRY_BYTES)]
        max_bytes: u64,
    },
}

fn emit(value: serde_json::Value) {
    println!("{value}");
}

fn read_text(text_file: &Option<PathBuf>) -> Result<String, String> {
    match text_file {
        Some(path) => std::fs::read_to_string(path).map_err(|e| format!("No se pudo leer el texto: {e}")),
        None => {
            let mut buffer = String::new();
            std::io::stdin()
                .read_to_string(&mut buffer)
                .map_err(|e| format!("No se pudo leer stdin: {e}"))?;
            Ok(buffer)
        }
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Command::Tts {
            piper,
            model,
            config,
            espeak_data,
            length_scale,
            output,
            text_file,
        } => match read_text(&text_file) {
            Err(error) => {
                emit(json!({ "ok": false, "error": error }));
                ExitCode::from(1)
            }
            Ok(text) => {
                let request = TtsRequest {
                    piper: piper.display().to_string(),
                    model: model.display().to_string(),
                    config: config.display().to_string(),
                    espeak_data: espeak_data.display().to_string(),
                    length_scale,
                    output: output.display().to_string(),
                    text: text.trim_end_matches('\n').to_string(),
                };
                match run_piper(&request) {
                    Ok(()) => {
                        emit(json!({ "ok": true, "output": request.output }));
                        ExitCode::SUCCESS
                    }
                    Err(failure) => {
                        emit(json!({ "ok": false, "error": failure.message }));
                        ExitCode::from(2)
                    }
                }
            }
        },
        Command::ZipExport { bundle, output } => match zip_export(&bundle, &output) {
            Ok((entries, bytes)) => {
                emit(json!({ "ok": true, "entries": entries, "bytes": bytes }));
                ExitCode::SUCCESS
            }
            Err(ZipError::Data(error)) => {
                emit(json!({ "ok": false, "error": error }));
                ExitCode::from(2)
            }
            Err(ZipError::Infra(error)) => {
                emit(json!({ "ok": false, "error": error }));
                ExitCode::from(1)
            }
        },
        Command::ZipImport {
            input,
            bundle,
            max_entries,
            max_bytes,
        } => match zip_import(&input, &bundle, max_entries, max_bytes) {
            Ok((entries, bytes)) => {
                emit(json!({ "ok": true, "entries": entries, "bytes": bytes }));
                ExitCode::SUCCESS
            }
            Err(ZipError::Data(error)) => {
                emit(json!({ "ok": false, "error": error }));
                ExitCode::from(2)
            }
            Err(ZipError::Infra(error)) => {
                emit(json!({ "ok": false, "error": error }));
                ExitCode::from(1)
            }
        },
    }
}
