//! The history of the clipboard-indicator extension (Rust): its registry file
//! is a JSON array of entries, oldest first, and is only ever read here.

use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde::de::{SeqAccess, Visitor};
use serde_json::Value;

/// The extension's uuid, also the name of its cache directory.
const UUID: &str = "clipboard-indicator@tudmotu.com";
const REGISTRY: &str = "registry.txt";
const BACKUP: &str = "registry.txt~";
/// A bigger file is damage, not a clipboard history.
const MAX_BYTES: u64 = 512 << 20;
const DEFAULT_MIME: &str = "text/plain;charset=utf-8";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    Text(String),
    File(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Legacy {
    pub pinned: bool,
    pub mime: String,
    pub source: Source,
    pub copied_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct History {
    pub entries: Vec<Legacy>,
    pub skipped: u32,
}

/// `$XDG_CACHE_HOME` (or `~/.cache`) + `/clipboard-indicator@tudmotu.com`.
pub fn default_dir() -> Option<PathBuf> {
    let base = match std::env::var_os("XDG_CACHE_HOME") {
        Some(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => {
            let home = std::env::var_os("HOME").filter(|home| !home.is_empty())?;
            PathBuf::from(home).join(".cache")
        }
    };
    Some(base.join(UUID))
}

/// Read another manager's history. Nothing in `dir` is written, moved or deleted.
pub fn read_clipboard_indicator(dir: &Path) -> io::Result<History> {
    match load(dir, &dir.join(REGISTRY)) {
        Ok(history) => Ok(history),
        // The extension moves a registry it could not read out of the way.
        Err(first) => match load(dir, &dir.join(BACKUP)) {
            Ok(history) => Ok(history),
            Err(_) => Err(first),
        },
    }
}

fn load(dir: &Path, path: &Path) -> io::Result<History> {
    let mut file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if meta.len() > MAX_BYTES {
        return Err(refused(path));
    }
    let base_ms = meta.modified().map_or_else(|_| millis(SystemTime::now()), millis);
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(refused(path));
    }
    let parsed = parse(dir, &bytes);
    let (entries, skipped) =
        parsed.map_err(|error| bad_data(path, &format!("is not a JSON array of entries: {error}")))?;
    Ok(stamped(entries, skipped, base_ms))
}

fn refused(path: &Path) -> io::Error {
    bad_data(path, &format!("is larger than {} MiB", MAX_BYTES >> 20))
}

fn bad_data(path: &Path, problem: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, format!("{} {problem}", path.display()))
}

fn millis(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(i64::MAX))
}

/// Order comes from the array position: the newest entry keeps the registry
/// time, every older one is a millisecond further back.
fn stamped(mut entries: Vec<Legacy>, skipped: u32, base_ms: i64) -> History {
    let count = entries.len();
    for (index, entry) in entries.iter_mut().enumerate() {
        let age = i64::try_from(count - 1 - index).unwrap_or(i64::MAX);
        entry.copied_at_ms = base_ms.saturating_sub(age);
    }
    History { entries, skipped }
}

fn is_text(mime: &str) -> bool {
    mime.get(..5).is_some_and(|kind| kind.eq_ignore_ascii_case("text/"))
        || mime.eq_ignore_ascii_case("STRING")
        || mime.eq_ignore_ascii_case("UTF8_STRING")
}

fn is_image(mime: &str) -> bool {
    mime.get(..6).is_some_and(|kind| kind.eq_ignore_ascii_case("image/"))
}

fn parse(dir: &Path, bytes: &[u8]) -> serde_json::Result<(Vec<Legacy>, u32)> {
    let mut parser = Parser { dir, entries: Vec::new(), skipped: 0 };
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    serde::Deserializer::deserialize_seq(&mut deserializer, List { parser: &mut parser })?;
    deserializer.end()?;
    Ok((parser.entries, parser.skipped))
}

struct Parser<'a> {
    dir: &'a Path,
    entries: Vec<Legacy>,
    skipped: u32,
}

/// Visits the top-level array; every element is converted as soon as it is read,
/// so a big registry never sits in memory twice.
struct List<'p, 'a> {
    parser: &'p mut Parser<'a>,
}

impl<'de, 'p, 'a> Visitor<'de> for List<'p, 'a> {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON array of clipboard entries")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while let Some(value) = seq.next_element::<Value>()? {
            self.parser.push(value);
        }
        Ok(())
    }
}

/// One registry element as the extension writes it. `tag` is part of the format
/// and validated here, but Stowage does not keep tags, so it is discarded.
#[derive(Deserialize)]
struct Raw {
    #[serde(default)]
    favorite: bool,
    #[serde(default = "default_mime")]
    mimetype: String,
    contents: String,
    #[serde(default)]
    #[allow(dead_code)]
    tag: Option<String>,
}

