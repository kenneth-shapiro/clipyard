//! Crash-safe project persistence: write to a temp file in the same folder, flush, then rename.

use crate::error::{CoreError, CoreResult};
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;

/// Atomically replace `path` with `bytes`. The previous file stays intact if anything fails.
///
/// Test and debug builds can make this fail exactly like a full disk (see [`crate::testing`]).
pub fn write_atomic(path: &Path, bytes: &[u8], action: &str) -> CoreResult<()> {
    if crate::testing::simulate_disk_full() {
        return Err(CoreError::from_io(&std::io::Error::from_raw_os_error(if cfg!(windows) { 112 } else { 28 }), action));
    }
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| CoreError::Invalid(format!("Couldn't {action}: choose a folder.")))?;
    if !dir.is_dir() {
        return Err(CoreError::NotFound(format!("Couldn't {action}: the folder {} doesn't exist.", dir.display())));
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "project".into());
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let write = || -> std::io::Result<()> {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    };
    if let Err(e) = write() {
        let _ = std::fs::remove_file(&tmp);
        return Err(CoreError::from_io(&e, action));
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(CoreError::from_io(&e, action));
    }
    Ok(())
}

/// Read a UTF-8 text file, refusing anything larger than `max_bytes`.
pub fn read_text_limited(path: &Path, max_bytes: u64, action: &str) -> CoreResult<String> {
    let f = File::open(path).map_err(|e| CoreError::from_io(&e, action))?;
    let len = f.metadata().map_err(|e| CoreError::from_io(&e, action))?.len();
    if len > max_bytes {
        return Err(CoreError::Invalid(format!(
            "Couldn't {action}: the file is too large ({} MB; the limit is {} MB).",
            len / 1_048_576,
            max_bytes / 1_048_576
        )));
    }
    let mut s = String::new();
    f.take(max_bytes + 1)
        .read_to_string(&mut s)
        .map_err(|_| CoreError::Invalid(format!("Couldn't {action}: the file is not UTF-8 text.")))?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn atomic_write_replaces_and_cleans_up() {
        let dir = std::env::temp_dir().join(format!("clipyard-io-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.clipyard");
        write_atomic(&p, b"one", "save").unwrap();
        write_atomic(&p, b"two", "save").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
        let leftovers: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).collect();
        assert!(leftovers.is_empty());
        let missing = write_atomic(&dir.join("nope").join("x"), b"x", "save").unwrap_err();
        assert_eq!(missing.kind(), "notFound");
        let big = read_text_limited(&p, 1, "open").unwrap_err();
        assert_eq!(big.kind(), "invalid");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
