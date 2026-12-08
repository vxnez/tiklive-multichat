//! Binary entry-bundle format shared with `packages/server`.
//!
//! The TypeScript side collects backup entries as (name, bytes) pairs and needs to hand
//! them to this binary without base64 bloat. The container is deliberately dumb:
//!
//! ```text
//! "TLNB" | u32 version(1) | u32 entry_count
//! per entry: u32 name_len | name utf8 | u64 data_len | data
//! ```
//!
//! Little-endian. All integers are fixed width so both readers can fail fast on
//! truncated input instead of producing partial work.

use std::fmt;

pub const BUNDLE_MAGIC: &[u8; 4] = b"TLNB";
pub const BUNDLE_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleEntry {
    pub name: String,
    pub data: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum BundleError {
    Truncated,
    BadMagic,
    UnsupportedVersion(u32),
    InvalidUtf8,
    TooManyEntries,
}

impl fmt::Display for BundleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BundleError::Truncated => write!(f, "El paquete de entradas está truncado."),
            BundleError::BadMagic => write!(f, "El paquete de entradas no es válido."),
            BundleError::UnsupportedVersion(v) => write!(f, "Versión de paquete no soportada: {v}."),
            BundleError::InvalidUtf8 => write!(f, "Nombre de entrada no válido en el paquete."),
            BundleError::TooManyEntries => write!(f, "El paquete contiene demasiadas entradas."),
        }
    }
}

impl std::error::Error for BundleError {}

pub fn encode_bundle(entries: &[BundleEntry]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(BUNDLE_MAGIC);
    out.extend_from_slice(&BUNDLE_VERSION.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for entry in entries {
        let name = entry.name.as_bytes();
        out.extend_from_slice(&(name.len() as u32).to_le_bytes());
        out.extend_from_slice(name);
        out.extend_from_slice(&(entry.data.len() as u64).to_le_bytes());
        out.extend_from_slice(&entry.data);
    }
    out
}

fn take<'a>(slice: &'a [u8], at: &mut usize, n: usize) -> Result<&'a [u8], BundleError> {
    if slice.len() < *at + n {
        return Err(BundleError::Truncated);
    }
    let part = &slice[*at..*at + n];
    *at += n;
    Ok(part)
}

/// Reader with an optional entry cap; `None` means unbounded.
pub fn decode_bundle(bytes: &[u8], max_entries: Option<usize>) -> Result<Vec<BundleEntry>, BundleError> {
    if bytes.len() < 12 || &bytes[0..4] != BUNDLE_MAGIC {
        return Err(BundleError::BadMagic);
    }
    let mut pos = 4;
    let version = u32::from_le_bytes(take(bytes, &mut pos, 4)?.try_into().unwrap());
    if version != BUNDLE_VERSION {
        return Err(BundleError::UnsupportedVersion(version));
    }
    let count = u32::from_le_bytes(take(bytes, &mut pos, 4)?.try_into().unwrap()) as usize;
    if let Some(max) = max_entries {
        if count > max {
            return Err(BundleError::TooManyEntries);
        }
    }
    let mut entries = Vec::with_capacity(count.min(1024));
    for _ in 0..count {
        let name_len = u32::from_le_bytes(take(bytes, &mut pos, 4)?.try_into().unwrap()) as usize;
        let name = String::from_utf8(take(bytes, &mut pos, name_len)?.to_vec())
            .map_err(|_| BundleError::InvalidUtf8)?;
        let data_len = u64::from_le_bytes(take(bytes, &mut pos, 8)?.try_into().unwrap()) as usize;
        let data = take(bytes, &mut pos, data_len)?.to_vec();
        entries.push(BundleEntry { name, data });
    }
    if pos != bytes.len() {
        return Err(BundleError::Truncated);
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, data: &[u8]) -> BundleEntry {
        BundleEntry {
            name: name.to_string(),
            data: data.to_vec(),
        }
    }

    #[test]
    fn round_trips_entries() {
        let entries = vec![
            entry("manifest.json", b"{\"app\":\"tiklive\"}"),
            entry("multichat/acentos.json", "contenido con acentos ñ".as_bytes()),
            entry("media/blob", &[0u8, 255, 128, 1, 2, 3]),
            entry("empty.json", b""),
        ];
        let bytes = encode_bundle(&entries);
        let back = decode_bundle(&bytes, None).expect("decode");
        assert_eq!(entries, back);
    }

    #[test]
    fn rejects_truncated_input() {
        let bytes = encode_bundle(&[entry("a", b"hello")]);
        assert_eq!(
            decode_bundle(&bytes[..bytes.len() - 1], None).err(),
            Some(BundleError::Truncated)
        );
    }

    #[test]
    fn rejects_bad_magic_and_version() {
        assert_eq!(decode_bundle(b"NOPE1234", None).err(), Some(BundleError::BadMagic));
        let mut bytes = encode_bundle(&[entry("a", b"x")]);
        bytes[4..8].copy_from_slice(&9u32.to_le_bytes());
        assert_eq!(
            decode_bundle(&bytes, None).err(),
            Some(BundleError::UnsupportedVersion(9))
        );
    }

    #[test]
    fn enforces_entry_cap() {
        let bytes = encode_bundle(&[entry("a", b"x"), entry("b", b"y")]);
        assert_eq!(decode_bundle(&bytes, Some(1)).err(), Some(BundleError::TooManyEntries));
        assert!(decode_bundle(&bytes, Some(2)).is_ok());
    }
}
