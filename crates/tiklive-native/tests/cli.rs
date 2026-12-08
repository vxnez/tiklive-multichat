//! End-to-end CLI tests: JSON protocol, exit codes and the zip<->bundle pipeline
//! through the real binary, the same way `packages/server` invokes it.

use std::path::PathBuf;
use std::process::Command;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_tiklive-native")
}

fn temp_path(tag: &str) -> PathBuf {
    let mut path = std::env::temp_dir();
    path.push(format!("tiklive-cli-{tag}-{}", std::process::id()));
    path
}

#[test]
fn zip_export_then_import_round_trip_through_cli() {
    let bundle_in = temp_path("in.tlnb");
    let zip_path = temp_path("out.zip");
    let bundle_out = temp_path("out.tlnb");

    let entries = vec![
        tiklive_native::bundle::BundleEntry {
            name: "manifest.json".into(),
            data: b"{\"app\":\"tiklive\",\"schemaVersion\":1}".to_vec(),
        },
        tiklive_native::bundle::BundleEntry {
            name: "multichat/settings.json".into(),
            data: "a".repeat(4096).into_bytes(),
        },
    ];
    std::fs::write(&bundle_in, tiklive_native::bundle::encode_bundle(&entries)).unwrap();

    let export = Command::new(bin())
        .args(["zip-export", "--bundle"])
        .arg(&bundle_in)
        .arg("--output")
        .arg(&zip_path)
        .output()
        .expect("spawn tiklive-native");
    assert_eq!(export.status.code(), Some(0), "export stderr: {}", String::from_utf8_lossy(&export.stderr));
    let exported: serde_json::Value = serde_json::from_slice(&export.stdout).unwrap();
    assert_eq!(exported["ok"], true);
    assert_eq!(exported["entries"], 2);

    let import = Command::new(bin())
        .args(["zip-import", "--input"])
        .arg(&zip_path)
        .arg("--bundle")
        .arg(&bundle_out)
        .output()
        .expect("spawn tiklive-native");
    assert_eq!(import.status.code(), Some(0));
    let back = tiklive_native::bundle::decode_bundle(&std::fs::read(&bundle_out).unwrap(), None).unwrap();
    assert_eq!(back, entries);

    for path in [bundle_in, zip_path, bundle_out] {
        let _ = std::fs::remove_file(path);
    }
}

#[test]
fn zip_import_rejects_oversized_entries_with_data_exit_code() {
    let bundle_in = temp_path("big-in.tlnb");
    let zip_path = temp_path("big.zip");
    let bundle_out = temp_path("big-out.tlnb");
    let entries = vec![tiklive_native::bundle::BundleEntry {
        name: "media/blob".into(),
        data: vec![42u8; 8192],
    }];
    std::fs::write(&bundle_in, tiklive_native::bundle::encode_bundle(&entries)).unwrap();
    let _ = Command::new(bin())
        .args(["zip-export", "--bundle"])
        .arg(&bundle_in)
        .arg("--output")
        .arg(&zip_path)
        .output()
        .unwrap();

    let import = Command::new(bin())
        .args(["zip-import", "--input"])
        .arg(&zip_path)
        .arg("--bundle")
        .arg(&bundle_out)
        .args(["--max-bytes", "256"])
        .output()
        .unwrap();
    // Exit code 2 = data error: the TypeScript caller must not fall back and retry.
    assert_eq!(import.status.code(), Some(2));
    let parsed: serde_json::Value = serde_json::from_slice(&import.stdout).unwrap();
    assert_eq!(parsed["ok"], false);
    assert!(parsed["error"]
        .as_str()
        .unwrap()
        .contains("supera el tamaño máximo"));

    for path in [bundle_in, zip_path, bundle_out] {
        let _ = std::fs::remove_file(path);
    }
}

#[test]
fn tts_reports_missing_piper_as_data_error() {
    let output = Command::new(bin())
        .args([
            "tts",
            "--piper",
            "definitely-not-here",
            "--model",
            "m.onnx",
            "--config",
            "m.json",
            "--espeak-data",
            "data",
            "--output",
            "out.wav",
        ])
        .output()
        .expect("spawn tiklive-native");
    assert_eq!(output.status.code(), Some(2));
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(parsed["ok"], false);
    assert!(parsed["error"].as_str().unwrap().contains("Piper"));
}
