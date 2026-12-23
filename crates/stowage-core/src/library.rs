//! The history as the service sees it: the database on disk, a stand-in in
//! memory for when the disk cannot be written, and recovery from damage.

use std::path::{Path, PathBuf};

use crate::Config;
use crate::body::Content;
use crate::import::{self, Source};
use crate::mime::Role;
use crate::store::{Filter, Item, Mode, NewEntry, Result, Store, StoreError, Totals, UNDO_MS};

/// Ids of entries that live in memory only.
const MEMORY_ID: u64 = 1 << 40;
const KEEP_DAMAGED: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Health {
    Ok,
    /// New entries are kept in memory until the disk works again.
    Memory,
    /// The database was damaged and rebuilt since the service started.
    Recovered,
}

impl Health {
    pub fn as_str(self) -> &'static str {
        match self {
            Health::Ok => "ok",
            Health::Memory => "memory",
            Health::Recovered => "recovered",
        }
    }
}

pub struct Library {
    dir: PathBuf,
    disk: Option<Store>,
    memory: Store,
    config: Config,
    recovered: bool,
    /// The last write failed.
    unwritable: bool,
    /// Entry the clipboard holds now.
    current: Option<u64>,
}

impl Library {
    pub fn open(dir: &Path) -> Result<Self> {
        let mut library = Self {
            dir: dir.to_owned(),
            disk: None,
            memory: Store::in_memory()?,
            config: Config::default(),
            recovered: false,
            unwritable: false,
            current: None,
        };
        library.connect();
        library.config = library
            .disk
            .as_ref()
            .and_then(|d| d.meta("config").ok().flatten())
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        Ok(library)
    }

    fn connect(&mut self) {
        match Store::open(&self.dir) {
            Ok(store) => self.disk = Some(store),
            Err(StoreError::Corrupt) => self.rebuild(),
            Err(e) => {
                tracing::error!("cannot open the history, keeping it in memory: {e}");
                self.unwritable = true;
            }
        }
    }

    /// Put the damaged database aside and start a new one with what can be read.
    fn rebuild(&mut self) {
        self.disk = None;
        let stamp =
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let damaged = self.dir.join(format!("history.db.damaged-{stamp}"));
        for suffix in ["", "-wal", "-shm"] {
            let from = self.dir.join(format!("history.db{suffix}"));
            let to = PathBuf::from(format!("{}{suffix}", damaged.display()));
            if from.exists() && std::fs::rename(&from, &to).is_err() {
                self.unwritable = true;
                return;
            }
        }
        match Store::rebuild(&self.dir, &damaged) {
            Ok((mut store, saved)) => {
                if let Ok(json) = serde_json::to_string(&self.config) {
                    let _ = store.set_meta("config", &json);
                }
                tracing::error!(
                    "the history was damaged: {saved} entries saved, old file kept as {}",
                    damaged.display()
                );
                self.disk = Some(store);
                self.recovered = true;
            }
            Err(e) => {
                tracing::error!("cannot create a new history: {e}");
                self.unwritable = true;
            }
        }
        self.drop_old_damaged();
    }

