# How Stowage works

Two parts, one contract ([DBUS.md](DBUS.md)):

- **The extension** (`extension/`, TypeScript) runs inside gnome-shell because only the shell can read and set the
  clipboard on GNOME: mutter has no clipboard protocol for other programs. It does nothing else but watch, draw and paste.
- **The service** (`crates/`, Rust) stores, searches, scales pictures and enforces limits. D-Bus starts it on demand,
  systemd restarts it when it crashes or hangs.

## From copy to paste

1. The clipboard changes. The extension sends the list of offered formats and the focused app (`BeginCapture`).
2. The service decides what is worth reading and answers with one pipe per format. Nothing is read from an app that marked
   its content as secret.
3. mutter writes from the app straight into the pipe. No clipboard byte ever becomes a JavaScript object.
4. The service classifies, removes duplicates by hash and stores. Up to 64 KiB go into SQLite, more into a file named by
   its hash.
5. Choosing an entry returns a sealed memory file. The extension maps it and makes it the clipboard, waits for the
   window to get its focus back and the modifier keys to be released, and presses that window's paste shortcut.

The menu asks for 40 entries at a time and has about ten row actors, however long the history is. When it closes, it
forgets everything it showed. The preview asks for the first 8000 characters or a picture of the right size once the
selection rests on an entry; answers that come too late are dropped.

The viewer shows one picture on the whole monitor. It has two textures: the whole picture as large as the monitor shows it,
and, once it is zoomed, the visible part (and some more around it) with every pixel. Zooming and moving only change the
transformation of an actor, so they never wait; the missing pixels are asked for when the movement rests. The service keeps
the decoded picture for a while and writes what is asked for into one piece of shared memory that both sides have
mapped. A JavaScript object that holds megabytes would stay until the garbage collector comes by, which knows nothing of its
size; this way there is none. Closing the viewer gives the memory and the textures back at once.

The menu paints its own background (`ui/surface.ts`). Its text colors are chosen for that color, and the theme's cannot be relied
on: Blur my Shell takes the background away from every menu, which leaves white text on whatever window is behind.
The default is solid; a test checks that all text stays readable over any color up to a transparency of 8%.

The search field also counts the letters an input method still holds (Vietnamese, Japanese): they are in the layout of
the text but not in its value, and `cursor-location-changed` of the input method is the only sign that they changed.
Enter acts on `activate`, after the input method, so that letters typed just before it are not lost.

## When something goes wrong

| What | What happens |
|---|---|
| Service crashes or is killed | systemd or D-Bus starts it again; what is in the clipboard then is recorded |
| Service hangs | Every call has a timeout. The menu says so, the watchdog restarts it after 30 s |
| Service not installed | The menu says where to get it |
| Disk full or read-only | New entries stay in memory and are saved when there is room again |
| Database damaged | Set aside as `history.db.damaged-*`, whatever is readable is copied into a new one |
| App quits right after copying | mutter keeps its content, that copy is recorded |
| App offers content but never delivers | Given up after 30 s, nothing recorded |
| Clipboard changes hundreds of times per second | A few are recorded, then one per 250 ms, always including the last |
| Contents over the limit | Reading stops at the limit; the clipboard is not affected |
| Screen locks | GNOME stops the extension. Unlocking records what was copied right before |

## Privacy

- Never recorded: contents marked `x-kde-passwordManagerHint` and similar, anything in private mode, anything from excluded apps.
- When an app quits, mutter offers its last content again **without** that mark. The extension remembers what the app
  itself said and does not read the copy, also after the screen was locked.
- `~/.local/share/stowage` has mode 0700, its files 0600.
- Deleted entries can be restored for 15 seconds. Then they are overwritten (`secure_delete`) and gone from the
  write-ahead log. Deleting what is in the clipboard also empties the clipboard.
- Content never appears in a log. Its systemd unit allows the service local sockets only.

## No leaks

GNOME disables extensions at every screen lock, so anything left behind adds up.

- Signals, timers and actors belong to a `Scope` that releases them in `disable()`.
- The panel links itself to every indicator's menu with `connectObject()` and never undoes that, which keeps the menu
  alive. `ui/indicator.ts` cuts that link.
- File descriptors are taken out of `Gio.UnixFDList` at once. A copy left in the list stays open until the next garbage
  collection, and the reader of that pipe waits as long.
