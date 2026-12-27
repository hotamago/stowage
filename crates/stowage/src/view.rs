//! The picture viewer: one shared memory file per view, rewritten as the
//! extension asks for parts of a picture.

use std::fs::File;
use std::io::{BufReader, Cursor};
use std::os::fd::OwnedFd;
use std::os::unix::fs::FileExt;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use stowage_core::body::Content;
use stowage_core::picture::{self, DynamicImage};
use stowage_core::store::StoreError;

use crate::service::Service;
use crate::system;

/// Longest side of what is written at once.
pub const SIDE: u32 = 4096;
/// The shared file: `SIDE` x `SIDE` RGBA pixels.
const SIZE: u64 = SIDE as u64 * SIDE as u64 * 4;
/// A decoded picture is dropped after this long without a request.
const DECODED_TIMEOUT: Duration = Duration::from_secs(30);
/// The view itself ends after this long without a request.
const VIEW_TIMEOUT: Duration = Duration::from_secs(600);

pub struct View {
    id: u64,
    file: File,
    decoded: Option<(u64, Arc<DynamicImage>)>,
    used: Instant,
}

impl Drop for View {
    fn drop(&mut self) {
        // Give the memory back at once; the shell may keep its mapping a while.
        let _ = system::blank(&self.file, SIZE);
    }
}

/// Why a view request failed.
#[derive(Debug)]
pub enum ViewError {
    NoView,
    NotImage,
    Empty,
    NotFound,
    Decode,
    Failed(String),
}

impl From<StoreError> for ViewError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::NotFound => ViewError::NotFound,
            e => ViewError::Failed(e.to_string()),
        }
    }
}

impl From<std::io::Error> for ViewError {
    fn from(e: std::io::Error) -> Self {
        ViewError::Failed(e.to_string())
    }
}

impl Service {
    /// Open a new view, ending the one before: there is one viewer.
    pub async fn begin_view(self: &Arc<Self>) -> std::io::Result<(u64, u64, OwnedFd)> {
        let file = system::shared(SIZE)?;
        let pixels = file.try_clone()?;
        let id = self.next_view.fetch_add(1, Ordering::Relaxed);
        *self.view.lock().await = Some(View { id, file, decoded: None, used: Instant::now() });
        tokio::spawn(expire(Arc::downgrade(self), id));
        Ok((id, SIZE, pixels.into()))
    }

    /// Write a part of a picture into the view's file.
    pub async fn view_picture(
        self: &Arc<Self>,
        view: u64,
        id: u64,
        area: (u32, u32, u32, u32),
        max: (u32, u32),
    ) -> Result<(u32, u32, u32, u32), ViewError> {
        let mut slot = self.view.lock().await;
        let Some(current) = slot.as_mut() else { return Err(ViewError::NoView) };
        if current.id != view {
            return Err(ViewError::NoView);
        }
        current.used = Instant::now();
        // A deleted entry must not be shown, even when it is decoded already.
        let (mime, _, content) = self.with(move |l| l.open_part(id, false)).await.and_then(|r| r)?;
        if !mime.starts_with("image/") {
            return Err(ViewError::NotImage);
        }
        let cached = match &current.decoded {
            Some((entry, image)) if *entry == id => Some(Arc::clone(image)),
            _ => None,
        };
        let image = match cached {
            Some(image) => image,
            None => {
                // Drop the old picture before decoding the new one.
                current.decoded = None;
                let decoded = tokio::task::spawn_blocking(move || decode(content))
                    .await
                    .map_err(|e| ViewError::Failed(e.to_string()))?
                    .ok_or(ViewError::Decode)?;
                let image = Arc::new(decoded);
                current.decoded = Some((id, Arc::clone(&image)));
                image
            }
        };
        let file = current.file.try_clone()?;
        tokio::task::spawn_blocking(move || {
            let whole = (0, 0, image.width(), image.height());
            let area = if area.2 == 0 || area.3 == 0 { whole } else { area };
            let mut part = picture::part(&image, area, max).ok_or(ViewError::Empty)?;
            if image.color().has_alpha() {
                picture::premultiply(&mut part);
            }
            let (part_width, part_height) = part.dimensions();
            file.write_all_at(part.as_raw(), 0)?;
            Ok::<_, ViewError>((image.width(), image.height(), part_width, part_height))
        })
        .await
        .map_err(|e| ViewError::Failed(e.to_string()))?
    }

