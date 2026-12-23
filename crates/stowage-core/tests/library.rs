//! The history as a whole: what is kept, what survives which accident.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use stowage_core::body::{Body, BodyWriter};
use stowage_core::import::read_clipboard_indicator;
use stowage_core::library::{Health, Library};
use stowage_core::mime::Role;
use stowage_core::picture;
use stowage_core::store::{Filter, Mode, NewEntry, UNDO_MS};
use stowage_core::{Config, Kind};

const DAY: i64 = 86_400_000;

fn part(role: Role, mime: &str, bytes: &[u8]) -> (Role, String, Body) {
    (role, mime.into(), Body::from_bytes(bytes.to_vec()))
}

fn text(text: &str) -> NewEntry {
    NewEntry::build(vec![part(Role::Text, "text/plain", text.as_bytes())], "org.gnome.TextEditor").unwrap()
}

fn png(width: u32, height: u32) -> Vec<u8> {
    picture::to_png(&image::RgbaImage::from_pixel(width, height, image::Rgba([53, 132, 228, 255]))).unwrap()
}

fn add(library: &mut Library, content: &str, now: i64) -> u64 {
    library.add(&text(content), Mode::Fresh, now).unwrap().0
}

fn previews(library: &mut Library, query: &str) -> Vec<String> {
    library.list(query, Filter::All, 0, 100).unwrap().1.into_iter().map(|i| i.preview).collect()
}

fn blobs(dir: &Path) -> Vec<fs::DirEntry> {
    fs::read_dir(dir.join("blobs")).unwrap().map(Result::unwrap).collect()
}

/// A directory below a regular file can never be created, not even by root.
fn blocked(dir: &Path) -> std::path::PathBuf {
    fs::write(dir.join("file"), "").unwrap();
    dir.join("file/stowage")
}

#[test]
fn keeps_one_entry_per_content_newest_first() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    let first = add(&mut l, "one", 1);
    add(&mut l, "two", 2);
    assert_eq!(l.add(&text("one"), Mode::Resync, 3).unwrap(), (first, false));
    assert_eq!(previews(&mut l, ""), ["two", "one"], "what was there before the login stays in place");
    assert_eq!(l.add(&text("one"), Mode::Fresh, 4).unwrap(), (first, false));
    assert_eq!(previews(&mut l, ""), ["one", "two"]);
    assert_eq!(l.current(), Some(first));
}

#[test]
fn searches_without_accents_and_by_every_word() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    add(&mut l, "Tiếng Việt có dấu", 1);
    add(&mut l, "Đường dẫn tới tiếng nói", 2);
    add(&mut l, "https://example.org/tieng", 3);
    assert_eq!(previews(&mut l, "tieng viet"), ["Tiếng Việt có dấu"]);
    assert_eq!(previews(&mut l, "DUONG"), ["Đường dẫn tới tiếng nói"]);
    assert_eq!(previews(&mut l, "tiếng").len(), 3);
    assert_eq!(previews(&mut l, "%"), [""; 0], "no wildcards");
    let (total, rows) = l.list("tieng", Filter::Text, 0, 1).unwrap();
    assert_eq!((total, rows.len()), (2, 1));
    assert_eq!(l.list("tieng", Filter::Links, 0, 9).unwrap().0, 1);
}

#[test]
fn shows_the_place_of_a_far_match() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    add(&mut l, &format!("{}the needle is here", "hay ".repeat(3000)), 1);
    let found = previews(&mut l, "needle");
    assert!(found[0].starts_with('…') && found[0].contains("the needle"), "{found:?}");
}

#[test]
fn limits_spare_pinned_entries() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    let old = add(&mut l, "pinned", 1);
    l.set_pinned(&[old], true).unwrap();
    for i in 0..5 {
        add(&mut l, &format!("entry {i}"), 10 + i);
    }
    l.set_config(Config { max_entries: 2, ..Config::default() }, 20).unwrap();
    assert_eq!(previews(&mut l, ""), ["pinned", "entry 4", "entry 3"]);
    l.set_config(Config { max_total_bytes: 14, pinned_first: false, ..Config::default() }, 20).unwrap();
    assert_eq!(previews(&mut l, ""), ["entry 4", "pinned"]);
    l.set_config(Config { expire_days: 1, ..Config::default() }, 20).unwrap();
    l.maintain(20 + 2 * DAY);
    assert_eq!(previews(&mut l, ""), ["pinned"]);
}

