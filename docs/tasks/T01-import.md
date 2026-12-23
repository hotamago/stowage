# T01: read the history of clipboard-indicator (Rust)

Create `crates/stowage-core/src/import.rs`. Edit no other file (the module is already declared in `lib.rs`).
You cannot run commands: re-read your code carefully. Edition 2024, no `unwrap` outside tests, no new dependencies
(available: serde, serde_json, thiserror, tempfile for tests).

Source format (extension `clipboard-indicator@tudmotu.com`): a directory with `registry.txt`, a JSON array, oldest
entry first. See `/usr/share/gnome-shell/extensions/clipboard-indicator@tudmotu.com/registry.js`. An element:
`{"favorite": bool, "mimetype": string (missing = text/plain;charset=utf-8), "contents": string, "tag": string (optional)}`.
Text entries (`text/*`, `STRING`, `UTF8_STRING`) hold the text in `contents`. Other entries hold the path of a file.

Contract:

```rust
pub enum Source { Text(String), File(PathBuf) }
pub struct Legacy { pub pinned: bool, pub mime: String, pub source: Source, pub copied_at_ms: i64 }
pub struct History { pub entries: Vec<Legacy>, pub skipped: u32 }

/// `$XDG_CACHE_HOME` (or `~/.cache`) + `/clipboard-indicator@tudmotu.com`
pub fn default_dir() -> Option<PathBuf>;
pub fn read_clipboard_indicator(dir: &Path) -> io::Result<History>;
```

Behaviour:
- Read-only: never write, move or delete anything in `dir`.
- Read `registry.txt`; if it does not exist, or is not a JSON array, try the backup `registry.txt~`. Neither usable:
  return the first error (`InvalidData` for bad JSON, `NotFound` when both are missing).
- One bad element (not an object, `contents` not a string, wrong types) is counted in `skipped`, it never fails the
  whole import. Empty or whitespace-only text is skipped too.
- Image entries: only `image/*`. The path in `contents` may be from another home directory: always use
  `dir` + the file name of that path. Take it only if it is a regular file (use `symlink_metadata`, links are
  skipped) and not empty. Any other non-text mimetype is skipped.
- `copied_at_ms`: the file's mtime in ms since 1970 minus `(n - 1 - index)`, so order is kept and all are in the past.
- Refuse a registry larger than 512 MiB (`InvalidData`).

Unit tests at the end of the file (`tempfile::tempdir`): text with Vietnamese, favorite kept, order of `copied_at_ms`,
image from another home directory found by file name, symlink skipped, bad element skipped, broken `registry.txt` falls
back to `registry.txt~`, both missing gives `NotFound`, directory unchanged afterwards.

## Report