    fn drop_old_damaged(&self) {
        let Ok(files) = std::fs::read_dir(&self.dir) else { return };
        let mut names: Vec<String> = files
            .flatten()
            .filter_map(|f| f.file_name().into_string().ok())
            .filter(|n| n.starts_with("history.db.damaged-") && !n.ends_with("-wal") && !n.ends_with("-shm"))
            .collect();
        names.sort();
        for name in names.iter().rev().skip(KEEP_DAMAGED) {
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(self.dir.join(format!("{name}{suffix}")));
            }
        }
    }

    /// Run `f` on the database; rebuild it and try once more when it turns out to be damaged.
    fn on_disk<T>(&mut self, mut f: impl FnMut(&mut Store, &Config) -> Result<T>) -> Result<T> {
        let mut result = match &mut self.disk {
            Some(store) => f(store, &self.config),
            None => return Err(StoreError::Unwritable),
        };
        if matches!(result, Err(StoreError::Corrupt)) {
            self.rebuild();
            result = self.disk.as_mut().map_or(Err(StoreError::Unwritable), |store| f(store, &self.config));
        }
        result
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    pub fn set_config(&mut self, config: Config, now: i64) -> Result<()> {
        if config == self.config {
            return Ok(());
        }
        self.config = config;
        let json = serde_json::to_string(&self.config).unwrap_or_default();
        // Not being able to save it only matters after a restart, and the extension sends it again then.
        if let Err(e) = self.on_disk(|store, _| store.set_meta("config", &json)) {
            tracing::warn!("cannot save the configuration: {e}");
        }
        self.maintain(now);
        Ok(())
    }

    /// Where large contents are received.
    pub fn spool(&self) -> PathBuf {
        self.dir.join("blobs")
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn add(&mut self, entry: &NewEntry, mode: Mode, now: i64) -> Result<(u64, bool)> {
        let on_disk = if self.unwritable {
            Err(StoreError::Unwritable)
        } else {
            self.on_disk(|store, _| store.add(entry, mode, now))
        };
        let (id, new) = match on_disk {
            Err(StoreError::Unwritable) => {
                self.unwritable = true;
                let (id, new) = self.memory.add(entry, mode, now)?;
                (id + MEMORY_ID, new)
            }
            other => other?,
        };
        self.current = Some(id);
        self.limit(now);
        Ok((id, new))
    }

    fn limit(&mut self, now: i64) -> bool {
        // Whatever is in memory only is limited harder than the disk.
        let memory = Config {
            max_entries: self.config.max_entries.min(200),
            max_total_bytes: 64 << 20,
            ..self.config.clone()
        };
        let a = self.memory.prune(&memory, now).unwrap_or(false);
        let b = self.on_disk(|store, config| store.prune(config, now)).unwrap_or(false);
        a || b
    }

    /// Regular housekeeping. True when the list changed.
    pub fn maintain(&mut self, now: i64) -> bool {
        let mut changed = self.limit(now);
        let before = now - UNDO_MS;
        let _ = self.memory.purge(before);
        let _ = self.on_disk(|store, _| store.purge(before));
        if self.unwritable {
            if self.disk.is_none() {
                self.connect();
            }
            if let Some(store) = &mut self.disk {
                match store.absorb(&mut self.memory) {
                    Ok(moved) => {
                        tracing::info!("the disk is writable again: {moved} entries saved");
                        self.unwritable = false;
                        self.current = None;
                        changed = true;
                    }
                    Err(e) => tracing::debug!("still not writable: {e}"),
                }
            }
        }
        changed
    }

    pub fn health(&self) -> Health {
        if self.unwritable {
            Health::Memory
        } else if self.recovered {
            Health::Recovered
        } else {
            Health::Ok
        }
    }

    pub fn current(&self) -> Option<u64> {
        self.current
    }

    /// The clipboard holds this entry now (`None`: something that is not recorded).
    pub fn set_current(&mut self, id: Option<u64>) {
        self.current = id;
    }

    /// Entries in memory first, then the ones on disk.
    pub fn list(&mut self, query: &str, filter: Filter, offset: u32, limit: u32) -> Result<(u32, Vec<Item>)> {
        let (first, mut items) = self.memory.list(query, filter, &self.config, offset, limit)?;
        items.iter_mut().for_each(|i| i.id += MEMORY_ID);
        if self.disk.is_none() {
            return Ok((first, items));
        }
        let left = limit - items.len() as u32;
        let (second, rest) = self
            .on_disk(|store, config| store.list(query, filter, config, offset.saturating_sub(first), left))?;
        items.extend(rest);
        Ok((first + second, items))
    }

    fn at<T>(&mut self, id: u64, mut f: impl FnMut(&mut Store, &Config, u64) -> Result<T>) -> Result<T> {
        match id.checked_sub(MEMORY_ID) {
            Some(id) => f(&mut self.memory, &self.config, id),
            None => self.on_disk(|store, config| f(store, config, id)),
        }
    }

    pub fn open_part(&mut self, id: u64, rich: bool) -> Result<(String, u64, Content)> {
        self.at(id, |store, _, id| {
            let html = if rich { store.open_part(id, Some(Role::Html)) } else { Err(StoreError::NotFound) };
            match html {
                Err(StoreError::NotFound) => store.open_part(id, None),
                other => other,
            }
        })
    }

    pub fn text(&mut self, id: u64, max: usize) -> Result<(String, bool)> {
        self.at(id, |store, _, id| store.text(id, max))
    }

    pub fn thumb(&mut self, id: u64) -> Result<Option<Vec<u8>>> {
        self.at(id, |store, _, id| store.thumb(id))
    }

    pub fn mark_used(&mut self, id: u64, now: i64) {
        self.current = Some(id);
        if let Err(e) = self.at(id, |store, config, id| store.touch(id, config, now)) {
            tracing::warn!("cannot update the order: {e}");
        }
    }

    fn split(ids: &[u64]) -> (Vec<u64>, Vec<u64>) {
        let (memory, disk): (Vec<u64>, Vec<u64>) = ids.iter().partition(|id| **id >= MEMORY_ID);
        (memory.into_iter().map(|id| id - MEMORY_ID).collect(), disk)
    }

    pub fn set_pinned(&mut self, ids: &[u64], pinned: bool) -> Result<()> {
        let (memory, disk) = Self::split(ids);
        self.memory.set_pinned(&memory, pinned)?;
        if disk.is_empty() { Ok(()) } else { self.on_disk(|store, _| store.set_pinned(&disk, pinned)) }
    }

    /// Returns how many were deleted and whether the clipboard still holds one of them.
    pub fn delete(&mut self, ids: &[u64], now: i64) -> Result<(u32, bool)> {
        let (memory, disk) = Self::split(ids);
        let mut count = self.memory.trash(&memory, now)?;
        if self.disk.is_some() {
            count += self.on_disk(|store, _| store.trash(&disk, now))?;
        }
        Ok((count, self.current.take_if(|c| ids.contains(c)).is_some()))
    }

    pub fn clear(&mut self, pinned_too: bool, now: i64) -> Result<(u32, bool)> {
        let mut count = self.memory.trash_all(pinned_too, now)?;
        if self.disk.is_some() {
            count += self.on_disk(|store, _| store.trash_all(pinned_too, now))?;
        }
        let gone = match self.current {
            Some(id) => !self.at(id, |store, _, id| store.exists(id)).unwrap_or(true),
            None => false,
        };
        if gone {
            self.current = None;
        }
        Ok((count, gone))
    }

    pub fn undo(&mut self) -> Result<u32> {
        let on_disk = self.disk.as_ref().map_or(Ok(None), Store::last_trashed)?;
        let Some(last) = self.memory.last_trashed()?.max(on_disk) else { return Ok(0) };
        let count = self.memory.restore(last)?;
        Ok(count + if on_disk == Some(last) { self.on_disk(|store, _| store.restore(last))? } else { 0 })
    }

    pub fn totals(&mut self) -> Result<Totals> {
        let mut sum = self.memory.totals()?;
        if self.disk.is_some() {
            let disk = self.on_disk(|store, _| store.totals())?;
            sum.entries += disk.entries;
            sum.pinned += disk.pinned;
            sum.bytes += disk.bytes;
        }
        Ok(sum)
    }

    /// Import another manager's history; returns (added, skipped).
    pub fn import(&mut self, history: import::History, now: i64) -> Result<(u32, u32)> {
        let (mut added, mut skipped) = (0, history.skipped);
        for legacy in history.entries {
            let bytes = match legacy.source {
                Source::Text(text) => text.into_bytes(),
                Source::File(path) => match std::fs::metadata(&path) {
                    Ok(m) if m.len() <= self.config.max_item_bytes => {
                        std::fs::read(&path).unwrap_or_default()
                    }
                    _ => Vec::new(),
                },
            };
            let role = if legacy.mime.starts_with("image/") { Role::Image } else { Role::Text };
            let mime = if role == Role::Text { "text/plain;charset=utf-8".to_owned() } else { legacy.mime };
            let fits = !bytes.is_empty() && bytes.len() as u64 <= self.config.max_item_bytes;
            let entry = fits
                .then(|| NewEntry::build(vec![(role, mime, crate::body::Body::from_bytes(bytes))], ""))
                .flatten();
            let Some(entry) = entry else {
                skipped += 1;
                continue;
            };
            let pinned = legacy.pinned;
            let at = legacy.copied_at_ms.min(now);
            added += u32::from(self.on_disk(|store, _| store.import(&entry, pinned, at))?);
        }
        self.limit(now);
        Ok((added, skipped))
    }
}