#[test]
fn deleting_can_be_undone_and_then_wipes() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    let keep = add(&mut l, "keep", 1);
    l.set_pinned(&[keep], true).unwrap();
    let secret = "secret ".repeat(40_000);
    let big = add(&mut l, &secret, 2);
    assert_eq!(l.delete(&[big], 10).unwrap(), (1, true), "the clipboard still holds it");
    assert_eq!(previews(&mut l, ""), ["keep"]);
    assert_eq!(l.undo().unwrap(), 1);
    assert_eq!(l.text(big, usize::MAX).unwrap().0, secret);
    assert_eq!(l.clear(false, 20).unwrap().0, 1);
    assert_eq!(previews(&mut l, ""), ["keep"], "pinned entries stay");
    l.maintain(20 + UNDO_MS + 1);
    assert_eq!(l.undo().unwrap(), 0);
    assert_eq!(blobs(dir.path()).len(), 0);
    drop(l);
    for file in fs::read_dir(dir.path()).unwrap().map(Result::unwrap).filter(|f| f.path().is_file()) {
        let bytes = fs::read(file.path()).unwrap();
        assert!(!bytes.windows(13).any(|w| w == b"secret secret"), "left in {:?}", file.file_name());
    }
}

#[test]
fn undoes_one_deletion_after_the_other() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    let ids: Vec<u64> = (1..5).map(|i| add(&mut l, &format!("entry {i}"), i)).collect();
    l.delete(&ids[..1], 10).unwrap();
    l.delete(&ids[1..2], 11).unwrap();
    assert_eq!(l.clear(false, 12).unwrap().0, 2, "what is deleted already does not count");
    assert_eq!(previews(&mut l, ""), [""; 0]);
    assert_eq!(l.undo().unwrap(), 2);
    assert_eq!(previews(&mut l, ""), ["entry 4", "entry 3"]);
    assert_eq!(l.undo().unwrap(), 1);
    assert_eq!(previews(&mut l, ""), ["entry 4", "entry 3", "entry 2"]);
    l.maintain(10 + UNDO_MS);
    assert_eq!(l.undo().unwrap(), 0, "too late for the first one");
}

#[test]
fn counts_lines_and_files() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    add(&mut l, "one\ntwo\nthree\n\n", 1);
    let files = part(Role::Files, "text/uri-list", b"file:///a/b.txt\r\nfile:///a/c.txt\r\n");
    l.add(&NewEntry::build(vec![files], "").unwrap(), Mode::Fresh, 2).unwrap();
    let items = l.list("", Filter::All, 0, 9).unwrap().1;
    assert_eq!(items.iter().map(|i| (i.width, i.height)).collect::<Vec<_>>(), [(0, 2), (0, 3)]);
}

#[test]
fn large_contents_are_private_files_stored_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    let content = "0123456789".repeat(30_000);
    let mut id = 0;
    for now in 1..3 {
        let mut writer = BodyWriter::new(&l.spool(), u64::MAX);
        content.as_bytes().chunks(7000).for_each(|c| writer.write(c).unwrap());
        let entry = NewEntry::build(vec![(Role::Text, "text/plain".into(), writer.finish())], "").unwrap();
        id = l.add(&entry, Mode::Fresh, now).unwrap().0;
    }
    assert_eq!(blobs(dir.path()).len(), 1);
    assert_eq!(fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777, 0o700);
    assert_eq!(blobs(dir.path())[0].metadata().unwrap().permissions().mode() & 0o777, 0o600);
    drop(l);
    let mut l = Library::open(dir.path()).unwrap();
    assert_eq!(l.open_part(id, false).unwrap().2.into_bytes().unwrap(), content.as_bytes());
}

#[test]
fn keeps_formats() {
    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    let rich = NewEntry::build(
        vec![part(Role::Text, "text/plain", b"bold"), part(Role::Html, "text/html", b"<b>bold</b>")],
        "",
    );
    let id = l.add(&rich.unwrap(), Mode::Fresh, 1).unwrap().0;
    assert!(l.list("", Filter::All, 0, 1).unwrap().1[0].rich);
    assert_eq!(l.open_part(id, true).unwrap().0, "text/html");
    assert_eq!(l.open_part(id, false).unwrap().2.into_bytes().unwrap(), b"bold");

    let bytes = png(1200, 300);
    let image = NewEntry::build(vec![part(Role::Image, "image/png", &bytes)], "").unwrap();
    assert_eq!((image.kind, image.width, image.height), (Kind::Image, 1200, 300));
    let id = l.add(&image, Mode::Fresh, 2).unwrap().0;
    let thumb = picture::from_png(&l.thumb(id).unwrap().unwrap()).unwrap();
    assert_eq!(thumb.dimensions(), (512, 128));
    assert_eq!(l.open_part(id, false).unwrap().2.into_bytes().unwrap(), bytes);

    assert!(NewEntry::build(vec![part(Role::Text, "text/plain", b" \n\t ")], "").is_none());
    assert!(NewEntry::build(vec![part(Role::Image, "image/png", b"\x89PNG broken")], "").is_none());
    assert!(NewEntry::build(vec![], "").is_none());
}

