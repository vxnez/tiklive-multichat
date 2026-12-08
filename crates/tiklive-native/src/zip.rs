//! Fast, safe ZIP packaging for backups.
//!
//! `tiklive zip-export` turns a bundle container (see [`crate::bundle`]) into a standard
//! deflate ZIP. `tiklive zip-import` reads a ZIP back into a bundle, applying the same
//! hard limits and zip-slip rules the TypeScript codec enforces, so either engine can
//! read the other's output. Errors split in two kinds: `Data` means the archive itself is
//! invalid (the caller must surface it), `Infra` means an I/O problem on this machine
//! (the caller may fall back to the TypeScript implementation).
//!
//! Entry names and messages mirror `packages/server/src/multichat/backup.ts` exactly so
//! the native engine is behavior-compatible with the TS one.

use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;

use zip::write::FileOptions;
use zip::CompressionMethod;
use zip::ZipArchive;

use crate::bundle::{decode_bundle, encode_bundle, BundleEntry};

/// Mirrors MAX_BACKUP_ENTRIES in backup.ts.
pub const DEFAULT_MAX_ENTRIES: usize = 5_000;
/// Mirrors MAX_BACKUP_ENTRY_BYTES in backup.ts (25 MiB per file).
pub const DEFAULT_MAX_ENTRY_BYTES: u64 = 25 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum ZipError {
    /// The archive is malformed, unsafe or over the limits. Not retryable by fallback.
    Data(String),
    /// An I/O failure on this machine. The caller may fall back to the TS codec.
    Infra(String),
}

impl ZipError {
    pub fn is_data(&self) -> bool {
        matches!(self, ZipError::Data(_))
    }

    pub fn message(&self) -> &str {
        match self {
            ZipError::Data(m) | ZipError::Infra(m) => m,
        }
    }
}

impl From<std::io::Error> for ZipError {
    fn from(error: std::io::Error) -> Self {
        ZipError::Infra(error.to_string())
    }
}

/// Normalizes a ZIP entry name and rejects anything that could escape the data
/// directory (zip-slip): absolute paths, drive letters, `..` segments. Port of
/// `safeRelativePath` in backup.ts, including its error messages.
pub fn safe_relative_path(name: &str) -> Result<String, ZipError> {
    let normalized = name.replace('\\', "/");
    if normalized.is_empty() {
        return Err(ZipError::Data("Nombre de archivo vacío en el respaldo.".into()));
    }
    if normalized.starts_with('/') {
        return Err(ZipError::Data(format!("Ruta absoluta no permitida: {name}")));
    }
    let drive_like = normalized.len() >= 2
        && normalized.as_bytes()[0].is_ascii_alphabetic()
        && normalized.as_bytes()[1] == b':';
    if drive_like {
        return Err(ZipError::Data(format!("Ruta con unidad no permitida: {name}")));
    }
    let parts: Vec<&str> = normalized.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    if parts.is_empty() || parts.iter().any(|p| *p == "..") {
        return Err(ZipError::Data(format!("Ruta insegura en el respaldo: {name}")));
    }
    Ok(parts.join("/"))
}

/// Compresses a bundle file into a standard ZIP (deflate; the zip crate still stores
/// incompressible members efficiently). Returns (entry_count, uncompressed_bytes).
pub fn zip_export(bundle_path: &Path, output_path: &Path) -> Result<(usize, u64), ZipError> {
    let bundle = std::fs::read(bundle_path)?;
    let entries = decode_bundle(&bundle, Some(DEFAULT_MAX_ENTRIES))
        .map_err(|error| ZipError::Infra(error.to_string()))?;

    let file = File::create(output_path)?;
    let mut writer = ZipWriter::new(file);
    // No explicit timestamps: backup consumers read entry content only, and the
    // TypeScript codec's DOS header time is likewise never asserted.
    let options = FileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(6));

    let mut bytes = 0u64;
    for entry in &entries {
        // Exported names are already safe (they come from the TS collector), but keep
        // the check so a hand-fed bundle can never write a traversal entry.
        let name = safe_relative_path(&entry.name)?;
        writer.write_file(&name, &entry.data, options.clone())?;
        bytes += entry.data.len() as u64;
    }
    writer.finish()?;
    Ok((entries.len(), bytes))
}

