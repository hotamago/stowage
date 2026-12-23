//! One SQLite database plus a directory for large contents.

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, ErrorCode, OptionalExtension, Row, params, params_from_iter, types::Value};

use crate::body::{Body, Content, Data, HEAD_MAX, INLINE_MAX, MEMORY_MAX};
use crate::classify::{self, PREVIEW_CHARS};
use crate::mime::Role;
use crate::{Config, Kind, fold, picture};

const SCHEMA_VERSION: i64 = 1;
/// How long a deleted entry can be restored.
pub const UNDO_MS: i64 = 15_000;

const SCHEMA: &str = "
CREATE TABLE entries(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  digest BLOB NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  preview TEXT NOT NULL,
  search TEXT NOT NULL,
  app TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  used_at INTEGER NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  trashed_at INTEGER
);
CREATE INDEX entries_used ON entries(used_at);
CREATE TABLE parts(
  id INTEGER PRIMARY KEY,
  entry INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB,
  blob TEXT,
  UNIQUE(entry, role)
);
CREATE INDEX parts_blob ON parts(blob) WHERE blob IS NOT NULL;
CREATE TABLE thumbs(entry INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE, png BLOB NOT NULL);
CREATE TABLE imports(digest BLOB PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
";

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("the disk is full or not writable")]
    Unwritable,
    #[error("the database is damaged")]
    Corrupt,
    #[error("no such entry")]
    NotFound,
    #[error("database: {0}")]
    Sql(rusqlite::Error),
    #[error("file: {0}")]
    Io(std::io::Error),
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        match e.sqlite_error_code() {
            Some(
                ErrorCode::DiskFull
                | ErrorCode::ReadOnly
                | ErrorCode::CannotOpen
                | ErrorCode::SystemIoFailure,
            ) => StoreError::Unwritable,
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => StoreError::Corrupt,
            _ if matches!(e, rusqlite::Error::QueryReturnedNoRows) => StoreError::NotFound,
            _ => StoreError::Sql(e),
        }
    }
}

impl From<std::io::Error> for StoreError {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind::*;
        match e.kind() {
            StorageFull | QuotaExceeded | ReadOnlyFilesystem | PermissionDenied => StoreError::Unwritable,
            NotFound => StoreError::NotFound,
            _ => StoreError::Io(e),
        }
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// A received clipboard content, classified and ready to store.
pub struct NewEntry {
    pub kind: Kind,
    pub preview: String,
    pub search: String,
    pub app: String,
    pub parts: Vec<(Role, String, Body)>,
    /// Pixels of an image, otherwise 0.
    pub width: u32,
    /// Pixels of an image, lines of a text (0 = unknown), number of files.
    pub height: u32,
    pub thumb: Option<Vec<u8>>,
}

impl NewEntry {
    /// Classify. `None` when there is nothing worth keeping (blank text, no
    /// parts, bytes that are not an image). Decodes images: call it outside of locks.
    pub fn build(parts: Vec<(Role, String, Body)>, app: &str) -> Option<Self> {
        let (role, mime, body) = parts.first()?;
        let head = body.head_text();
        let (mut width, mut thumb) = (0, None);
        let height;
        // Only the head was looked at: no number is better than a wrong one.
        let lines = |text: &str| if body.head_complete() { classify::count_lines(text) } else { 0 };
        let (kind, preview, text) = match role {
            Role::Image => {
                let info = picture::probe(body.open().ok()?)?;
                (width, height) = (info.width, info.height);
                thumb = picture::render(body.open().ok()?, &info, picture::THUMB)
                    .and_then(|t| picture::to_png(&t));
                let format = mime.rsplit(['/', '-']).next().unwrap_or("image").to_uppercase();
                (Kind::Image, format!("{width} × {height} {format}"), String::new())
            }
            Role::Files => {
                let paths = classify::uri_list(&head);
                height = u32::try_from(paths.len()).unwrap_or(u32::MAX);
                (Kind::Files, classify::files_preview(&paths), paths.join("\n"))
            }
            Role::Html => {
                let text = classify::html_to_text(&head);
                height = lines(&text);
                (Kind::Text, classify::preview(&text), text)
            }
            Role::Text => {
                height = lines(&head);
                (classify::kind_of_text(&head, body.head_complete()), classify::preview(&head), head)
            }
        };
        if preview.is_empty() {
            return None;
        }
        let search = fold::fold(&format!("{text}\n{}", app.rsplit('.').next().unwrap_or("")));
        Some(Self { kind, preview, search, app: app.to_owned(), parts, width, height, thumb })
    }

