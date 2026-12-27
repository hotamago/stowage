# D-Bus contract

The extension and the command line talk to the service through this interface
only. Change this file and the code together. An incompatible change gets a new
interface name (`Stowage2`).

| | |
|---|---|
| Bus | session |
| Name | `io.github.hotamago.Stowage` (activatable, started by systemd) |
| Object | `/io/github/hotamago/Stowage` |
| Interface | `io.github.hotamago.Stowage1` |

## Recording

The shell reads the clipboard; the service decides what is worth reading.

1. `BeginCapture(as mimetypes, s app_id, b resync) → (t capture, s verdict, as wanted, ah pipes)`
   - `verdict` is `take`, or why nothing is read: `secret`, `excluded`, `unsupported`. Then `capture` is 0 and the
     lists are empty.
   - `pipes[i]` is the write end of a pipe for `wanted[i]`. The caller streams the format into it and closes it.
     The service closes its end when the content is over the size limit, so the caller sees "broken pipe".
   - `resync` is true when the caller records what already was in the clipboard (after unlock, after the service
     restarted). An entry that exists already keeps its place then.
2. `FinishCapture(t capture, ab complete) → (t entry, s outcome)`
   - `complete[i]` says whether the transfer of `wanted[i]` ended without an error. Without a complete primary
     format (`wanted[0]`) nothing is stored.
   - An empty `complete` drops the capture: the clipboard changed in the meantime.
   - `outcome`: `added`, `known` (entry existed), `empty`, `too-large`, `incomplete`, `dropped`. `entry` is 0 if nothing is stored.
   - Captures that are not finished within 60 seconds are dropped.

## Reading

- `List(s query, s filter, u offset, u limit) → (u total, t revision, a(tsssbxtuubb) items)`
  - `filter`: `all`, `pinned`, `text` (every kind of text except links), `links`, `images`, `files`. `limit` is at most 200.
  - Search ignores case and diacritics. Every word of `query` has to match.
  - Item: id, kind (`text`, `code`, `command`, `address`, `email`, `link`, `color`, `files`, `image`), preview
    (one line), app id, pinned, last use (ms since 1970), size in bytes, width and height (pixels of an image; otherwise
    0 and the number of lines or files, 0 = unknown), rich (has HTML), current (is what
    the clipboard holds now).
- `Tiles(at ids, u width, u height) → a(tay)`: RGBA pixels (`width * height * 4` bytes) of image entries, cut to fill
  the tile. Entries without a picture are left out. At most 32 ids, sides at most 1024.
- `Picture(t id, u max_width, u max_height) → (u width, u height, ay rgba)`: the whole image fitted into the box.
- `Text(t id, u max_chars) → (s text, b complete)`: text of an entry for the preview.
- `Open(t id, b rich, b use) → (s mimetype, t size, h content)`: sealed, readable descriptor with the content. `rich`
  asks for HTML when there is any. `use` marks the entry as the current clipboard content and as just used.

## Viewing

For the picture viewer. The service writes pixels into one shared memory file and the shell maps it once, so that no
megabytes travel over the bus or wait for a garbage collector.

- `BeginView() → (t view, t size, h pixels)`: `pixels` is a memory file of `size` bytes (64 MiB, takes up only what is
  written). There is one viewer: a new view ends the one before.
- `ViewPicture(t view, t id, (uuuu) area, (uu) max) → (u full_width, u full_height, u part_width, u part_height)`:
  writes the rectangle `area` (x, y, width, height) of the picture to the start of the file, scaled down (never up) to
  fit into `max`: `part_height` rows of `part_width` RGBA pixels, premultiplied with their alpha, no padding. A
  width or height of 0 means the whole picture, a rectangle that sticks out is cut, a side of `max` is at most 4096.
  Requests are answered in their order, and each one overwrites the pixels of the one before.
- `EndView(t view)`: gives the memory back at once, also where it is still mapped. A view ends by itself after 10
  minutes without a request.

## Changing

- `SetPinned(at ids, b pinned)`
- `Delete(at ids) → (u deleted, b current)`: `current` is true when the clipboard still holds one of them. Deleted
  entries can be restored for 15 seconds, then their data is wiped.
- `Clear(b pinned_too) → (u deleted, b current)`: same, for the whole history.
- `Undo() → u`: restores what the last `Delete` or `Clear` removed. Call it again for the one before.
- `Configure(a{sv} config)`: `max-entries` u, `max-total-bytes` t, `max-item-bytes` t, `expire-days` u,
  `pinned-first` b, `move-to-top` b, `images` b, `rich-text` b, `excluded-apps` as. Missing keys keep their value.
  The service remembers the result.
- `ImportClipboardIndicator(s directory) → (u added, u skipped)`: `directory` empty means the default
  cache directory of that extension. Running it again adds nothing twice, and does not bring back what the user
  deleted here.

## State

- `Status() → a{sv}`: `version` s, `revision` t, `entries` u, `pinned` u, `bytes` t, `health` s, `path` s.
  - `health`: `ok`; `memory` (the disk is full or not writable: new entries are kept in memory and saved as soon as
    it works again); `recovered` (the database was damaged and rebuilt since the service started).
- Signal `Changed(t revision, s health)`: the list changed. Never carries clipboard content.

## Errors

`org.freedesktop.DBus.Error.InvalidArgs` for bad arguments (also a view that has ended), `...FileNotFound` when an entry or its content is gone,
`...Failed` for everything else.