    /// Close a view. An unknown view is fine.
    pub async fn end_view(&self, view: u64) {
        let mut slot = self.view.lock().await;
        if slot.as_ref().is_some_and(|v| v.id == view) {
            *slot = None;
        }
    }
}

/// Drop the decoded picture after 30 s, the view after 10 minutes, without a request.
async fn expire(service: Weak<Service>, id: u64) {
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let Some(service) = service.upgrade() else { return };
        let mut slot = service.view.lock().await;
        let idle = match slot.as_mut() {
            Some(view) if view.id == id => view.used.elapsed(),
            _ => return,
        };
        if idle >= VIEW_TIMEOUT {
            *slot = None;
            return;
        }
        if idle >= DECODED_TIMEOUT
            && let Some(view) = slot.as_mut()
        {
            view.decoded = None;
        }
    }
}

fn decode(content: Content) -> Option<DynamicImage> {
    match content {
        Content::Memory(bytes) => picture::decode(Cursor::new(bytes)),
        Content::File(file) => picture::decode(BufReader::new(file)),
    }
}

#[cfg(test)]
mod tests {
    use stowage_core::body::Body;
    use stowage_core::library::Library;
    use stowage_core::mime::Role;
    use stowage_core::store::{Mode, NewEntry};

    use super::*;

    /// A 4 x 4 BMP: pixel (x, y) is (x * 40, y * 40, 0).
    fn bmp() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"BM");
        out.extend_from_slice(&102u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&54u32.to_le_bytes());
        out.extend_from_slice(&40u32.to_le_bytes());
        out.extend_from_slice(&4i32.to_le_bytes());
        out.extend_from_slice(&4i32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&24u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&48u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        for y in (0..4u8).rev() {
            for x in 0..4u8 {
                out.extend_from_slice(&[0, y * 40, x * 40]);
            }
        }
        out
    }

    #[tokio::test]
    async fn views_parts_of_a_picture() {
        let dir = tempfile::tempdir().unwrap();
        let mut library = Library::open(dir.path()).unwrap();
        let entry =
            NewEntry::build(vec![(Role::Image, "image/bmp".into(), Body::from_bytes(bmp()))], "").unwrap();
        let id = library.add(&entry, Mode::Fresh, 1).unwrap().0;
        let service = Service::new(library);

        let (view, size, fd) = service.begin_view().await.unwrap();
        assert_eq!(size, SIZE);
        let (full_width, full_height, part_width, part_height) =
            service.view_picture(view, id, (1, 1, 2, 2), (10, 10)).await.unwrap();
        assert_eq!((full_width, full_height, part_width, part_height), (4, 4, 2, 2));
        let mut pixels = [0; 16];
        File::from(fd).read_exact_at(&mut pixels, 0).unwrap();
        assert_eq!(pixels, [40, 40, 0, 255, 80, 40, 0, 255, 40, 80, 0, 255, 80, 80, 0, 255]);

        // A second view ends the first one.
        let (second, _, second_fd) = service.begin_view().await.unwrap();
        let stale = service.view_picture(view, id, (0, 0, 0, 0), (10, 10)).await;
        assert!(matches!(stale, Err(ViewError::NoView)));

        // A deleted entry is not shown, even when it is decoded already.
        service.view_picture(second, id, (0, 0, 0, 0), (10, 10)).await.unwrap();
        service.change(move |l| l.delete(&[id], 2)).await.unwrap();
        let gone = service.view_picture(second, id, (0, 0, 0, 0), (10, 10)).await;
        assert!(matches!(gone, Err(ViewError::NotFound)));

        // Ending the view gives the memory back.
        service.end_view(second).await;
        let mut zeros = [0xff; 16];
        File::from(second_fd).read_exact_at(&mut zeros, 0).unwrap();
        assert_eq!(zeros, [0; 16]);
    }
}