    fn digest(&self) -> Vec<u8> {
        let (role, _, body) = &self.parts[0];
        let mut hasher = blake3::Hasher::new();
        hasher.update(role.as_str().as_bytes()).update(body.hash.as_bytes());
        hasher.finalize().as_bytes().to_vec()
    }

    fn size(&self) -> u64 {
        self.parts.iter().map(|p| p.2.size).sum()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// The user copied it just now.
    Fresh,
    /// It already was in the clipboard: keep the place of a known entry.
    Resync,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Filter {
    #[default]
    All,
    Pinned,
    Text,
    Links,
    Images,
    Files,
}

impl Filter {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "" | "all" => Filter::All,
            "pinned" => Filter::Pinned,
            "text" => Filter::Text,
            "links" => Filter::Links,
            "images" => Filter::Images,
            "files" => Filter::Files,
            _ => return None,
        })
    }

    fn sql(self) -> &'static str {
        match self {
            Filter::All => "1",
            Filter::Pinned => "pinned",
            Filter::Text => "kind IN ('text','code','command','address','email','color')",
            Filter::Links => "kind='link'",
            Filter::Images => "kind='image'",
            Filter::Files => "kind='files'",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub id: u64,
    pub kind: Kind,
    pub preview: String,
    pub app: String,
    pub pinned: bool,
    pub used_at: i64,
    pub size: u64,
    pub width: u32,
    pub height: u32,
    pub rich: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Totals {
    pub entries: u32,
    pub pinned: u32,
    pub bytes: u64,
}

pub struct Store {
    db: Connection,
    /// `None` for a store that lives in memory only.
    blobs: Option<PathBuf>,
}

fn private_dir(path: &Path) -> std::io::Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

impl Store {
    pub fn in_memory() -> Result<Self> {
        let store = Self { db: Connection::open_in_memory()?, blobs: None };
        store.prepare()?;
        Ok(store)
    }

    /// Open or create `dir/history.db`. Fails with `Corrupt` when it is damaged.
    pub fn open(dir: &Path) -> Result<Self> {
        let store = Self::connect(dir)?;
        store.sweep_blobs()?;
        Ok(store)
    }

    /// Start over next to a damaged database, keeping what can be read from it.
    pub fn rebuild(dir: &Path, damaged: &Path) -> Result<(Self, u32)> {
        let mut store = Self::connect(dir)?;
        let saved = store.salvage(damaged);
        store.sweep_blobs()?;
        Ok((store, saved))
    }

    fn connect(dir: &Path) -> Result<Self> {
        private_dir(dir)?;
        let blobs = dir.join("blobs");
        private_dir(&blobs)?;
        let path = Self::file(dir);
        // Create it ourselves so it never exists with wider permissions; WAL files inherit the mode.
        fs::OpenOptions::new().create(true).append(true).open(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let db = Connection::open(&path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        let store = Self { db, blobs: Some(blobs) };
        store.prepare()?;
        Ok(store)
    }

    pub fn file(dir: &Path) -> PathBuf {
        dir.join("history.db")
    }

    fn prepare(&self) -> Result<()> {
        // auto_vacuum has to be set before the first table exists.
        self.db.execute_batch(
            "PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
             PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA journal_size_limit=4194304;
             PRAGMA cache_size=-2048; PRAGMA temp_store=MEMORY;",
        )?;
        let check: String = self.db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
        if check != "ok" {
            return Err(StoreError::Corrupt);
        }
        let version: i64 = self.db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        match version {
            0 => self
                .db
                .execute_batch(&format!("BEGIN;{SCHEMA}PRAGMA user_version={SCHEMA_VERSION};COMMIT;"))?,
            SCHEMA_VERSION => {}
            // Written by a newer release: do not guess.
            _ => return Err(StoreError::Corrupt),
        }
        Ok(())
    }

    /// Remove content files no entry refers to (left behind by a crash).
    fn sweep_blobs(&self) -> Result<()> {
        let Some(dir) = &self.blobs else { return Ok(()) };
        let mut query = self.db.prepare("SELECT blob FROM parts WHERE blob IS NOT NULL")?;
        let used: HashSet<String> = query.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        for file in fs::read_dir(dir)?.flatten() {
            if !file.file_name().to_str().is_some_and(|n| used.contains(n)) {
                let _ = fs::remove_file(file.path());
            }
        }
        Ok(())
    }

    /// Strictly increasing, so the order of two entries is never ambiguous.
    fn next_use(&self, now: i64) -> Result<i64> {
        let last: Option<i64> = self.db.query_row("SELECT max(used_at) FROM entries", [], |r| r.get(0))?;
        Ok(now.max(last.unwrap_or(0) + 1))
    }

    /// Returns the id and whether the entry is new.
    pub fn add(&mut self, entry: &NewEntry, mode: Mode, now: i64) -> Result<(u64, bool)> {
        let digest = entry.digest();
        let known: Option<(i64, bool)> = self
            .db
            .query_row("SELECT id, trashed_at IS NOT NULL FROM entries WHERE digest=?", [&digest], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        match (known, mode) {
            // Deleted a moment ago, but the clipboard still holds it: stay deleted.
            (Some((id, _)), Mode::Resync) => return Ok((id as u64, false)),
            (Some((id, true)), Mode::Fresh) => self.wipe(&[id])?,
            (Some((id, false)), Mode::Fresh) => {
                let used = self.next_use(now)?;
                self.db.execute(
                    "UPDATE entries SET used_at=?, app=? WHERE id=?",
                    params![used, entry.app, id],
                )?;
                self.refresh_formats(id, entry)?;
                return Ok((id as u64, false));
            }
            (None, _) => {}
        }
        let used = self.next_use(now)?;
        Ok((self.insert(entry, &digest, used, false)?, true))
    }

    /// The same text copied from another app may bring its formatting along.
    fn refresh_formats(&mut self, id: i64, entry: &NewEntry) -> Result<()> {
        let extra = &entry.parts[1..];
        if extra.is_empty() {
            return Ok(());
        }
        for role in extra.iter().map(|p| p.0.as_str()) {
            let old: Option<String> = self
                .db
                .query_row("SELECT blob FROM parts WHERE entry=? AND role=?", params![id, role], |r| r.get(0))
                .optional()?
                .flatten();
            self.db.execute("DELETE FROM parts WHERE entry=? AND role=?", params![id, role])?;
            self.release(old.into_iter().collect())?;
        }
        for part in extra {
            Self::insert_part(&self.db, self.blobs.as_deref(), id, part)?;
        }
        self.db.execute(
            "UPDATE entries SET size=(SELECT sum(size) FROM parts WHERE entry=?1) WHERE id=?1",
            [id],
        )?;
        Ok(())
    }

    fn insert(&mut self, entry: &NewEntry, digest: &[u8], used_at: i64, pinned: bool) -> Result<u64> {
        let tx = self.db.transaction()?;
        let id = Self::write(&tx, self.blobs.as_deref(), entry, digest, used_at, pinned)?;
        tx.commit()?;
        Ok(id as u64)
    }

    fn write(
        db: &Connection,
        blobs: Option<&Path>,
        entry: &NewEntry,
        digest: &[u8],
        used_at: i64,
        pinned: bool,
    ) -> Result<i64> {
        db.execute(
            "INSERT INTO entries(digest,kind,preview,search,app,pinned,created_at,used_at,size,width,height)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?7,?8,?9,?10)",
            params![
                digest,
                entry.kind.as_str(),
                entry.preview,
                entry.search,
                entry.app,
                pinned,
                used_at,
                entry.size() as i64,
                entry.width,
                entry.height
            ],
        )?;
        let id = db.last_insert_rowid();
        for part in &entry.parts {
            Self::insert_part(db, blobs, id, part)?;
        }
        if let Some(png) = &entry.thumb {
            db.execute("INSERT INTO thumbs(entry,png) VALUES(?,?)", params![id, png])?;
        }
        Ok(id)
    }

    fn insert_part(
        db: &Connection,
        blobs: Option<&Path>,
        id: i64,
        (role, mime, body): &(Role, String, Body),
    ) -> Result<()> {
        let (data, blob) = match (&body.data, blobs) {
            // Received while the disk was full.
            (Data::Memory(bytes), Some(dir)) if bytes.len() > INLINE_MAX => {
                let mut file = tempfile::NamedTempFile::with_prefix_in(".part-", dir)?;
                file.write_all(bytes)?;
                (None, Some(Self::keep(&file, dir, &body.hash)?))
            }
            (Data::Memory(bytes), _) => (Some(bytes.clone()), None),
            (Data::File(file), Some(dir)) => (None, Some(Self::keep(file, dir, &body.hash)?)),
            (Data::File(_), None) if body.size > MEMORY_MAX as u64 => return Err(StoreError::Unwritable),
            (Data::File(file), None) => (Some(fs::read(file.path())?), None),
        };
        db.execute(
            "INSERT INTO parts(entry,role,mime,size,data,blob) VALUES(?,?,?,?,?,?)",
            params![id, role.as_str(), mime, body.size as i64, data, blob],
        )?;
        Ok(())
    }

    /// Give a received file its final name. The temporary name goes away with `file`,
    /// so a failed insert leaves `file` usable.
    fn keep(file: &tempfile::NamedTempFile, dir: &Path, hash: &blake3::Hash) -> Result<String> {
        let name = hash.to_hex().to_string();
        file.as_file().sync_data()?;
        match fs::hard_link(file.path(), dir.join(&name)) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => Err(e.into()),
            _ => Ok(name),
        }
    }

    /// Store an entry of another clipboard manager once. Entries the user
    /// changed or deleted here afterwards stay as they are.
    pub fn import(&mut self, entry: &NewEntry, pinned: bool, used_at: i64) -> Result<bool> {
        let digest = entry.digest();
        // One transaction: an entry that could not be stored (disk full) is not
        // remembered as imported, so the next import tries it again.
        let tx = self.db.transaction()?;
        if tx.execute("INSERT OR IGNORE INTO imports(digest) VALUES(?)", [&digest])? == 0 {
            return Ok(false);
        }
        let known: Option<i64> =
            tx.query_row("SELECT id FROM entries WHERE digest=?", [&digest], |r| r.get(0)).optional()?;
        let added = known.is_none();
        match known {
            Some(id) => {
                tx.execute(
                    "UPDATE entries SET pinned=(pinned OR ?), trashed_at=NULL WHERE id=?",
                    params![pinned, id],
                )?;
            }
            None => {
                Self::write(&tx, self.blobs.as_deref(), entry, &digest, used_at, pinned)?;
            }
        }
        tx.commit()?;
        Ok(added)
    }

    pub fn list(
        &self,
        query: &str,
        filter: Filter,
        config: &Config,
        offset: u32,
        limit: u32,
    ) -> Result<(u32, Vec<Item>)> {
        let terms = fold::terms(query);
        let mut filters = format!("trashed_at IS NULL AND {}", filter.sql());
        terms.iter().for_each(|_| filters.push_str(" AND instr(search,?)>0"));
        let mut args: Vec<Value> = terms.iter().map(|t| Value::from(t.clone())).collect();
        let total = self.db.query_row(
            &format!("SELECT count(*) FROM entries WHERE {filters}"),
            params_from_iter(&args),
            |r| r.get(0),
        )?;
        let order = if config.pinned_first { "pinned DESC, used_at DESC" } else { "used_at DESC" };
        args.extend([Value::from(i64::from(limit)), Value::from(i64::from(offset))]);
        let mut statement = self.db.prepare_cached(&format!(
            "SELECT id,kind,preview,app,pinned,used_at,size,width,height,
                    EXISTS(SELECT 1 FROM parts WHERE entry=entries.id AND role='html')
             FROM entries WHERE {filters} ORDER BY {order} LIMIT ? OFFSET ?"
        ))?;
        let mut items: Vec<Item> =
            statement.query_map(params_from_iter(&args), Self::item)?.collect::<rusqlite::Result<_>>()?;
        if !terms.is_empty() {
            for item in items.iter_mut().filter(|i| i.kind != Kind::Image) {
                self.show_match(item, &terms);
            }
        }
        Ok((total, items))
    }

    /// When the match is far into a long text, show that place instead of the start.
    fn show_match(&self, item: &mut Item, terms: &[String]) {
        let shown = fold::fold(&item.preview.chars().take(80).collect::<String>());
        if item.preview.chars().count() < 80 || terms.iter().any(|t| shown.contains(t.as_str())) {
            return;
        }
        if let Ok((text, _)) = self.text(item.id, HEAD_MAX)
            && let Some(cut) = fold::excerpt(&text, terms, 80, PREVIEW_CHARS)
        {
            item.preview = format!("…{}", classify::preview(&cut));
        }
    }

    fn item(row: &Row<'_>) -> rusqlite::Result<Item> {
        Ok(Item {
            id: row.get::<_, i64>(0)? as u64,
            kind: Kind::parse(&row.get::<_, String>(1)?).unwrap_or(Kind::Text),
            preview: row.get(2)?,
            app: row.get(3)?,
            pinned: row.get(4)?,
            used_at: row.get(5)?,
            size: row.get::<_, i64>(6)? as u64,
            width: row.get(7)?,
            height: row.get(8)?,
            rich: row.get(9)?,
        })
    }

    /// Content of one format: `None` asks for the primary one.
    pub fn open_part(&self, id: u64, role: Option<Role>) -> Result<(String, u64, Content)> {
        let (mime, size, data, blob): (String, i64, Option<Vec<u8>>, Option<String>) = self.db.query_row(
            "SELECT p.mime,p.size,p.data,p.blob FROM parts p JOIN entries e ON e.id=p.entry
             WHERE p.entry=?1 AND e.trashed_at IS NULL AND (?2 IS NULL OR p.role=?2) ORDER BY p.id LIMIT 1",
            params![id as i64, role.map(Role::as_str)],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let content = match (data, blob, &self.blobs) {
            (Some(bytes), _, _) => Content::Memory(bytes),
            (None, Some(name), Some(dir)) => Content::File(fs::File::open(dir.join(name))?),
            _ => return Err(StoreError::NotFound),
        };
        Ok((mime, size as u64, content))
    }

    /// Text of an entry, at most `max` bytes. The flag says whether that is all of it.
    pub fn text(&self, id: u64, max: usize) -> Result<(String, bool)> {
        let (mime, size, content) = self.open_part(id, None)?;
        if mime.starts_with("image/") {
            return Ok((String::new(), true));
        }
        let mut bytes = Vec::new();
        match content {
            Content::Memory(mut b) => {
                b.truncate(max);
                bytes = b;
            }
            Content::File(f) => {
                f.take(max as u64).read_to_end(&mut bytes)?;
            }
        }
        let complete = bytes.len() as u64 == size;
        let text = String::from_utf8_lossy(&bytes);
        let text = if complete { &text } else { text.trim_end_matches('\u{fffd}') };
        Ok((
            match mime.as_str() {
                m if m.starts_with("text/html") => classify::html_to_text(text).trim().to_owned(),
                "text/uri-list" => classify::uri_list(text).join("\n"),
                _ => text.to_owned(),
            },
            complete,
        ))
    }

    pub fn thumb(&self, id: u64) -> Result<Option<Vec<u8>>> {
        Ok(self.db.query_row("SELECT png FROM thumbs WHERE entry=?", [id as i64], |r| r.get(0)).optional()?)
    }

    pub fn touch(&mut self, id: u64, config: &Config, now: i64) -> Result<()> {
        if config.move_to_top {
            let used = self.next_use(now)?;
            self.db.execute("UPDATE entries SET used_at=? WHERE id=?", params![used, id as i64])?;
        }
        Ok(())
    }

    pub fn set_pinned(&mut self, ids: &[u64], pinned: bool) -> Result<()> {
        let tx = self.db.transaction()?;
        for id in ids {
            tx.execute("UPDATE entries SET pinned=? WHERE id=?", params![pinned, *id as i64])?;
        }
        Ok(tx.commit()?)
    }

    /// Hide entries; `purge` wipes them later. The previous batch cannot be restored any more.
    pub fn trash(&mut self, ids: &[u64], now: i64) -> Result<u32> {
        let tx = self.db.transaction()?;
        let mut count = 0;
        for id in ids {
            count += tx.execute(
                "UPDATE entries SET trashed_at=? WHERE id=? AND trashed_at IS NULL",
                params![now, *id as i64],
            )?;
        }
        tx.commit()?;
        Ok(count as u32)
    }

    pub fn trash_all(&mut self, pinned_too: bool, now: i64) -> Result<u32> {
        Ok(self.db.execute(
            "UPDATE entries SET trashed_at=? WHERE (?2 OR NOT pinned) AND trashed_at IS NULL",
            params![now, pinned_too],
        )? as u32)
    }

    /// When the last deletion that can still be undone happened.
    pub fn last_trashed(&self) -> Result<Option<i64>> {
        Ok(self.db.query_row("SELECT max(trashed_at) FROM entries", [], |r| r.get(0))?)
    }

    /// Undo the deletion of that time.
    pub fn restore(&mut self, trashed_at: i64) -> Result<u32> {
        Ok(self.db.execute("UPDATE entries SET trashed_at=NULL WHERE trashed_at=?", [trashed_at])? as u32)
    }

    /// Wipe entries deleted at or before `before`. True when something was wiped.
    pub fn purge(&mut self, before: i64) -> Result<bool> {
        let ids = self.ids("SELECT id FROM entries WHERE trashed_at<=?", [before])?;
        self.wipe(&ids)?;
        Ok(!ids.is_empty())
    }

    /// Apply the limits. True when something was removed.
    pub fn prune(&mut self, config: &Config, now: i64) -> Result<bool> {
        let mut ids = self.ids(
            "SELECT id FROM entries WHERE NOT pinned AND trashed_at IS NULL ORDER BY used_at DESC LIMIT -1 OFFSET ?",
            [i64::from(config.max_entries)],
        )?;
        if config.expire_days > 0 {
            let oldest = now - i64::from(config.expire_days) * 86_400_000;
            ids.extend(self.ids(
                "SELECT id FROM entries WHERE NOT pinned AND trashed_at IS NULL AND used_at<?",
                [oldest],
            )?);
        }
        self.wipe(&ids)?;
        // The newest entry always stays, however large it is.
        let over = self.ids(
            "SELECT id FROM (
               SELECT id, pinned, row_number() OVER w AS place, sum(size) OVER w AS total
               FROM entries WHERE trashed_at IS NULL WINDOW w AS (ORDER BY pinned DESC, used_at DESC)
             ) WHERE NOT pinned AND total>?
               AND id<>(SELECT id FROM entries WHERE trashed_at IS NULL ORDER BY used_at DESC LIMIT 1)",
            [i64::try_from(config.max_total_bytes).unwrap_or(i64::MAX)],
        )?;
        self.wipe(&over)?;
        Ok(!ids.is_empty() || !over.is_empty())
    }

    fn ids(&self, sql: &str, args: impl rusqlite::Params) -> Result<Vec<i64>> {
        Ok(self.db.prepare_cached(sql)?.query_map(args, |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    fn wipe(&mut self, ids: &[i64]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut blobs = Vec::new();
        let tx = self.db.transaction()?;
        for id in ids {
            let mut query = tx.prepare_cached("SELECT blob FROM parts WHERE entry=? AND blob IS NOT NULL")?;
            blobs.extend(
                query.query_map([id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?,
            );
            tx.execute("DELETE FROM entries WHERE id=?", [id])?;
        }
        tx.commit()?;
        self.release(blobs)?;
        self.db.execute_batch("PRAGMA incremental_vacuum;")?;
        // Deleted content must not survive in the write-ahead log.
        let _ = self.db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        Ok(())
    }

    fn release(&self, blobs: Vec<String>) -> Result<()> {
        let Some(dir) = &self.blobs else { return Ok(()) };
        for name in blobs {
            let used: bool =
                self.db
                    .query_row("SELECT EXISTS(SELECT 1 FROM parts WHERE blob=?)", [&name], |r| r.get(0))?;
            if !used {
                let _ = fs::remove_file(dir.join(name));
            }
        }
        Ok(())
    }

    pub fn totals(&self) -> Result<Totals> {
        Ok(self.db.query_row(
            "SELECT count(*), coalesce(sum(pinned),0), coalesce(sum(size),0) FROM entries WHERE trashed_at IS NULL",
            [],
            |r| Ok(Totals { entries: r.get(0)?, pinned: r.get(1)?, bytes: r.get::<_, i64>(2)? as u64 }),
        )?)
    }

    pub fn exists(&self, id: u64) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM entries WHERE id=? AND trashed_at IS NULL)",
            [id as i64],
            |r| r.get(0),
        )?)
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self.db.query_row("SELECT value FROM meta WHERE key=?", [key], |r| r.get(0)).optional()?)
    }

    pub fn set_meta(&mut self, key: &str, value: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO meta VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=?2",
            [key, value],
        )?;
        Ok(())
    }

    /// Move whatever is still readable from a damaged database into this one.
    fn salvage(&mut self, damaged: &Path) -> u32 {
        let Ok(old) = Connection::open_with_flags(damaged, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
        else {
            return 0;
        };
        let mut ids = Vec::new();
        // Read through the table and through the index: one of them may be intact.
        for sql in [
            "SELECT id FROM entries ORDER BY id",
            "SELECT id FROM entries INDEXED BY entries_used ORDER BY used_at",
        ] {
            if let Ok(mut query) = old.prepare(sql)
                && let Ok(rows) = query.query_map([], |r| r.get::<_, i64>(0))
            {
                ids.extend(rows.map_while(std::result::Result::ok));
            }
        }
        ids.sort_unstable();
        ids.dedup();
        ids.into_iter().filter(|id| self.salvage_one(&old, *id).is_ok()).count() as u32
    }

    fn salvage_one(&mut self, old: &Connection, id: i64) -> Result<()> {
        let columns = "digest,kind,preview,search,app,pinned,created_at,used_at,size,width,height,trashed_at";
        let entry: Vec<Value> =
            old.query_row(&format!("SELECT {columns} FROM entries WHERE id=?"), [id], |r| {
                (0..12).map(|i| r.get(i)).collect()
            })?;
        let mut query =
            old.prepare("SELECT role,mime,size,data,blob FROM parts WHERE entry=? ORDER BY id")?;
        let parts: Vec<Vec<Value>> = query
            .query_map([id], |r| (0..5).map(|i| r.get(i)).collect::<rusqlite::Result<Vec<Value>>>())?
            .collect::<rusqlite::Result<_>>()?;
        if parts.is_empty() {
            return Err(StoreError::NotFound);
        }
        let thumb: Option<Vec<u8>> = old
            .query_row("SELECT png FROM thumbs WHERE entry=?", [id], |r| r.get(0))
            .optional()
            .unwrap_or(None);
        let tx = self.db.transaction()?;
        tx.execute(
            &format!("INSERT INTO entries({columns}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"),
            params_from_iter(&entry),
        )?;
        let new = tx.last_insert_rowid();
        for part in &parts {
            let args = std::iter::once(Value::from(new)).chain(part.iter().cloned());
            tx.execute(
                "INSERT INTO parts(entry,role,mime,size,data,blob) VALUES(?,?,?,?,?,?)",
                params_from_iter(args),
            )?;
        }
        if let Some(png) = thumb {
            tx.execute("INSERT INTO thumbs(entry,png) VALUES(?,?)", params![new, png])?;
        }
        Ok(tx.commit()?)
    }

    /// Copy all entries of `other` into this store and empty it.
    pub fn absorb(&mut self, other: &mut Store) -> Result<u32> {
        let ids = other.ids("SELECT id FROM entries WHERE trashed_at IS NULL ORDER BY used_at", [])?;
        for id in &ids {
            let (kind, preview, search, app, pinned, used_at, width, height): (
                String,
                String,
                String,
                String,
                bool,
                i64,
                u32,
                u32,
            ) = other.db.query_row(
                "SELECT kind,preview,search,app,pinned,used_at,width,height FROM entries WHERE id=?",
                [id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )?;
            let mut query = other.db.prepare("SELECT role,mime,data FROM parts WHERE entry=? ORDER BY id")?;
            let parts = query
                .query_map([id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Vec<u8>>(2)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .into_iter()
                .filter_map(|(role, mime, data)| {
                    let role = [Role::Text, Role::Html, Role::Image, Role::Files]
                        .into_iter()
                        .find(|r| r.as_str() == role)?;
                    Some((role, mime, Body::from_bytes(data)))
                })
                .collect();
            let thumb = other.thumb(*id as u64)?;
            let kind = Kind::parse(&kind).unwrap_or(Kind::Text);
            let entry = NewEntry { kind, preview, search, app, parts, width, height, thumb };
            let (new, _) = self.add(&entry, Mode::Fresh, used_at)?;
            if pinned {
                self.set_pinned(&[new], true)?;
            }
        }
        other.wipe(&ids)?;
        Ok(ids.len() as u32)
    }
}
