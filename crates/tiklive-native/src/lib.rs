//! tiklive-native: the small native half of the hybrid desktop stack.
//!
//! Only the pieces where a long-running JS process pays for itself are moved here:
//! running/cancelling the Piper TTS child process, and ZIP backup packing/unpacking.
//! All business logic (rules, counters, stores, connectors, overlays) stays in
//! TypeScript. The server treats this binary as optional and falls back transparently.

pub mod bundle;
pub mod tts;
pub mod zip;

pub use bundle::{BundleEntry, BUNDLE_MAGIC, BUNDLE_VERSION};
