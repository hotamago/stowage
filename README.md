# Stowage

A clipboard history for GNOME Shell 50 that stays fast, private and out of the way.
[Tiếng Việt](README.vi.md)

![The history in the dark and the light style](docs/images/history.png)

- **Everything you copy**: text, formatted text, links, colors, images and files. Copying something again moves it up
  instead of listing it twice.
- **Know it at a glance**: code, commands, addresses, links and files each have their own mark, and the selected entry is
  shown in full: the picture, the lines of code, the color.
- **Search as you type**, without accents if you like: `tieng viet` finds "Tiếng Việt".
- **Paste right away**: Enter, a click or the number of an entry pastes it into the window you came from, with the shortcut that window
  understands (terminals included).
- **Private**: contents marked by password managers are never recorded, private mode and excluded apps record nothing,
  files are readable by you only, and deleted entries are wiped from the disk.
- **Never in the way**: storage, search and pictures live in a separate service. A dead service, a full disk, a damaged
  database or a 40 MiB copy does not stop the shell, and what you copied stays in the clipboard.

## Install

Needs GNOME Shell 50 on Wayland. Take the `.deb` from the
[releases](https://github.com/hotamago/stowage/releases) or build it yourself (Rust, Node 22, gettext):

```sh
git clone https://github.com/hotamago/stowage && cd stowage
scripts/install.sh          # for your user, no root
```

Log out and in once, then:

```sh
gnome-extensions disable clipboard-indicator@tudmotu.com   # if you used it: both listen to Super+C
gnome-extensions enable stowage@hotamago.github.io
stowage import                                             # its history and pins; its files are not touched
```

`scripts/uninstall.sh` removes everything except the history, `--purge` that too.

## Keys

**Super+C** opens the history. Then just type to search. The selected entry is shown in full next to the list.

| Key | |
|---|---|
| Enter | Paste the selected entry |
| Ctrl+1 … 9 or Alt+1 … 9 | Paste the entry with that number |
| Shift+Enter | Paste with formatting |
| Up, Down, Page Up, Page Down, Ctrl+Home, Ctrl+End | Move |
| Tab, Shift+Tab | All, pinned, text, links, images, files |
| Right, Left | Go into the preview to scroll it, go back |
| Ctrl+P | Pin |
| Delete, Ctrl+Shift+Delete | Delete the entry, or all that are not pinned |
| Ctrl+Z | Undo that, step by step (15 seconds each) |
| Ctrl+Shift+P | Private mode |
| F1 | Show these keys |
| Esc | One step back: preview, search, menu |

The shortcut, the limits and everything else are in the settings (gear icon). All keys of the settings:
[docs/SETTINGS.md](docs/SETTINGS.md).

## Command line

`stowage list [words]`, `show ID`, `add`, `pin ID`, `delete ID`, `clear`, `undo`, `import`, `status`. For example
`stowage show 12 > picture.png`.

## Good to know

- An entry is put back in one format: plain text, or HTML with Shift+Enter. GNOME Shell does not let extensions offer
  several formats at once.
- If an app offers neither its content nor an answer, nothing is recorded. The clipboard itself is never changed by recording.

How it works: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Development: [AGENTS.md](AGENTS.md).
License: GPL-2.0-or-later.
