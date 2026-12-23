# T02: preferences window (TypeScript, GTK4/libadwaita)

Create `extension/src/prefs.ts`. Edit no other file. You cannot run commands: re-read your code carefully.

Read first: `extension/src/lib/settingsSpec.ts` (every key, its type and range), `docs/DBUS.md`, and as the model for
style, row helpers and typing `/home/hotamago/work/personal/project/harbor-dock/src/prefs.ts`. Strict TypeScript,
relative imports end in `.ts`, no enums/namespaces/parameter properties, every visible string in `_()`.
Import the base class and gettext exactly like the model file. This is a separate GTK process: never import
`resource:///org/gnome/shell/ui/*`. No synchronous D-Bus calls and no synchronous subprocess.

Default export `StowagePreferences extends ExtensionPreferences`, window 640x760 with search enabled, pages:

1. **General** (`preferences-system-symbolic`)
   - Group "Opening": shortcut row for `toggle-menu`; combo `open-position` (Mouse pointer / Screen center / Top bar icon);
     switch `show-indicator`.
   - Group "Choosing an entry": switches `paste-on-select` (subtitle: "Terminals get Ctrl+Shift+V, other apps Ctrl+V"),
     `move-to-top`, `pinned-first`.
2. **History** (`document-open-recent-symbolic`)
   - Group "Service": one row with the result of `Status()`: "%d entries, %d pinned, %s used" (use
     `GLib.format_size`), or when the call fails "The stowage service is not running" with the subtitle
     "Install it from github.com/hotamago/stowage, then log in again". `health` = `memory` shows the warning "The disk is full or not
     writable. New entries are kept in memory only." Refresh when the signal `Changed` arrives and once at start.
   - Group "Limits": spin rows `max-entries`, `max-total-size`, `max-item-size`, `expire-days` (subtitle "0 keeps them forever").
   - Group "Contents": switches `record-images`, `record-rich-text`, `confirm-clear`.
   - Group "Import": row "Clipboard Indicator" with a button "Import" that calls `ImportClipboardIndicator('')` (timeout
     120 s), disables itself while running and shows an `Adw.Toast` with "%d entries imported, %d skipped" or the error.
3. **Privacy** (`security-high-symbolic`)
   - Switch `private-mode`, shortcut row for `toggle-private-mode`.
   - Group "Never record from these apps" for `excluded-apps`: one row per id (app name and icon from
     `Gio.DesktopAppInfo` when installed, else the id) with a remove button, and an "Add app…" button that opens an
     `Adw.Dialog` with a searchable list of installed apps (`Gio.AppInfo.get_all()` with `should_show()`, sorted by name).
     Store the desktop id in lower case without `.desktop`.
   - Group with a text row: "Contents marked as secret by password managers are never recorded."
   - Group "Advanced": switch `debug-logging`.

Shortcut row: `Adw.ActionRow` with a `Gtk.ShortcutLabel` (`disabled_text` "Disabled"). Activating it opens an `Adw.Dialog`
"Press the new shortcut", captures with `Gtk.EventControllerKey` in the capture phase: Escape closes, BackSpace alone
disables (empty array), otherwise drop lock modifiers (`Gtk.accelerator_get_default_mod_mask()`), require a modifier
unless it is a function key, check `Gtk.accelerator_valid`, store `[Gtk.accelerator_name(keyval, mask)]`. Inhibit system
shortcuts while the dialog is open (`(window.get_surface() as Gdk.Toplevel).inhibit_system_shortcuts(null)`, restore on close).

D-Bus: `Gio.DBus.session.call(...)` with callbacks wrapped in a small promise helper; bus name, path and interface from
`docs/DBUS.md`. Cancel pending calls and unsubscribe from the signal on the window's `close-request`.

## Report
