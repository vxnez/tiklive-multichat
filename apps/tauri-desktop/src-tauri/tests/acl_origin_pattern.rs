use std::str::FromStr;

use tauri::utils::url::UrlPattern;
use tauri::Url;

fn pattern(p: &str) -> Option<UrlPattern> {
    UrlPattern::from_str(p).ok()
}

#[test]
fn remote_pattern_with_wildcard_port_matches_dashboard_url() {
    let p = pattern("http://127.0.0.1:*/**").expect("pattern should parse");
    let url = Url::parse("http://127.0.0.1:8090/multichat.html").unwrap();
    assert!(p.test(&url), "wildcard port pattern should match 127.0.0.1:8090");
}

#[test]
fn remote_pattern_with_wildcard_port_matches_player_url() {
    let p = pattern("http://127.0.0.1:*/**").unwrap();
    let url = Url::parse("http://127.0.0.1:8120/overlays/actions.html").unwrap();
    assert!(p.test(&url));
}

#[test]
fn remote_pattern_with_wildcard_port_matches_localhost_url() {
    let p = pattern("http://localhost:*/**").unwrap();
    let url = Url::parse("http://localhost:8090/multichat.html").unwrap();
    assert!(p.test(&url));
}

#[test]
fn remote_pattern_does_not_match_other_host() {
    let p = pattern("http://127.0.0.1:*/**").unwrap();
    let url = Url::parse("http://example.com/multichat.html").unwrap();
    assert!(!p.test(&url));
}
