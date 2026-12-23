// A real terminal widget for tests/headless/run: what is typed or pasted into it goes to a file.
//   gjs terminal.js NAME DIR
imports.gi.versions.Gtk = '3.0';
imports.gi.versions.Vte = '2.91';
const {GLib, Gtk, Vte} = imports.gi;
const [name, dir] = ARGV;

// Not a known terminal: Stowage has to notice by itself.
GLib.set_prgname(`org.example.${name}`);
Gtk.init(null);
const terminal = new Vte.Terminal();
// Every terminal binds Ctrl+Shift+V like this; the widget itself does not.
terminal.connect('key-press-event', (_t, event) => {
    const [, key] = event.get_keyval();
    const [, state] = event.get_state();
    if ((state & 5) !== 5 || String.fromCharCode(key).toLowerCase() !== 'v')
        return false;
    terminal.paste_clipboard();
    return true;
});
const window = new Gtk.Window({title: name, default_width: 640, default_height: 400});
window.add(terminal);
window.show_all();
terminal.spawn_async(Vte.PtyFlags.DEFAULT, null, ['/bin/cat'], null, GLib.SpawnFlags.DEFAULT, null, -1, null, () => {});
const save = () => GLib.file_set_contents(`${dir}/${name}.txt`, terminal.get_text_format(Vte.Format.TEXT).trim());
terminal.connect('contents-changed', save);
save();
Gtk.main();
