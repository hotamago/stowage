//! The state behind the D-Bus interface.

use std::collections::HashMap;
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustix::pipe::{PipeFlags, fcntl_setpipe_size, pipe_with};
use stowage_core::body::{Body, BodyError, BodyWriter};
use stowage_core::library::Library;
use stowage_core::mime::{self, Role, Skip, Wanted};
use stowage_core::store::{Mode, NewEntry, StoreError, UNDO_MS};
use tokio::io::AsyncReadExt;
use tokio::net::unix::pipe::Receiver;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use crate::view::View;

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(60);
/// More unfinished captures than this means the caller lost track of them.
const MAX_CAPTURES: usize = 16;

type Transfer = JoinHandle<Result<Body, BodyError>>;

struct Capture {
    parts: Vec<(Wanted, Transfer)>,
    app: String,
    mode: Mode,
    started: Instant,
    copied_at: i64,
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.parts.iter().for_each(|p| p.1.abort());
    }
}

pub struct Service {
    library: Mutex<Library>,
    captures: Mutex<HashMap<u64, Capture>>,
    next_capture: AtomicU64,
    revision: AtomicU64,
    /// The open picture view, if any.
    pub(crate) view: tokio::sync::Mutex<Option<View>>,
    pub(crate) next_view: AtomicU64,
    /// Rung whenever the list changed.
    pub changed: Notify,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic while holding it leaves the library usable: SQLite rolled back.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Service {
    pub fn new(library: Library) -> Arc<Self> {
        Arc::new(Self {
            library: Mutex::new(library),
            captures: Mutex::default(),
            next_capture: AtomicU64::new(1),
            revision: AtomicU64::new(1),
            view: tokio::sync::Mutex::new(None),
            next_view: AtomicU64::new(1),
            changed: Notify::new(),
        })
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::Relaxed)
    }

    pub fn touch(&self) {
        self.revision.fetch_add(1, Ordering::Relaxed);
        self.changed.notify_one();
    }

