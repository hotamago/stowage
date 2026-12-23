// A small GTK app for tests/headless/run: a text field that writes what it
// holds to a file, and a clipboard owner that offers any formats.
//   gjs -m client.js NAME DIR
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

const [name, dir] = System.programArgs;
const read = file => GLib.file_get_contents(`${dir}/${file}`)[1];
const write = (file, text) => GLib.file_set_contents(`${dir}/${file}`, text);

const app = new Gtk.Application({application_id: `org.example.${name}`, flags: Gio.ApplicationFlags.NON_UNIQUE});
app.connect('activate', () => {
    const view = new Gtk.TextView();
    const window = new Gtk.ApplicationWindow({application: app, title: name, child: view, default_width: 640, default_height: 400});
    view.buffer.connect('changed', () => write(`${name}.txt`, view.buffer.text));
    const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    keys.connect('key-pressed', (_c, key) => {
        const clipboard = window.get_clipboard();
        if (key === Gdk.KEY_F5) {
            // Offer what copy.json describes: {"parts": [[mime, file], …], "quit": bool}
            const {parts, quit} = JSON.parse(new TextDecoder().decode(read('copy.json')));
            clipboard.set_content(Gdk.ContentProvider.new_union(parts.map(([mime, file]) =>
                Gdk.ContentProvider.new_for_bytes(mime, new GLib.Bytes(read(file))))));
            if (quit)
                GLib.timeout_add(0, 60, () => app.quit());
        } else if (key === Gdk.KEY_F6) {
            // Report what the clipboard offers.
            write(`${name}.formats`, clipboard.formats.get_mime_types()?.join('\n') ?? '');
        } else if (key === Gdk.KEY_F7) {
            view.buffer.text = '';
        } else {
            return false;
        }
        return true;
    });
    window.add_controller(keys);
    window.present();
    write(`${name}.txt`, '');
});
app.run([]);
