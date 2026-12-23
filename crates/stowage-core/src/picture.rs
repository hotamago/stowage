//! Image header parsing and thumbnails.

use std::io::{BufRead, Cursor, Seek};

use image::{ImageFormat, ImageReader, Limits, RgbaImage};

/// Stored thumbnail box: twice the size of the largest row picture.
pub const THUMB: (u32, u32) = (512, 288);
const MAX_PIXELS: u64 = 120_000_000;

pub struct Info {
    pub width: u32,
    pub height: u32,
}

fn reader<R: BufRead + Seek>(source: R) -> Option<ImageReader<R>> {
    let mut reader = ImageReader::new(source).with_guessed_format().ok()?;
    reader.format()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(768 << 20);
    reader.limits(limits);
    Some(reader)
}

/// Size from the header, without decoding. `None` if this is not an image.
pub fn probe<R: BufRead + Seek>(source: R) -> Option<Info> {
    let (width, height) = reader(source)?.into_dimensions().ok()?;
    Some(Info { width, height })
}

/// Decode and fit into `max` (never enlarged).
pub fn render<R: BufRead + Seek>(source: R, info: &Info, max: (u32, u32)) -> Option<RgbaImage> {
    if u64::from(info.width) * u64::from(info.height) > MAX_PIXELS {
        return None;
    }
    let image = reader(source)?.decode().ok()?;
    let small =
        if image.width() > max.0 || image.height() > max.1 { image.thumbnail(max.0, max.1) } else { image };
    Some(small.into_rgba8())
}

pub fn to_png(image: &RgbaImage) -> Option<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

pub fn from_png(png: &[u8]) -> Option<RgbaImage> {
    Some(reader(Cursor::new(png))?.decode().ok()?.into_rgba8())
}

/// Cover a `width` x `height` tile: scale, then cut the middle.
pub fn cover(image: &RgbaImage, width: u32, height: u32) -> RgbaImage {
    let (width, height) = (width.clamp(1, 1024), height.clamp(1, 1024));
    let (w, h) = (f64::from(image.width().max(1)), f64::from(image.height().max(1)));
    let scale = (f64::from(width) / w).max(f64::from(height) / h);
    let cut = |have: f64, want: u32| (f64::from(want) / scale).clamp(1.0, have);
    let (cw, ch) = (cut(w, width), cut(h, height));
    let part = image::imageops::crop_imm(
        image,
        ((w - cw) / 2.0) as u32,
        ((h - ch) / 2.0) as u32,
        cw as u32,
        ch as u32,
    );
    image::imageops::resize(&part.to_image(), width, height, image::imageops::FilterType::Triangle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbnails_fit_and_tiles_cover() {
        let png = to_png(&RgbaImage::from_pixel(3840, 2160, image::Rgba([1, 2, 3, 255]))).unwrap();
        let info = probe(Cursor::new(&png)).unwrap();
        assert_eq!((info.width, info.height), (3840, 2160));
        let thumb = render(Cursor::new(&png), &info, THUMB).unwrap();
        assert_eq!(thumb.dimensions(), (512, 288));
        assert_eq!(cover(&thumb, 88, 88).dimensions(), (88, 88));
        assert_eq!(cover(&RgbaImage::new(1, 4000), 88, 56).dimensions(), (88, 56));
        assert!(probe(Cursor::new(b"not an image")).is_none());
        assert!(probe(Cursor::new(&png[..10])).is_none());
    }
}