#[test]
fn survives_a_damaged_database() {
    let garbage: [fn(&mut Vec<u8>); 3] = [
        |b| b.iter_mut().skip(4096).step_by(3).for_each(|x| *x ^= 0x5a),
        |b| *b = vec![7; 9000],
        |b| b.truncate(b.len() / 2),
    ];
    for (case, damage) in garbage.iter().enumerate() {
        let dir = tempfile::tempdir().unwrap();
        let mut l = Library::open(dir.path()).unwrap();
        for i in 0..200 {
            add(&mut l, &format!("entry {i} {}", "x".repeat(300)), i);
        }
        drop(l);
        let file = dir.path().join("history.db");
        let mut bytes = fs::read(&file).unwrap();
        damage(&mut bytes);
        fs::write(&file, bytes).unwrap();
        let _ = fs::remove_file(dir.path().join("history.db-wal"));

        let mut l = Library::open(dir.path()).unwrap();
        // Damage in the middle of the file may only show once that part is read.
        let _ = l.list("", Filter::All, 0, 500);
        add(&mut l, "after", 1000);
        assert_eq!(previews(&mut l, "after"), ["after"], "case {case}");
        assert_eq!(l.health(), Health::Recovered, "case {case}");
        let kept = fs::read_dir(dir.path()).unwrap().map(Result::unwrap);
        assert_eq!(
            kept.filter(|f| f.file_name().to_string_lossy().contains("damaged")).count(),
            1,
            "case {case}"
        );
        drop(l);
        let mut l = Library::open(dir.path()).unwrap();
        assert_eq!(previews(&mut l, "after"), ["after"], "case {case}: on disk again");
    }
}

#[test]
fn works_in_memory_until_the_disk_is_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = blocked(dir.path());
    let mut l = Library::open(&path).unwrap();
    assert_eq!(l.health(), Health::Memory);
    let one = add(&mut l, "one", 1);
    add(&mut l, "two", 2);
    let gone = add(&mut l, "gone", 3);
    l.set_pinned(&[one], true).unwrap();
    assert_eq!(l.delete(&[gone], 4).unwrap().0, 1);
    assert_eq!(l.open_part(one, false).unwrap().2.into_bytes().unwrap(), b"one");
    assert_eq!(previews(&mut l, ""), ["one", "two"]);

    fs::remove_file(dir.path().join("file")).unwrap();
    assert!(l.maintain(5 + UNDO_MS));
    assert_eq!(l.health(), Health::Ok);
    assert_eq!(previews(&mut l, ""), ["one", "two"]);
    drop(l);
    let mut l = Library::open(&path).unwrap();
    assert_eq!(previews(&mut l, ""), ["one", "two"]);
    assert_eq!(l.totals().unwrap().pinned, 1);
}

#[test]
fn imports_once_and_respects_later_changes() {
    let old = tempfile::tempdir().unwrap();
    fs::write(old.path().join("99"), png(20, 10)).unwrap();
    fs::write(
        old.path().join("registry.txt"),
        r#"[{"favorite":true,"mimetype":"text/plain;charset=utf-8","contents":"ghim"},
            {"favorite":false,"contents":"bỏ"},
            {"favorite":false,"mimetype":"image/png","contents":"/x/99"},
            {"favorite":false,"contents":"mới nhất"}]"#,
    )
    .unwrap();
    let run = |l: &mut Library, now| l.import(read_clipboard_indicator(old.path()).unwrap(), now).unwrap();

    let dir = tempfile::tempdir().unwrap();
    let mut l = Library::open(dir.path()).unwrap();
    let now = i64::from(u32::MAX) * 1000;
    assert_eq!(run(&mut l, now), (4, 0));
    assert_eq!(previews(&mut l, ""), ["ghim", "mới nhất", "20 × 10 PNG", "bỏ"]);
    assert_eq!(run(&mut l, now).0, 0);

    let find = |l: &mut Library, p: &str| l.list(p, Filter::All, 0, 1).unwrap().1[0].id;
    let (pinned, dropped) = (find(&mut l, "ghim"), find(&mut l, "bo"));
    l.set_pinned(&[pinned], false).unwrap();
    l.delete(&[dropped], now).unwrap();
    l.maintain(now + UNDO_MS + 1);
    assert_eq!(run(&mut l, now).0, 0);
    assert_eq!(l.totals().unwrap().entries, 3, "a deleted entry does not come back");
    assert_eq!(l.totals().unwrap().pinned, 0, "an unpinned entry stays unpinned");
}

#[test]
fn configuration_survives() {
    let dir = tempfile::tempdir().unwrap();
    let config =
        Config { max_entries: 7, excluded_apps: vec!["org.keepassxc.keepassxc".into()], ..Config::default() };
    Library::open(dir.path()).unwrap().set_config(config.clone(), 1).unwrap();
    assert_eq!(*Library::open(dir.path()).unwrap().config(), config);
}
