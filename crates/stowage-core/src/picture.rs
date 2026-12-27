//! Image headers, decoding and scaling.

use std::io::{BufRead, Cursor, Seek};

use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
pub use image::DynamicImage;
use image::metadata::Orientation;
use image::{ImageDecoder, ImageFormat, ImageReader, Limits, RgbaImage};

/// Stored thumbnail box: twice the size of the largest row picture.
pub const THUMB: (u32, u32) = (512, 288);
const MAX_PIXELS: u64 = 120_000_000;
const MAX_ALLOC: u64 = 768 << 20;

pub struct Info {
    pub width: u32,
    pub height: u32,
}

fn reader<R: BufRead + Seek>(source: R) -> Option<ImageReader<R>> {
    let mut reader = ImageReader::new(source).with_guessed_format().ok()?;
    reader.format()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_ALLOC);
    reader.limits(limits);
    Some(reader)
}

/// Reads the header only. A photo may say that it has to be turned.
fn header<'a, R: BufRead + Seek + 'a>(source: R) -> Option<(impl ImageDecoder + 'a, Orientation, Info)> {
    use Orientation::{Rotate90, Rotate90FlipH, Rotate270, Rotate270FlipH};
    let mut decoder = reader(source)?.into_decoder().ok()?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let (width, height) = decoder.dimensions();
    let info = match orientation {
        Rotate90 | Rotate90FlipH | Rotate270 | Rotate270FlipH => Info { width: height, height: width },
        _ => Info { width, height },
    };
    Some((decoder, orientation, info))
}

/// Size from the header, without decoding. `None` if this is not an image.
pub fn probe<R: BufRead + Seek>(source: R) -> Option<Info> {
    header(source).map(|(_, _, info)| info)
}

/// The whole picture, upright. `None` if it is damaged or too large to keep in memory.
pub fn decode<R: BufRead + Seek>(source: R) -> Option<DynamicImage> {
    let (decoder, orientation, info) = header(source)?;
    if u64::from(info.width) * u64::from(info.height) > MAX_PIXELS || decoder.total_bytes() > MAX_ALLOC {
        return None;
    }
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    Some(image)
}

/// Decode and fit into `max` (never enlarged).
pub fn render<R: BufRead + Seek>(source: R, max: (u32, u32)) -> Option<RgbaImage> {
    let image = decode(source)?;
    if image.width() <= max.0 && image.height() <= max.1 {
        return Some(image.into_rgba8());
    }
    part(&image, (0, 0, image.width(), image.height()), max)
}

/// The rectangle x, y, width, height of a picture, fitted into `max` (never enlarged).
/// `None` if it is outside of the picture.
pub fn part(image: &DynamicImage, area: (u32, u32, u32, u32), max: (u32, u32)) -> Option<RgbaImage> {
    let (x, y) = (area.0.min(image.width()), area.1.min(image.height()));
    let (width, height) = (area.2.min(image.width() - x), area.3.min(image.height() - y));
    if width == 0 || height == 0 {
        return None;
    }
    let (w, h) = (f64::from(width), f64::from(height));
    let scale = (f64::from(max.0) / w).min(f64::from(max.1) / h);
    if scale >= 1.0 {
        return Some(if (width, height) == (image.width(), image.height()) {
            image.to_rgba8()
        } else {
            image.crop_imm(x, y, width, height).into_rgba8()
        });
    }
    let side = |length: f64, max: u32| ((length * scale).round() as u32).clamp(1, max.max(1));
    let mut small = DynamicImage::new(side(w, max.0), side(h, max.1), image.color());
    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::CatmullRom)).crop(
        f64::from(x),
        f64::from(y),
        w,
        h,
    );
    Resizer::new().resize(image, &mut small, &options).ok()?;
    Some(small.into_rgba8())
}