fn default_mime() -> String {
    DEFAULT_MIME.to_owned()
}

impl Parser<'_> {
    /// One element: a bad one only counts as skipped, the rest of the registry
    /// still loads.
    fn push(&mut self, value: Value) {
        let Ok(raw) = serde_json::from_value::<Raw>(value) else {
            self.skipped += 1;
            return;
        };
        let mime = raw.mimetype;
        if is_text(&mime) {
            if raw.contents.trim().is_empty() {
                self.skipped += 1;
                return;
            }
            self.keep(raw.favorite, mime, Source::Text(raw.contents));
        } else if is_image(&mime) {
            let Some(name) = Path::new(raw.contents.as_str()).file_name() else {
                self.skipped += 1;
                return;
            };
            // The extension wrote its own home into the path: only the file
            // name is as valid next to this registry as it was next to that one.
            let path = self.dir.join(name);
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.file_type().is_file() && meta.len() > 0 => {
                    self.keep(raw.favorite, mime, Source::File(path));
                }
                _ => self.skipped += 1,
            }
        } else {
            self.skipped += 1;
        }
    }

    fn keep(&mut self, pinned: bool, mime: String, source: Source) {
        self.entries.push(Legacy { pinned, mime, source, copied_at_ms: 0 });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn put(dir: &Path, name: &str, contents: impl AsRef<[u8]>) {
        fs::write(dir.join(name), contents).unwrap();
    }

    fn read(dir: &Path) -> History {
        read_clipboard_indicator(dir).unwrap()
    }

    fn texts(history: &History) -> Vec<&str> {
        history
            .entries
            .iter()
            .map(|entry| match &entry.source {
                Source::Text(text) => text.as_str(),
                Source::File(path) => panic!("expected text, got {}", path.display()),
            })
            .collect()
    }

    #[test]
    fn reads_text_with_vietnamese() {
        let dir = tempfile::tempdir().unwrap();
        put(
            dir.path(),
            REGISTRY,
            r#"[
            {"favorite": false, "mimetype": "text/plain;charset=utf-8", "contents": "Xin chào, Tiếng Việt!"},
            {"favorite": true, "contents": "không có mimetype thì mặc định là văn bản"},
            {"favorite": false, "mimetype": "Utf8_STRING", "contents": "một chuỗi khác"}
        ]"#,
        );
        let history = read(dir.path());
        assert_eq!(history.skipped, 0);
        let found = texts(&history);
        assert_eq!(found.len(), 3);
        assert_eq!(found[0], "Xin chào, Tiếng Việt!");
        assert_eq!(found[1], "không có mimetype thì mặc định là văn bản");
        assert_eq!(found[2], "một chuỗi khác");
        assert!(!history.entries[0].pinned);
        assert!(history.entries[1].pinned);
        assert_eq!(history.entries[1].mime, DEFAULT_MIME);
        assert_eq!(history.entries[2].mime, "Utf8_STRING");
    }

    #[test]
    fn timestamps_follow_registry_order() {
        let dir = tempfile::tempdir().unwrap();
        put(
            dir.path(),
            REGISTRY,
            r#"[
            {"favorite": false, "contents": "cũ nhất"},
            {"favorite": false, "contents": "ở giữa"},
            {"favorite": false, "contents": "mới nhất"}
        ]"#,
        );
        let modified = fs::metadata(dir.path().join(REGISTRY)).unwrap().modified().unwrap();
        let base = i64::try_from(modified.duration_since(UNIX_EPOCH).unwrap().as_millis()).unwrap();
        let history = read(dir.path());
        let times: Vec<i64> = history.entries.iter().map(|entry| entry.copied_at_ms).collect();
        assert_eq!(times, [base - 2, base - 1, base]);
    }

    #[test]
    fn finds_image_by_file_name() {
        let dir = tempfile::tempdir().unwrap();
        put(dir.path(), "6f1d2c3a", b"\x89PNG\r\n\x1a\n");
        put(
            dir.path(),
            REGISTRY,
            r#"[
            {"favorite": true, "mimetype": "image/png",
             "contents": "/home/người-khác/.cache/clipboard-indicator@tudmotu.com/6f1d2c3a"}
        ]"#,
        );
        let history = read(dir.path());
        assert_eq!(history.skipped, 0);
        assert_eq!(history.entries.len(), 1);
        assert!(history.entries[0].pinned);
        assert_eq!(history.entries[0].mime, "image/png");
        assert_eq!(history.entries[0].source, Source::File(dir.path().join("6f1d2c3a")));
    }

    #[test]
    fn skips_symlinks_and_unusable_images() {
        let dir = tempfile::tempdir().unwrap();
        put(dir.path(), "ảnh-thật.png", b"\x89PNG\r\n\x1a\n");
        symlink(dir.path().join("ảnh-thật.png"), dir.path().join("liên-kết.png")).unwrap();
        fs::create_dir(dir.path().join("thư-mục.png")).unwrap();
        put(dir.path(), "rỗng.png", "");
        put(
            dir.path(),
            REGISTRY,
            r#"[
            {"favorite": false, "mimetype": "image/png", "contents": "/nguồn/lửa/liên-kết.png"},
            {"favorite": false, "mimetype": "image/png", "contents": "/nguồn/lửa/thư-mục.png"},
            {"favorite": false, "mimetype": "image/png", "contents": "/nguồn/lửa/rỗng.png"},
            {"favorite": false, "mimetype": "image/png", "contents": "/nguồn/lửa/không-có.png"},
            {"favorite": false, "mimetype": "image/png", "contents": "ảnh-thật.png"}
        ]"#,
        );
        let history = read(dir.path());
        assert_eq!(history.skipped, 4);
        assert_eq!(history.entries.len(), 1);
        assert_eq!(history.entries[0].source, Source::File(dir.path().join("ảnh-thật.png")));
    }

    #[test]
    fn bad_elements_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        put(
            dir.path(),
            REGISTRY,
            r#"[
            42,
            {"contents": "không ghim"},
            {"favorite": true},
            {"favorite": true, "contents": 17},
            {"favorite": "đúng", "contents": "favorite sai kiểu"},
            {"favorite": true, "mimetype": 3, "contents": "mimetype sai kiểu"},
            {"favorite": true, "contents": "tag sai kiểu", "tag": 9},
            "",
            {"favorite": false, "contents": " \n\t "},
            {"favorite": false, "mimetype": "application/pdf", "contents": "/tmp/tài-liệu.pdf"},
            {"favorite": true, "contents": "được giữ"}
        ]"#,
        );
        let history = read(dir.path());
        assert_eq!(history.skipped, 9);
        assert_eq!(texts(&history), ["không ghim", "được giữ"]);
        assert_eq!(history.entries.iter().map(|e| e.pinned).collect::<Vec<_>>(), [false, true]);
    }

    #[test]
    fn falls_back_to_the_backup() {
        let dir = tempfile::tempdir().unwrap();
        put(dir.path(), BACKUP, r#"[{"favorite": false, "contents": "bản sao lưu"}]"#);
        let history = read(dir.path());
        assert_eq!(texts(&history), ["bản sao lưu"]);

        put(dir.path(), REGISTRY, "không phải JSON");
        let history = read(dir.path());
        assert_eq!(texts(&history), ["bản sao lưu"]);

        put(dir.path(), REGISTRY, r#"{"favorite": false, "contents": "đối tượng"}"#);
        let history = read(dir.path());
        assert_eq!(texts(&history), ["bản sao lưu"]);
    }

    #[test]
    fn reports_when_nothing_is_usable() {
        let dir = tempfile::tempdir().unwrap();
        let error = read_clipboard_indicator(dir.path()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);

        put(dir.path(), REGISTRY, "không phải JSON");
        let error = read_clipboard_indicator(dir.path()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);

        put(dir.path(), BACKUP, "]");
        let error = read_clipboard_indicator(dir.path()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn refuses_registries_over_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let registry = fs::File::create(dir.path().join(REGISTRY)).unwrap();
        registry.set_len(MAX_BYTES + 1).unwrap();
        drop(registry);
        let error = read_clipboard_indicator(dir.path()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);

        put(dir.path(), BACKUP, r#"[{"favorite": false, "contents": "bản sao nhỏ"}]"#);
        let history = read(dir.path());
        assert_eq!(texts(&history), ["bản sao nhỏ"]);
    }

    #[test]
    fn leaves_the_source_directory_alone() {
        let dir = tempfile::tempdir().unwrap();
        put(dir.path(), "ảnh", b"\x89PNG\r\n\x1a\n");
        put(dir.path(), BACKUP, "hỏng");
        put(
            dir.path(),
            REGISTRY,
            r#"[
            {"favorite": true, "contents": "một"},
            {"favorite": false, "mimetype": "image/png", "contents": "/nơi-khác/ảnh"}
        ]"#,
        );
        let before = snapshot(dir.path());
        let history = read(dir.path());
        assert_eq!(history.entries.len(), 2);
        assert_eq!(snapshot(dir.path()), before);
    }

    fn snapshot(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut files: Vec<(String, Vec<u8>)> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (entry.file_name().into_string().unwrap(), fs::read(entry.path()).unwrap())
            })
            .collect();
        files.sort();
        files
    }
}
