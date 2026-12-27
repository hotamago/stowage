//! D-Bus interface. docs/DBUS.md is the contract.

use std::collections::HashMap;
use std::sync::Arc;

use stowage_core::store::{Filter, Mode, StoreError};
use stowage_core::{Config, import, picture};
use zbus::object_server::{InterfaceRef, SignalEmitter};
use zbus::{OwnedFd, OwnedVariant, fdo, interface};

use crate::service::{Service, now_ms};
use crate::system;
use crate::view::{SIDE, ViewError};

pub const NAME: &str = "io.github.hotamago.Stowage";
pub const PATH: &str = "/io/github/hotamago/Stowage";

/// id, kind, preview, app, pinned, used (ms), size, width, height, rich, current
pub type Row = (u64, String, String, String, bool, i64, u64, u32, u32, bool, bool);

pub struct Stowage(pub Arc<Service>);

fn failed(e: StoreError) -> fdo::Error {
    match e {
        StoreError::NotFound => fdo::Error::FileNotFound("no such entry, or its content is gone".into()),
        e => fdo::Error::Failed(e.to_string()),
    }
}

fn invalid(message: impl Into<String>) -> fdo::Error {
    fdo::Error::InvalidArgs(message.into())
}

fn view_failed(e: ViewError) -> fdo::Error {
    match e {
        ViewError::NoView => invalid("no such view"),
        ViewError::NotImage => invalid("not an image"),
        ViewError::Empty => invalid("nothing left of the area"),
        ViewError::NotFound => fdo::Error::FileNotFound("no such entry, or its content is gone".into()),
        ViewError::Decode => fdo::Error::Failed("cannot decode the image".into()),
        ViewError::Failed(message) => fdo::Error::Failed(message),
    }
}

fn apply(config: &mut Config, changes: HashMap<String, OwnedVariant>) -> fdo::Result<()> {
    for (key, value) in changes {
        let bad = |_| invalid(format!("wrong type for {key}"));
        match key.as_str() {
            "max-entries" => config.max_entries = u32::try_from(value).map_err(bad)?.clamp(1, 100_000),
            "max-total-bytes" => config.max_total_bytes = u64::try_from(value).map_err(bad)?,
            "max-item-bytes" => {
                config.max_item_bytes = u64::try_from(value).map_err(bad)?.clamp(1024, 1 << 30)
            }
            "expire-days" => config.expire_days = u32::try_from(value).map_err(bad)?.min(36_500),
            "pinned-first" => config.pinned_first = bool::try_from(value).map_err(bad)?,
            "move-to-top" => config.move_to_top = bool::try_from(value).map_err(bad)?,
            "images" => config.images = bool::try_from(value).map_err(bad)?,
            "rich-text" => config.rich_text = bool::try_from(value).map_err(bad)?,
            "excluded-apps" => {
                let apps = Vec::<String>::try_from(value).map_err(bad)?;
                config.excluded_apps = apps.into_iter().map(|a| a.to_lowercase()).collect();
            }
            _ => return Err(invalid(format!("unknown setting {key}"))),
        }
    }
    Ok(())
}

#[interface(
    name = "io.github.hotamago.Stowage1",
    proxy(default_service = "io.github.hotamago.Stowage", default_path = "/io/github/hotamago/Stowage")
)]
impl Stowage {
    async fn begin_capture(
        &self,
        mimetypes: Vec<String>,
        app_id: String,
        resync: bool,
    ) -> fdo::Result<(u64, String, Vec<String>, Vec<OwnedFd>)> {
        let mode = if resync { Mode::Resync } else { Mode::Fresh };
        Ok(match self.0.begin(mimetypes, app_id, mode).await.map_err(failed)? {
            Ok((id, pipes)) => {
                let (wanted, pipes) = pipes.into_iter().map(|(mime, fd)| (mime, OwnedFd::from(fd))).unzip();
                (id, "take".into(), wanted, pipes)
            }
            Err(skip) => (0, skip.as_str().into(), Vec::new(), Vec::new()),
        })
    }

    async fn finish_capture(&self, capture: u64, complete: Vec<bool>) -> fdo::Result<(u64, String)> {
        let (id, outcome) = self.0.finish(capture, complete).await.map_err(failed)?;
        Ok((id, outcome.into()))
    }