    /// Run `f` on the library away from the async threads.
    pub async fn with<T: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&mut Library) -> T + Send + 'static,
    ) -> Result<T, StoreError> {
        let this = Arc::clone(self);
        tokio::task::spawn_blocking(move || f(&mut lock(&this.library)))
            .await
            .map_err(|e| StoreError::Io(std::io::Error::other(e)))
    }

    /// Like `with`, for changes: announces them.
    pub async fn change<T: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&mut Library) -> Result<T, StoreError> + Send + 'static,
    ) -> Result<T, StoreError> {
        let done = self.with(f).await?;
        self.touch();
        done
    }

    pub async fn begin(
        self: &Arc<Self>,
        offered: Vec<String>,
        app: String,
        mode: Mode,
    ) -> Result<Result<(u64, Vec<(String, OwnedFd)>), Skip>, StoreError> {
        let (config, spool) = self.with(|l| (l.config().clone(), l.spool())).await?;
        let wanted = match mime::choose(&offered, &app, &config) {
            Ok(wanted) => wanted,
            Err(skip) => {
                // Deleting an older entry must not touch this new content.
                self.with(|l| l.set_current(None)).await?;
                return Ok(Err(skip));
            }
        };
        let (mut parts, mut pipes) = (Vec::new(), Vec::new());
        for want in wanted {
            // Non-blocking on the shell's side too: a full pipe must never stop its main loop.
            let (read, write) =
                pipe_with(PipeFlags::CLOEXEC | PipeFlags::NONBLOCK).map_err(std::io::Error::from)?;
            let _ = fcntl_setpipe_size(&write, 1 << 20);
            pipes.push((want.mime.clone(), write));
            let writer = BodyWriter::new(&spool, config.max_item_bytes);
            parts.push((want, tokio::spawn(receive(Receiver::from_owned_fd(read)?, writer))));
        }
        let id = self.next_capture.fetch_add(1, Ordering::Relaxed);
        let mut captures = lock(&self.captures);
        captures.retain(|_, c| c.started.elapsed() < CAPTURE_TIMEOUT);
        if captures.len() >= MAX_CAPTURES
            && let Some(oldest) = captures.keys().min().copied()
        {
            captures.remove(&oldest);
        }
        captures.insert(id, Capture { parts, app, mode, started: Instant::now(), copied_at: now_ms() });
        Ok(Ok((id, pipes)))
    }

    pub async fn finish(
        self: &Arc<Self>,
        id: u64,
        complete: Vec<bool>,
    ) -> Result<(u64, &'static str), StoreError> {
        let Some(mut capture) = lock(&self.captures).remove(&id) else { return Err(StoreError::NotFound) };
        if complete.is_empty() {
            // Something newer is in the clipboard already and has its own capture.
            return Ok((0, "dropped"));
        }
        let mut parts: Vec<(Role, String, Body)> = Vec::new();
        for (i, (want, transfer)) in capture.parts.iter_mut().enumerate() {
            let body = if complete.get(i) == Some(&true) { (&mut *transfer).await.ok() } else { None };
            match (body, i) {
                (Some(Ok(body)), _) => {
                    // X11 names such as UTF8_STRING mean nothing to Wayland apps.
                    let mime = match want.role {
                        Role::Text => "text/plain;charset=utf-8".to_owned(),
                        _ => want.mime.clone(),
                    };
                    parts.push((want.role, mime, body));
                }
                (Some(Err(BodyError::TooLarge)), 0) => return self.nothing(id, "too-large").await,
                (None, 0) => {
                    // Over the limit we close the pipe first, so the caller sees a failed transfer.
                    let early = tokio::time::timeout(Duration::from_millis(200), transfer).await;
                    let large = matches!(early, Ok(Ok(Err(BodyError::TooLarge))));
                    return self.nothing(id, if large { "too-large" } else { "incomplete" }).await;
                }
                _ => {}
            }
        }
        let (app, mode) = (std::mem::take(&mut capture.app), capture.mode);
        // Decoding a large picture takes a while: not under the lock.
        let entry = tokio::task::spawn_blocking(move || NewEntry::build(parts, &app)).await.ok().flatten();
        let Some(entry) = entry else { return self.nothing(id, "empty").await };
        let (at, latest) = (capture.copied_at, self.is_latest(id));
        let (id, new) = self
            .change(move |l| {
                let current = l.current();
                let added = l.add(&entry, mode, at)?;
                if !latest {
                    l.set_current(current);
                }
                Ok(added)
            })
            .await?;
        Ok((id, if new { "added" } else { "known" }))
    }

    /// A slow transfer can end after the clipboard moved on.
    fn is_latest(&self, capture: u64) -> bool {
        self.next_capture.load(Ordering::Relaxed) == capture + 1
    }

    async fn nothing(
        self: &Arc<Self>,
        capture: u64,
        outcome: &'static str,
    ) -> Result<(u64, &'static str), StoreError> {
        if self.is_latest(capture) {
            self.with(|l| l.set_current(None)).await?;
        }
        Ok((0, outcome))
    }

    /// Wipe what was deleted once it cannot be restored any more.
    pub fn purge_later(self: &Arc<Self>) {
        let this = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(UNDO_MS as u64 + 200)).await;
            this.maintain().await;
        });
    }

    pub async fn maintain(self: &Arc<Self>) {
        lock(&self.captures).retain(|_, c| c.started.elapsed() < CAPTURE_TIMEOUT);
        let outcome = self.with(|l| {
            let before = l.health();
            l.maintain(now_ms()) || l.health() != before
        });
        if outcome.await.unwrap_or(false) {
            self.touch();
        }
    }
}

async fn receive(mut pipe: Receiver, mut writer: BodyWriter) -> Result<Body, BodyError> {
    let mut buffer = vec![0; 256 << 10];
    loop {
        match pipe.read(&mut buffer).await {
            Ok(0) => return Ok(writer.finish()),
            // Dropping the pipe on error tells the sender to stop.
            Ok(n) => tokio::task::block_in_place(|| writer.write(&buffer[..n]))?,
            Err(e) => {
                tracing::warn!("cannot read clipboard content: {e}");
                return Err(BodyError::TooLarge);
            }
        }
    }
}
