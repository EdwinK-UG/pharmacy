//! Saving a file the app produced (a report, a backup, a data export) to the user's Downloads
//! folder, with no dialog (final review B, MUST 2).
//!
//! A browser saves a `blob:` link with `<a download>`. Inside WebView2 that opens the browser's
//! own download bubble or a "Save as" dialog, behaves differently between WebView2 versions, and
//! cannot be tested without a person at the screen. The desktop app writes the bytes itself, to
//! `Downloads\DawaTill\`, under a safe, never-overwriting name, and the screen tells the user
//! where the file is. The web side falls back to the browser download when this fails.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// A backup of two years of trading is tens of megabytes; this only stops a runaway.
pub const MAX_FILE_BYTES: usize = 1024 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 120;
/// The kinds of file the app makes (reports, exports, backups, templates, pictures). Anything else,
/// a program or a script above all, is never written to the Downloads folder.
#[cfg(target_os = "android")]
pub const SAVED_EXTENSIONS: [&str; 6] = ["pdf", "csv", "xlsx", "json", "zip", "png"];
#[cfg(not(target_os = "android"))]
pub const SAVED_EXTENSIONS: [&str; 9] =
    ["pdf", "csv", "xlsx", "xls", "json", "dawabak", "txt", "png", "jpg"];

/// Whether a (sanitized) file name ends in one of `SAVED_EXTENSIONS`, in any letter case.
pub fn is_saved_kind(file_name: &str) -> bool {
    match file_name.rfind('.') {
        Some(i) if i > 0 => {
            let ext = file_name[i + 1..].to_ascii_lowercase();
            SAVED_EXTENSIONS.contains(&ext.as_str())
        }
        _ => false,
    }
}
const FALLBACK_NAME: &str = "download";

const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// A file name that is safe on Windows: no path parts, no characters Windows refuses, no reserved
/// device names, no trailing dots or spaces, not empty, not too long. The extension is kept.
pub fn sanitize_file_name(name: &str) -> String {
    // Only the last path component: a name can never walk into another folder.
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim_end_matches(['.', ' ']);
    let (stem, ext) = match cleaned.rfind('.') {
        Some(i) if i > 0 => (&cleaned[..i], &cleaned[i..]),
        _ => (cleaned, ""),
    };
    let stem = stem.trim_end_matches(['.', ' ']);
    let mut stem = if stem.is_empty() || stem.chars().all(|c| c == '_') {
        FALLBACK_NAME.to_string()
    } else {
        stem.to_string()
    };
    if RESERVED.contains(&stem.to_ascii_uppercase().as_str()) {
        stem.insert(0, '_');
    }
    let ext: String = ext.chars().take(16).collect();
    let keep = MAX_NAME_CHARS.saturating_sub(ext.chars().count()).max(1);
    let stem: String = stem.chars().take(keep).collect();
    format!("{stem}{ext}")
}

/// `dir/name`, or `dir/name (2).ext`, `name (3).ext` ... when that already exists: a saved file is
/// never overwritten, so two backups on one day both survive.
pub fn unique_path(dir: &Path, file_name: &str) -> PathBuf {
    let first = dir.join(file_name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match file_name.rfind('.') {
        Some(i) if i > 0 => (&file_name[..i], &file_name[i..]),
        _ => (file_name, ""),
    };
    for n in 2..10_000 {
        let candidate = dir.join(format!("{stem} ({n}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem} ({}){ext}", std::process::id()))
}

/// Writes `bytes` into `dir` (created if needed) under a safe unique name. The file appears
/// complete or not at all: it is written to a `.part` file and renamed.
pub fn write_download(dir: &Path, file_name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    if bytes.is_empty() {
        return Err("The file is empty, so nothing was saved".to_string());
    }
    if bytes.len() > MAX_FILE_BYTES {
        return Err("The file is too large to save".to_string());
    }
    let safe_name = sanitize_file_name(file_name);
    if !is_saved_kind(&safe_name) {
        return Err("DawaTill does not save this kind of file".to_string());
    }
    fs::create_dir_all(dir).map_err(|e| format!("Could not create the folder {}: {e}", dir.display()))?;
    let target = unique_path(dir, &safe_name);
    let part = target.with_extension(match target.extension() {
        Some(ext) => format!("{}.part", ext.to_string_lossy()),
        None => "part".to_string(),
    });
    let result = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&part)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&part, &target)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&part);
        return Err(format!("Could not save {}: {e}", target.display()));
    }
    Ok(target)
}

