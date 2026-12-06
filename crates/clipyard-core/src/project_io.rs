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

/// A Windows-safe folder and file name for a project called `name`: characters Windows forbids
/// become `_`, trailing dots and spaces go, device names (CON, NUL, COM1…) get a leading `_`, and
/// the result is at most 80 characters.
pub fn project_folder_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }).collect();
    let mut s: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    s = s.chars().take(80).collect();
    let s = s.trim_end_matches(['.', ' ']).trim_start().to_string();
    if s.is_empty() {
        return "Untitled project".into();
    }
    let stem = s.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        format!("_{s}")
    } else {
        s
    }
}

/// Make a new folder for a project inside `root` (created if needed) and return the path of the
/// project file to save in it: `root/<name>/<name>.clipyard`. An existing folder is never reused;
/// the next free name gets a number, as in `Trip (2)`.
pub fn create_project_folder(root: &Path, name: &str) -> CoreResult<std::path::PathBuf> {
    let action = "create the project folder";
    if !root.is_absolute() {
        return Err(CoreError::Invalid(format!("Couldn't {action}: choose a full folder path.")));
    }
    std::fs::create_dir_all(root).map_err(|e| CoreError::from_io(&e, action))?;
    let base = project_folder_name(name);
    for n in 1..1000 {
        let folder = if n == 1 { base.clone() } else { format!("{base} ({n})") };
        let dir = root.join(&folder);
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir.join(format!("{folder}.clipyard"))),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(CoreError::from_io(&e, action)),
        }
    }
    Err(CoreError::Invalid(format!("Couldn't {action}: too many projects named “{base}” in {}.", root.display())))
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

    #[test]
    fn project_folder_names_are_windows_safe() {
        assert_eq!(project_folder_name("My first reel"), "My first reel");
        assert_eq!(project_folder_name("Trip: day 1/2?"), "Trip_ day 1_2_");
        assert_eq!(project_folder_name("  spaced   out  "), "spaced out");
        assert_eq!(project_folder_name("ends with dots..."), "ends with dots");
        assert_eq!(project_folder_name("   "), "Untitled project");
        assert_eq!(project_folder_name("..."), "Untitled project");
        assert_eq!(project_folder_name("con"), "_con");
        assert_eq!(project_folder_name("COM3.final"), "_COM3.final");
        assert_eq!(project_folder_name("Combo"), "Combo");
        assert_eq!(project_folder_name(&"x".repeat(200)).chars().count(), 80);
    }

    #[test]
    fn project_folders_never_reuse_an_existing_folder() {
        let root = std::env::temp_dir().join(format!("clipyard-projects-{}", std::process::id())).join("nested root");
        let _ = std::fs::remove_dir_all(root.parent().unwrap());
        let a = create_project_folder(&root, "Trip").unwrap();
        assert_eq!(a, root.join("Trip").join("Trip.clipyard"));
        assert!(root.join("Trip").is_dir());
        let b = create_project_folder(&root, "Trip").unwrap();
        assert_eq!(b, root.join("Trip (2)").join("Trip (2).clipyard"));
        write_atomic(&b, b"{}", "save").unwrap();
        assert_eq!(create_project_folder(Path::new("relative"), "x").unwrap_err().kind(), "invalid");
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }
}