    async fn list(
        &self,
        query: String,
        filter: String,
        offset: u32,
        limit: u32,
    ) -> fdo::Result<(u32, u64, Vec<Row>)> {
        let filter = Filter::parse(&filter).ok_or_else(|| invalid("unknown filter"))?;
        let revision = self.0.revision();
        let (total, items, current) = self
            .0
            .with(move |l| {
                l.list(&query, filter, offset, limit.min(200))
                    .map(|(total, items)| (total, items, l.current()))
            })
            .await
            .and_then(|r| r)
            .map_err(failed)?;
        let row = |i: stowage_core::store::Item| {
            let current = current == Some(i.id);
            (
                i.id,
                i.kind.as_str().into(),
                i.preview,
                i.app,
                i.pinned,
                i.used_at,
                i.size,
                i.width,
                i.height,
                i.rich,
                current,
            )
        };
        Ok((total, revision, items.into_iter().map(row).collect()))
    }

    async fn tiles(&self, ids: Vec<u64>, width: u32, height: u32) -> fdo::Result<Vec<(u64, Vec<u8>)>> {
        if ids.len() > 32 || width == 0 || height == 0 || width > 1024 || height > 1024 {
            return Err(invalid("at most 32 tiles of 1024 x 1024"));
        }
        let pngs = self
            .0
            .with(move |l| {
                ids.into_iter().filter_map(|id| Some((id, l.thumb(id).ok()??))).collect::<Vec<_>>()
            })
            .await
            .map_err(failed)?;
        let cut = move || {
            let tile = |png: &[u8]| Some(picture::cover(&picture::from_png(png)?, width, height).into_raw());
            pngs.into_iter().filter_map(|(id, png)| Some((id, tile(&png)?))).collect()
        };
        tokio::task::spawn_blocking(cut).await.map_err(|e| fdo::Error::Failed(e.to_string()))
    }

    async fn picture(&self, id: u64, max_width: u32, max_height: u32) -> fdo::Result<(u32, u32, Vec<u8>)> {
        let max = (max_width.clamp(1, 4096), max_height.clamp(1, 4096));
        let (mime, _, content) =
            self.0.with(move |l| l.open_part(id, false)).await.and_then(|r| r).map_err(failed)?;
        if !mime.starts_with("image/") {
            return Err(invalid("not an image"));
        }
        let render = move || {
            let bytes = content.into_bytes().ok()?;
            picture::render(std::io::Cursor::new(bytes), max)
        };
        let image = tokio::task::spawn_blocking(render).await.ok().flatten();
        let image = image.ok_or_else(|| fdo::Error::Failed("cannot decode the image".into()))?;
        Ok((image.width(), image.height(), image.into_raw()))
    }

    async fn begin_view(&self) -> fdo::Result<(u64, u64, OwnedFd)> {
        let (view, size, pixels) =
            self.0.begin_view().await.map_err(|e| fdo::Error::Failed(e.to_string()))?;
        Ok((view, size, pixels.into()))
    }

    async fn view_picture(
        &self,
        view: u64,
        id: u64,
        area: (u32, u32, u32, u32),
        max: (u32, u32),
    ) -> fdo::Result<(u32, u32, u32, u32)> {
        let max = (max.0.clamp(1, SIDE), max.1.clamp(1, SIDE));
        self.0.view_picture(view, id, area, max).await.map_err(view_failed)
    }

    async fn end_view(&self, view: u64) -> fdo::Result<()> {
        self.0.end_view(view).await;
        Ok(())
    }

    async fn text(&self, id: u64, max_chars: u32) -> fdo::Result<(String, bool)> {
        let max = max_chars.min(100_000) as usize;
        let (text, complete) =
            self.0.with(move |l| l.text(id, max * 4)).await.and_then(|r| r).map_err(failed)?;
        let short: String = text.chars().take(max).collect();
        let complete = complete && short.len() == text.len();
        // D-Bus strings must not contain NUL.
        Ok((short.replace('\0', "\u{fffd}"), complete))
    }