struct ZipWriter {
    inner: zip::ZipWriter<File>,
}

impl ZipWriter {
    fn new(file: File) -> Self {
        Self {
            inner: zip::ZipWriter::new(file),
        }
    }

    fn write_file(&mut self, name: &str, data: &[u8], options: FileOptions<'_, ()>) -> Result<(), ZipError> {
        self.inner
            .start_file(name, options)
            .map_err(|e| ZipError::Infra(format!("No se pudo escribir {name}: {e}")))?;
        self.inner
            .write_all(data)
            .map_err(|e| ZipError::Infra(format!("No se pudo escribir {name}: {e}")))?;
        Ok(())
    }

    fn finish(self) -> Result<(), ZipError> {
        self.inner
            .finish()
            .map_err(|e| ZipError::Infra(format!("No se pudo cerrar el .zip: {e}")))?;
        Ok(())
    }
}

/// Reads a ZIP into a bundle file, validating names and sizes. Directory entries are
/// skipped. The output uses the same container `zip-export` consumes.
pub fn zip_import(
    zip_path: &Path,
    bundle_path: &Path,
    max_entries: usize,
    max_entry_bytes: u64,
) -> Result<(usize, u64), ZipError> {
    let file = File::open(zip_path).map_err(|e| ZipError::Infra(format!("No se pudo abrir el .zip: {e}")))?;
    let mut archive = ZipArchive::new(file).map_err(|_| {
        ZipError::Data("El archivo no es un .zip válido (falta el fin de archivo).".into())
    })?;

    let count = archive.len();
    if count > max_entries {
        return Err(ZipError::Data(format!(
            "El respaldo contiene demasiados archivos ({count})."
        )));
    }

    let mut entries: Vec<BundleEntry> = Vec::new();
    let mut total_bytes = 0u64;
    for index in 0..count {
        let mut read = archive
            .by_index(index)
            .map_err(|e| ZipError::Data(format!("El respaldo está dañado ({e}).")))?;
        let raw_name = read.name().to_string();
        if read.is_dir() {
            continue;
        }
        // Reject unsafe names before touching the data (defense in depth against zip slip).
        let name = safe_relative_path(&raw_name)?;
        let method = read.compression();
        if method != CompressionMethod::Stored && method != CompressionMethod::Deflated {
            return Err(ZipError::Data(format!(
                "Método de compresión no compatible en {raw_name}."
            )));
        }
        if read.size() > max_entry_bytes {
            return Err(ZipError::Data(format!(
                "El archivo {raw_name} supera el tamaño máximo permitido."
            )));
        }
        // The declared size can lie; cap the actual read too.
        let mut data = Vec::new();
        let limit = max_entry_bytes.saturating_add(1);
        let read_len = (&mut read)
            .take(limit)
            .read_to_end(&mut data)
            .map_err(|_| ZipError::Data(format!("Entrada corrupta en el respaldo: {raw_name}")))? as u64;
        if read_len > max_entry_bytes {
            return Err(ZipError::Data(format!(
                "El archivo {raw_name} supera el tamaño máximo permitido."
            )));
        }
        total_bytes += data.len() as u64;
        entries.push(BundleEntry { name, data });
    }

    let bundle = encode_bundle(&entries);
    let mut out = File::create(bundle_path)?;
    out.write_all(&bundle)?;
    Ok((entries.len(), total_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::BundleEntry;
    use std::path::PathBuf;

    fn temp_path(tag: &str) -> PathBuf {
        let mut path = std::env::temp_dir();
        let unique = format!(
            "tiklive-native-test-{tag}-{}-{}",
            std::process::id(),
            uuid_like_suffix()
        );
        path.push(unique);
        path
    }

    fn uuid_like_suffix() -> u64 {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        COUNTER.fetch_add(1, Ordering::SeqCst)
    }

    #[test]
    fn safe_relative_path_accepts_clean_names() {
        assert_eq!(safe_relative_path("multichat\\settings.json").unwrap(), "multichat/settings.json");
        assert_eq!(safe_relative_path("./points//global.json").unwrap(), "points/global.json");
        assert_eq!(safe_relative_path("manifest.json").unwrap(), "manifest.json");
    }

    #[test]
    fn safe_relative_path_rejects_zip_slip_and_absolute_paths() {
        assert!(safe_relative_path("../escape.txt")
            .err()
            .unwrap()
            .message()
            .contains("Ruta insegura"));
        assert!(safe_relative_path("multichat/../../escape.txt")
            .err()
            .unwrap()
            .message()
            .contains("Ruta insegura"));
        assert!(safe_relative_path("/etc/passwd")
            .err()
            .unwrap()
            .message()
            .contains("Ruta absoluta"));
        assert!(safe_relative_path("C:\\Windows\\evil.dll")
            .err()
            .unwrap()
            .message()
            .contains("unidad no permitida"));
        assert!(safe_relative_path("")
            .err()
            .unwrap()
            .message()
            .contains("vacío"));
    }

    #[test]
    fn export_import_round_trip() {
        let zip_path = temp_path("rt.zip");
        let bundle_in = temp_path("rt-in.tlnb");
        let bundle_out = temp_path("rt-out.tlnb");

        let text = "contenido repetido ".repeat(256);
        let random: Vec<u8> = (0..=255u8).map(|i| i.wrapping_mul(110).wrapping_add(123)).collect();
        let entries = vec![
            BundleEntry {
                name: "manifest.json".into(),
                data: b"{\"app\":\"tiklive\"}".to_vec(),
            },
            BundleEntry {
                name: "multichat/settings.json".into(),
                data: text.as_bytes().to_vec(),
            },
            BundleEntry {
                name: "media/blob".into(),
                data: random.clone(),
            },
            BundleEntry {
                name: "empty.json".into(),
                data: Vec::new(),
            },
        ];
        std::fs::write(&bundle_in, encode_bundle(&entries)).unwrap();

        let (count, bytes) = zip_export(&bundle_in, &zip_path).unwrap();
        assert_eq!(count, entries.len());
        assert_eq!(bytes, entries.iter().map(|e| e.data.len() as u64).sum::<u64>());

        // The archive really is a zip.
        let head = {
            let mut buf = [0u8; 4];
            File::open(&zip_path).unwrap().read_exact(&mut buf).unwrap();
            buf
        };
        assert_eq!(&head, b"PK\x03\x04");

        let (imported, imported_bytes) = zip_import(&zip_path, &bundle_out, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_ENTRY_BYTES)
            .unwrap();
        assert_eq!(imported, entries.len());
        assert_eq!(imported_bytes, bytes);
        let back = decode_bundle(&std::fs::read(&bundle_out).unwrap(), None).unwrap();
        assert_eq!(back, entries);

        for path in [zip_path, bundle_in, bundle_out] {
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn import_enforces_size_cap() {
        let zip_path = temp_path("cap.zip");
        let bundle_in = temp_path("cap.tlnb");
        let bundle_out = temp_path("cap-out.tlnb");
        let entries = vec![BundleEntry {
            name: "media/big.bin".into(),
            data: vec![7u8; 4096],
        }];
        std::fs::write(&bundle_in, encode_bundle(&entries)).unwrap();
        zip_export(&bundle_in, &zip_path).unwrap();

        let error = zip_import(&zip_path, &bundle_out, DEFAULT_MAX_ENTRIES, 512).unwrap_err();
        assert!(error.is_data());
        assert!(error.message().contains("supera el tamaño máximo"));

        for path in [zip_path, bundle_in, bundle_out] {
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn import_rejects_non_zip_input() {
        let path = temp_path("not-a-zip.bin");
        std::fs::write(&path, b"this is definitely not a zip archive at all").unwrap();
        let error = zip_import(&path, &temp_path("nope.tlnb"), 10, 1024).unwrap_err();
        assert!(matches!(error, ZipError::Data(_)));
        let _ = std::fs::remove_file(path);
    }
}