/// What a graphics card wants: colors already multiplied with their alpha.
pub fn premultiply(image: &mut RgbaImage) {
    for pixel in image.pixels_mut() {
        let [red, green, blue, alpha] = pixel.0;
        if alpha != 255 {
            let times = |c: u8| ((u32::from(c) * u32::from(alpha) + 127) / 255) as u8;
            pixel.0 = [times(red), times(green), times(blue), alpha];
        }
    }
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
    use image::Rgba;

    use super::*;

    #[test]
    fn thumbnails_fit_and_tiles_cover() {
        let png = to_png(&RgbaImage::from_pixel(3840, 2160, image::Rgba([1, 2, 3, 255]))).unwrap();
        let info = probe(Cursor::new(&png)).unwrap();
        assert_eq!((info.width, info.height), (3840, 2160));
        let thumb = render(Cursor::new(&png), THUMB).unwrap();
        assert_eq!(thumb.dimensions(), (512, 288));
        assert_eq!(cover(&thumb, 88, 88).dimensions(), (88, 88));
        assert_eq!(cover(&RgbaImage::new(1, 4000), 88, 56).dimensions(), (88, 56));
        assert!(probe(Cursor::new(b"not an image")).is_none());
        assert!(probe(Cursor::new(&png[..10])).is_none());
    }

    #[test]
    fn parts_of_a_picture() {
        // Every pixel is different.
        let pixel = |x: u32, y: u32| Rgba([x as u8, y as u8, (x + y) as u8, 255]);
        let image = DynamicImage::ImageRgba8(RgbaImage::from_fn(100, 80, pixel));
        let cut = part(&image, (10, 20, 30, 40), (100, 100)).unwrap();
        assert_eq!(cut.dimensions(), (30, 40));
        for (x, y, pixel) in cut.enumerate_pixels() {
            assert_eq!(*pixel, Rgba([(x + 10) as u8, (y + 20) as u8, (x + y + 30) as u8, 255]));
        }
        // Clamped to the picture.
        let edge = part(&image, (90, 70, 100, 100), (100, 100)).unwrap();
        assert_eq!(edge.dimensions(), (10, 10));
        assert_eq!(*edge.get_pixel(0, 0), Rgba([90, 70, 160, 255]));
        // Nothing left of the area.
        assert!(part(&image, (100, 0, 10, 10), (100, 100)).is_none());
        assert!(part(&image, (0, 80, 10, 10), (100, 100)).is_none());
        assert!(part(&image, (0, 0, 0, 10), (100, 100)).is_none());
        // Scaled down to fit, never up.
        assert_eq!(part(&image, (0, 0, 100, 80), (50, 50)).unwrap().dimensions(), (50, 40));
        assert_eq!(part(&image, (0, 0, 10, 10), (50, 50)).unwrap().dimensions(), (10, 10));
        assert_eq!(part(&image, (0, 0, 100, 1), (10, 10)).unwrap().dimensions(), (10, 1));
    }

    #[test]
    fn scaling_keeps_colors_and_edges() {
        // Black on the left, white on the right, transparent red below.
        let image = DynamicImage::ImageRgba8(RgbaImage::from_fn(300, 200, |x, y| match (x, y) {
            (_, 100..) => Rgba([255, 0, 0, 0]),
            (..150, _) => Rgba([0, 0, 0, 255]),
            _ => Rgba([255, 255, 255, 255]),
        }));
        let small = part(&image, (0, 0, 300, 200), (120, 120)).unwrap();
        assert_eq!(small.dimensions(), (120, 80));
        assert_eq!(small.get_pixel(20, 20).0, [0, 0, 0, 255]);
        assert_eq!(small.get_pixel(100, 20).0, [255, 255, 255, 255]);
        assert_eq!(small.get_pixel(60, 70).0[3], 0);
        // The invisible red does not bleed into the white above it.
        let edge = small.get_pixel(100, 39).0;
        assert!(edge[1] > 240 && edge[2] > 240, "{edge:?}");
    }

    #[test]
    fn scales_every_kind_of_pixel() {
        use image::ColorType::{L8, L16, La8, La16, Rgb8, Rgb16, Rgb32F, Rgba8, Rgba16, Rgba32F};
        let gray = DynamicImage::ImageRgba8(RgbaImage::from_pixel(90, 60, Rgba([120, 120, 120, 255])));
        for color in [L8, La8, Rgb8, Rgba8, L16, La16, Rgb16, Rgba16, Rgb32F, Rgba32F] {
            let image = match color {
                L8 => DynamicImage::from(gray.to_luma8()),
                La8 => DynamicImage::from(gray.to_luma_alpha8()),
                Rgb8 => DynamicImage::from(gray.to_rgb8()),
                L16 => DynamicImage::from(gray.to_luma16()),
                La16 => DynamicImage::from(gray.to_luma_alpha16()),
                Rgb16 => DynamicImage::from(gray.to_rgb16()),
                Rgba16 => DynamicImage::from(gray.to_rgba16()),
                Rgb32F => DynamicImage::from(gray.to_rgb32f()),
                Rgba32F => DynamicImage::from(gray.to_rgba32f()),
                _ => gray.clone(),
            };
            assert_eq!(image.color(), color);
            for max in [(30, 30), (100, 100)] {
                let part = part(&image, (0, 0, 90, 60), max).unwrap_or_else(|| panic!("{color:?}"));
                let [r, g, b, a] = part.get_pixel(5, 5).0;
                assert!(r.abs_diff(120) <= 1 && r == g && g == b && a == 255, "{color:?}: {r} {g} {b} {a}");
            }
        }
    }

    #[test]
    fn premultiplied_colors() {
        let mut image =
            RgbaImage::from_raw(3, 1, vec![9, 8, 7, 255, 200, 100, 0, 128, 255, 255, 255, 0]).unwrap();
        premultiply(&mut image);
        assert_eq!(image.into_raw(), [9, 8, 7, 255, 100, 50, 0, 128, 0, 0, 0, 0]);
    }

    #[test]
    fn photos_are_upright() {
        let mut jpeg = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(40, 20).write_to(&mut jpeg, ImageFormat::Jpeg).unwrap();
        let mut jpeg = jpeg.into_inner();
        // An Exif block that says: turn it by 90 degrees.
        let exif =
            b"\xff\xe1\x00\x22Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        jpeg.splice(2..2, exif.iter().copied());
        let info = probe(Cursor::new(&jpeg)).unwrap();
        assert_eq!((info.width, info.height), (20, 40));
        assert_eq!(render(Cursor::new(&jpeg), (100, 100)).unwrap().dimensions(), (20, 40));
    }
}
