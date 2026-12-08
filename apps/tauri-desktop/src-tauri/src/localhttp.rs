//! Minimal loopback HTTP for the sidecar's JSON API. The dashboard and the API speak
//! plain HTTP on 127.0.0.1; no TLS, no cookies. One-shot connections keep the shell's
//! dependency surface tiny (ureq, no async runtime).

use std::time::Duration;

/// GET /api/soundboard → Vec<(shortcut, pad_id)> for pads that have a global shortcut.
pub fn list_pads(port: u16) -> Result<Vec<(String, String)>, String> {
    let url = format!("http://127.0.0.1:{port}/api/soundboard");
    let response = ureq::get(&url)
        .timeout(Duration::from_secs(2))
        .call()
        .map_err(|e| e.to_string())?;
    let body: serde_json::Value = response.into_json().map_err(|e| e.to_string())?;
    let pads = body
        .get("pads")
        .and_then(|p| p.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for pad in pads {
        let shortcut = pad.get("shortcut").and_then(|s| s.as_str()).unwrap_or("");
        let id = pad.get("id").and_then(|s| s.as_str()).unwrap_or("");
        if !shortcut.is_empty() && !id.is_empty() {
            out.push((shortcut.to_string(), id.to_string()));
        }
    }
    Ok(out)
}

/// POST /api/soundboard/:id/play — the same route the dashboard button hits.
pub fn play_pad(port: u16, pad_id: &str) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{port}/api/soundboard/{pad_id}/play");
    let response = ureq::post(&url)
        .timeout(Duration::from_secs(2))
        .call()
        .map_err(|e| e.to_string())?;
    let status = response.status();
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("play returned {status}"))
    }
}