/// A file name sent as an HTTP header: percent-encoded UTF-8 (`encodeURIComponent` on the web side).
pub fn decode_header_name(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Where downloads go: `DAWA_DOWNLOAD_DIR` (an absolute path, used by the smoke test) or else the
/// user's Downloads folder, in a `DawaTill` sub-folder.
pub fn download_dir(user_downloads: Option<PathBuf>, env_override: Option<String>) -> Result<PathBuf, String> {
    if let Some(custom) = env_override.filter(|p| !p.trim().is_empty()) {
        let p = PathBuf::from(custom.trim());
        if p.is_absolute() {
            return Ok(p);
        }
    }
    user_downloads
        .map(|d| d.join("DawaTill"))
        .ok_or_else(|| "This computer has no Downloads folder".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dawa-savefile-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn names_are_made_safe() {
        assert_eq!(sanitize_file_name("sales-by-day_2026.xlsx"), "sales-by-day_2026.xlsx");
        assert_eq!(sanitize_file_name("dawa-backup-2026-11-28-0915.dawabak"), "dawa-backup-2026-11-28-0915.dawabak");
        assert_eq!(sanitize_file_name("..\\..\\Windows\\evil.exe"), "evil.exe");
        assert_eq!(sanitize_file_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_file_name("a<b>c:d\"e|f?g*h.txt"), "a_b_c_d_e_f_g_h.txt");
        assert_eq!(sanitize_file_name("  spaced name .txt  "), "spaced name.txt");
        assert_eq!(sanitize_file_name(".hidden"), "hidden");
        assert_eq!(sanitize_file_name("trailing."), "trailing");
        assert_eq!(sanitize_file_name(""), "download");
        assert_eq!(sanitize_file_name("..."), "download");
        assert_eq!(sanitize_file_name("\u{0}\n\t"), "download");
        assert_eq!(sanitize_file_name("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_file_name("nul"), "_nul");
        assert_eq!(sanitize_file_name("com1.json"), "_com1.json");
        assert_eq!(sanitize_file_name("console.txt"), "console.txt");
        let long = sanitize_file_name(&format!("{}.xlsx", "x".repeat(300)));
        assert!(long.chars().count() <= 120 && long.ends_with(".xlsx"));
    }

    #[test]
    fn a_saved_file_is_never_overwritten() {
        let dir = temp("unique");
        let a = write_download(&dir, "report.xlsx", b"one").unwrap();
        let b = write_download(&dir, "report.xlsx", b"two").unwrap();
        let c = write_download(&dir, "report.xlsx", b"three").unwrap();
        assert_eq!(a.file_name().unwrap(), "report.xlsx");
        assert_eq!(b.file_name().unwrap(), "report (2).xlsx");
        assert_eq!(c.file_name().unwrap(), "report (3).xlsx");
        assert_eq!(fs::read(&a).unwrap(), b"one");
        assert_eq!(fs::read(&b).unwrap(), b"two");
        assert_eq!(fs::read(&c).unwrap(), b"three");
        // no half-written files are left behind
        assert!(fs::read_dir(&dir).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".part")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_name_cannot_escape_the_folder() {
        let dir = temp("escape");
        let saved = write_download(&dir, "../../outside.txt", b"x").unwrap();
        assert_eq!(saved.parent().unwrap(), dir);
        assert_eq!(saved.file_name().unwrap(), "outside.txt");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_and_oversized_files_are_refused() {
        let dir = temp("limits");
        assert!(write_download(&dir, "x.txt", b"").is_err());
        assert!(!dir.exists() || fs::read_dir(&dir).unwrap().next().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn header_names_are_percent_decoded() {
        assert_eq!(decode_header_name("report.xlsx"), "report.xlsx");
        assert_eq!(decode_header_name("sales%20by%20day.xlsx"), "sales by day.xlsx");
        assert_eq!(decode_header_name("caf%C3%A9.json"), "caf\u{e9}.json");
        assert_eq!(decode_header_name("100%"), "100%");
        assert_eq!(decode_header_name("a%zzb"), "a%zzb");
        assert_eq!(decode_header_name("%"), "%");
        assert_eq!(decode_header_name("x%2"), "x%2");
        assert_eq!(decode_header_name(""), "");
    }

    #[test]
    fn the_download_folder_is_decided_in_one_place() {
        let home = Some(PathBuf::from("C:\\Users\\Pharm\\Downloads"));
        assert_eq!(download_dir(home.clone(), None).unwrap(), PathBuf::from("C:\\Users\\Pharm\\Downloads").join("DawaTill"));
        assert!(download_dir(None, None).is_err());
        // an override must be an absolute path; anything else is ignored
        let abs = std::env::temp_dir().to_string_lossy().into_owned();
        assert_eq!(download_dir(home.clone(), Some(abs.clone())).unwrap(), PathBuf::from(abs));
        assert_eq!(
            download_dir(home.clone(), Some("relative\\dir".to_string())).unwrap(),
            PathBuf::from("C:\\Users\\Pharm\\Downloads").join("DawaTill")
        );
        assert_eq!(
            download_dir(home, Some("   ".to_string())).unwrap(),
            PathBuf::from("C:\\Users\\Pharm\\Downloads").join("DawaTill")
        );
    }

    #[test]
    fn works_without_an_extension() {
        // Unique names still work for a name without an extension (write_download now refuses
        // such a name, below; unique_path is what named it).
        let dir = temp("noext");
        fs::create_dir_all(&dir).unwrap();
        let a = unique_path(&dir, "README");
        fs::write(&a, b"a").unwrap();
        let b = unique_path(&dir, "README");
        assert_eq!(a.file_name().unwrap(), "README");
        assert_eq!(b.file_name().unwrap(), "README (2)");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saves_only_the_kinds_of_file_the_app_makes() {
        let dir = temp("kinds");
        for name in ["report.xlsx", "Report.PDF", "backup.dawabak", "count.dawapack.json", "a.csv"] {
            assert!(write_download(&dir, name, b"x").is_ok(), "{name}");
        }
        for name in ["setup.exe", "run.bat", "x.hta", "y.lnk", "z.cmd", "page.html", "a.js", "README", "x.pdf.exe"] {
            assert!(write_download(&dir, name, b"x").is_err(), "{name}");
        }
        let left: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left.len(), 5);
        let _ = fs::remove_dir_all(&dir);
    }
}