    async fn open(&self, id: u64, rich: bool, r#use: bool) -> fdo::Result<(String, u64, OwnedFd)> {
        let open = move |l: &mut stowage_core::library::Library| {
            let part = l.open_part(id, rich)?;
            if r#use {
                l.mark_used(id, now_ms());
            }
            Ok(part)
        };
        let done = if r#use { self.0.change(open).await } else { self.0.with(open).await.and_then(|r| r) };
        let (mime, size, content) = done.map_err(failed)?;
        let fd = tokio::task::spawn_blocking(move || system::sealed(content))
            .await
            .map_err(|e| fdo::Error::Failed(e.to_string()))?
            .map_err(|e| fdo::Error::Failed(e.to_string()))?;
        Ok((mime, size, fd.into()))
    }

    async fn set_pinned(&self, ids: Vec<u64>, pinned: bool) -> fdo::Result<()> {
        self.0.change(move |l| l.set_pinned(&ids, pinned)).await.map_err(failed)
    }

    async fn delete(&self, ids: Vec<u64>) -> fdo::Result<(u32, bool)> {
        let done = self.0.change(move |l| l.delete(&ids, now_ms())).await.map_err(failed)?;
        self.0.purge_later();
        Ok(done)
    }

    async fn clear(&self, pinned_too: bool) -> fdo::Result<(u32, bool)> {
        let done = self.0.change(move |l| l.clear(pinned_too, now_ms())).await.map_err(failed)?;
        self.0.purge_later();
        Ok(done)
    }

    async fn undo(&self) -> fdo::Result<u32> {
        self.0.change(|l| l.undo()).await.map_err(failed)
    }

    async fn configure(&self, config: HashMap<String, OwnedVariant>) -> fdo::Result<()> {
        let mut next = self.0.with(|l| l.config().clone()).await.map_err(failed)?;
        let before = next.clone();
        apply(&mut next, config)?;
        if next != before {
            self.0.change(move |l| l.set_config(next, now_ms())).await.map_err(failed)?;
        }
        Ok(())
    }

    async fn import_clipboard_indicator(&self, directory: String) -> fdo::Result<(u32, u32)> {
        let dir = if directory.is_empty() { import::default_dir() } else { Some(directory.into()) };
        let dir = dir.ok_or_else(|| invalid("no cache directory"))?;
        let history = tokio::task::spawn_blocking(move || import::read_clipboard_indicator(&dir))
            .await
            .map_err(|e| fdo::Error::Failed(e.to_string()))?
            .map_err(|e| {
                fdo::Error::FileNotFound(format!("cannot read the Clipboard Indicator history: {e}"))
            })?;
        self.0.change(move |l| l.import(history, now_ms())).await.map_err(failed)
    }

    async fn status(&self) -> fdo::Result<HashMap<String, OwnedVariant>> {
        let (totals, health, path) = self
            .0
            .with(|l| l.totals().map(|t| (t, l.health(), l.dir().display().to_string())))
            .await
            .and_then(|r| r)
            .map_err(failed)?;
        let text = |s: &str| {
            OwnedVariant::try_from(zbus::Variant::from(s)).map_err(|e| fdo::Error::Failed(e.to_string()))
        };
        Ok(HashMap::from([
            ("version".into(), text(env!("CARGO_PKG_VERSION"))?),
            ("revision".into(), self.0.revision().into()),
            ("entries".into(), totals.entries.into()),
            ("pinned".into(), totals.pinned.into()),
            ("bytes".into(), totals.bytes.into()),
            ("health".into(), text(health.as_str())?),
            ("path".into(), text(&path)?),
        ]))
    }

    #[zbus(signal, name = "Changed")]
    async fn emit_changed(emitter: &SignalEmitter<'_>, revision: u64, health: &str) -> zbus::Result<()>;
}

/// Announce changes, several quick ones as one signal.
pub async fn announce(iface: InterfaceRef<Stowage>, service: Arc<Service>) {
    loop {
        service.changed.notified().await;
        let health = service.with(|l| l.health()).await.map_or("ok", |h| h.as_str());
        if let Err(e) = Stowage::emit_changed(iface.signal_emitter(), service.revision(), health).await {
            tracing::warn!("cannot send a signal: {e}");
        }
    }
}
