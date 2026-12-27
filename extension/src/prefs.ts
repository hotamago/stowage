/**
 * Preferences window (runs in a separate GTK4/libadwaita process, NOT in
 * gnome-shell: never import resource:///org/gnome/shell/ui/* here).
 */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences, gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {SETTINGS, type SettingKey} from './lib/settingsSpec.ts';

const BUS_NAME = 'io.github.hotamago.Stowage';
const OBJECT_PATH = '/io/github/hotamago/Stowage';
const INTERFACE = 'io.github.hotamago.Stowage1';

const STATUS_TIMEOUT_MS = 2000;
const IMPORT_TIMEOUT_MS = 120_000;

type Choice = [value: string, label: string];

interface AppChoice {
    id: string;
    name: string;
    icon: Gio.Icon | null;
}

function normalizeDesktopId(id: string): string {
    return id.toLowerCase().replace(/\.desktop$/, '');
}

/** Ids are stored in lower case, desktop files are not: look through the installed apps. */
function findApp(id: string): Gio.AppInfo | null {
    return Gio.AppInfo.get_all().find(app => normalizeDesktopId(app.get_id() ?? '') === normalizeDesktopId(id)) ?? null;
}

function iconImage(icon: Gio.Icon | null): Gtk.Image {
    if (icon)
        return new Gtk.Image({gicon: icon, pixel_size: 32});
    return new Gtk.Image({icon_name: 'application-x-executable-symbolic', pixel_size: 32});
}

function addExcludedApp(settings: Gio.Settings, rawId: string): void {
    const id = normalizeDesktopId(rawId);
    const current = settings.get_strv('excluded-apps');
    if (current.some(value => normalizeDesktopId(value) === id))
        return;
    settings.set_strv('excluded-apps', [...current, id]);
}

export default class StowagePreferences extends ExtensionPreferences {
    private readonly _cancellable = new Gio.Cancellable();
    private _signalId = 0;

    override async fillPreferencesWindow(window: Adw.PreferencesWindow): Promise<void> {
        const settings = this.getSettings();
        window.set_default_size(640, 780);
        window.set_search_enabled(true);

        window.add(this.generalPage(settings));
        window.add(this.historyPage(settings, window));
        window.add(this.privacyPage(settings));

        window.connect('close-request', () => {
            this._cancellable.cancel();
            if (this._signalId !== 0) {
                Gio.DBus.session.signal_unsubscribe(this._signalId);
                this._signalId = 0;
            }
            return false;
        });
    }

    // ----- pages -------------------------------------------------------------

    private generalPage(settings: Gio.Settings): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
        });

        const opening = new Adw.PreferencesGroup({title: _('Opening')});
        opening.add(this.shortcutRow(settings, 'toggle-menu', _('Open Clipboard History')));
        opening.add(this.comboRow(settings, 'open-position', _('Opens at'), [
            ['pointer', _('Mouse pointer')],
            ['center', _('Screen center')],
            ['panel', _('Top bar icon')],
        ]));
        opening.add(this.switchRow(settings, 'show-preview', _('Show a preview next to the list'),
            _('On small screens and when this is off, the right arrow key opens it')));
        opening.add(this.switchRow(settings, 'show-indicator', _('Show the top bar icon')));
        page.add(opening);

        const look = new Adw.PreferencesGroup({title: _('Appearance')});
        look.add(this.scaleRow(settings, 'transparency', _('Transparency'),
            _('How much of the windows behind shows through the history'), _('Solid')));
        page.add(look);

        const choosing = new Adw.PreferencesGroup({title: _('Choosing an entry')});
        choosing.add(this.switchRow(settings, 'paste-on-select', _('Paste after choosing an entry'),
            _('Presses the paste shortcut of the focused app')));
        choosing.add(this.switchRow(settings, 'move-to-top', _('Move used entries to the top')));
        choosing.add(this.switchRow(settings, 'pinned-first', _('Keep pinned entries first')));
        page.add(choosing);

        return page;
    }

    private historyPage(settings: Gio.Settings, window: Adw.PreferencesWindow): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({
            title: _('History'),
            icon_name: 'document-open-recent-symbolic',
        });

        const service = new Adw.PreferencesGroup({title: _('Service')});
        const status = new Adw.ActionRow();
        const health = new Adw.ActionRow({
            title: _('The disk is full or not writable. New entries are kept in memory only.'),
            css_classes: ['warning'],
            visible: false,
        });
        health.add_prefix(new Gtk.Image({icon_name: 'dialog-warning-symbolic'}));
        service.add(status);
        service.add(health);
        page.add(service);

        this._signalId = Gio.DBus.session.signal_subscribe(
            BUS_NAME, INTERFACE, 'Changed', OBJECT_PATH, null,
            Gio.DBusSignalFlags.NONE,
            () => {
                void this.refreshStatus(status, health);
            });
        void this.refreshStatus(status, health);

        const limits = new Adw.PreferencesGroup({title: _('Limits')});
        limits.add(this.spinRow(settings, 'max-entries', _('Maximum entries'), null, 10));
        limits.add(this.spinRow(settings, 'max-total-size', _('Total storage (MiB)'), null, 16));
        limits.add(this.spinRow(settings, 'max-item-size', _('Maximum entry size (MiB)'), null, 1));
        limits.add(this.spinRow(settings, 'expire-days', _('Expire after (days)'),
            _('0 keeps them forever'), 1));
        page.add(limits);

        const contents = new Adw.PreferencesGroup({title: _('Contents')});
        contents.add(this.switchRow(settings, 'record-images', _('Record images')));
        contents.add(this.switchRow(settings, 'record-rich-text', _('Record formatted text')));
        page.add(contents);

        const importing = new Adw.PreferencesGroup({title: _('Import')});
        const importRow = new Adw.ActionRow({title: _('Clipboard Indicator')});
        const importButton = new Gtk.Button({
            label: _('Import'),
            valign: Gtk.Align.CENTER,
        });
        importButton.connect('clicked', () => {
            void this.importFromClipboardIndicator(window, importButton);
        });
        importRow.add_suffix(importButton);
        importing.add(importRow);
        page.add(importing);

        return page;
    }

    private privacyPage(settings: Gio.Settings): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({
            title: _('Privacy'),
            icon_name: 'security-high-symbolic',
        });

        const mode = new Adw.PreferencesGroup({
            description: _('Contents marked as secret by password managers are never recorded.'),
        });
        mode.add(this.switchRow(settings, 'private-mode', _('Private mode')));
        mode.add(this.shortcutRow(settings, 'toggle-private-mode', _('Toggle Private Mode')));
        page.add(mode);

        page.add(this.excludedAppsGroup(settings));

        const advanced = new Adw.PreferencesGroup({title: _('Advanced')});
        advanced.add(this.switchRow(settings, 'debug-logging', _('Debug logging')));
        page.add(advanced);

        return page;
    }

    // ----- excluded apps -----------------------------------------------------

    private excludedAppsGroup(settings: Gio.Settings): Adw.PreferencesGroup {
        const group = new Adw.PreferencesGroup({title: _('Never record from these apps')});
        const rows: Adw.ActionRow[] = [];
        const addButton = new Gtk.Button({label: _('Add app…'), css_classes: ['flat']});
        addButton.connect('clicked', () => {
            const root = addButton.get_root() as Gtk.Window | null;
            if (root)
                this.openAppDialog(settings, root);
        });
        group.set_header_suffix(addButton);

        const rebuild = () => {
            for (const row of rows)
                group.remove(row);
            rows.length = 0;
            for (const id of settings.get_strv('excluded-apps')) {
                const row = this.excludedAppRow(settings, id);
                rows.push(row);
                group.add(row);
            }
        };
        rebuild();

        const handler = settings.connect('changed::excluded-apps', rebuild);
        group.connect('destroy', () => settings.disconnect(handler));

        return group;
    }

    private excludedAppRow(settings: Gio.Settings, rawId: string): Adw.ActionRow {
        const id = normalizeDesktopId(rawId);
        const info = findApp(id);
        const row = new Adw.ActionRow({title: info?.get_name() ?? rawId});
        row.add_prefix(iconImage(info?.get_icon() ?? null));

        const remove = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: _('Remove'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        remove.connect('clicked', () => {
            settings.set_strv('excluded-apps',
                settings.get_strv('excluded-apps').filter(value => normalizeDesktopId(value) !== id));
        });
        row.add_suffix(remove);
        return row;
    }

    private openAppDialog(settings: Gio.Settings, parent: Gtk.Window): void {
        const dialog = new Adw.Dialog();
        dialog.set_title(_('Add app'));
        dialog.set_content_width(420);
        dialog.set_content_height(560);

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 12,
            margin_bottom: 12,
            margin_start: 12,
            margin_end: 12,
        });
        const search = new Gtk.SearchEntry({placeholder_text: _('Search apps')});
        const list = new Gtk.ListBox({
            selection_mode: Gtk.SelectionMode.SINGLE,
            css_classes: ['boxed-list'],
        });
        const ids = new Map<Gtk.ListBoxRow, string>();
        const keywords = new Map<Gtk.ListBoxRow, string>();

        const choices = new Map<string, AppChoice>();
        for (const app of Gio.AppInfo.get_all()) {
            if (!app.should_show())
                continue;
            const desktopId = app.get_id();
            if (!desktopId || !desktopId.endsWith('.desktop'))
                continue;
            const id = normalizeDesktopId(desktopId);
            choices.set(id, {id, name: app.get_display_name(), icon: app.get_icon()});
        }

        const sorted = [...choices.values()].sort((a, b) => a.name.localeCompare(b.name));
        for (const choice of sorted) {
            const row = new Gtk.ListBoxRow();
            const content = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 12,
                margin_top: 8,
                margin_bottom: 8,
                margin_start: 12,
                margin_end: 12,
            });
            content.append(iconImage(choice.icon));
            content.append(new Gtk.Label({label: choice.name, xalign: 0, hexpand: true}));
            row.set_child(content);
            ids.set(row, choice.id);
            keywords.set(row, `${choice.name} ${choice.id}`.toLowerCase());
            list.append(row);
        }

        list.set_filter_func(row => {
            const query = search.get_text().trim().toLowerCase();
            return query === '' || (keywords.get(row) ?? '').includes(query);
        });
        search.connect('search-changed', () => list.invalidate_filter());
        list.connect('row-activated', (_list, row) => {
            const id = ids.get(row);
            if (id)
                addExcludedApp(settings, id);
            dialog.close();
        });

        const scrolled = new Gtk.ScrolledWindow({
            vexpand: true,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
        });
        scrolled.set_child(list);
        box.append(search);
        box.append(scrolled);
        dialog.set_child(box);
        dialog.present(parent);
        search.grab_focus();
    }

    // ----- row helpers -------------------------------------------------------

    private switchRow(settings: Gio.Settings, key: SettingKey, title: string, subtitle?: string): Adw.SwitchRow {
        const row = new Adw.SwitchRow({title, subtitle: subtitle ?? ''});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    private spinRow(settings: Gio.Settings, key: SettingKey, title: string, subtitle: string | null,
        step: number): Adw.SpinRow {
        const spec = SETTINGS[key];
        if (spec.type !== 'i')
            throw new Error(`${key} is not an integer`);
        const adjustment = new Gtk.Adjustment({
            lower: spec.min, upper: spec.max, step_increment: step, page_increment: step * 10,
        });
        const row = new Adw.SpinRow({title, subtitle: subtitle ?? '', adjustment});
        settings.bind(key, adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    /** For values that are chosen by eye: every step is applied at once. `zero` names the left end. */
    private scaleRow(settings: Gio.Settings, key: SettingKey, title: string, subtitle: string, zero: string): Adw.ActionRow {
        const spec = SETTINGS[key];
        if (spec.type !== 'i')
            throw new Error(`${key} is not an integer`);
        const adjustment = new Gtk.Adjustment({lower: spec.min, upper: spec.max, step_increment: 1, page_increment: 10});
        const scale = new Gtk.Scale({
            adjustment, digits: 0, draw_value: true, value_pos: Gtk.PositionType.LEFT, width_request: 240, valign: Gtk.Align.CENTER,
        });
        scale.set_format_value_func((_scale, value) => value === 0 ? zero : `${Math.round(value)}%`);
        settings.bind(key, adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);
        const row = new Adw.ActionRow({title, subtitle});
        row.add_suffix(scale);
        row.set_activatable_widget(scale);
        return row;
    }

    private comboRow(settings: Gio.Settings, key: SettingKey, title: string, choices: Choice[]): Adw.ComboRow {
        const model = new Gtk.StringList();
        for (const [, label] of choices)
            model.append(label);
        const row = new Adw.ComboRow({title, model});
        const sync = () => {
            const index = choices.findIndex(([value]) => value === settings.get_string(key));
            row.set_selected(Math.max(0, index));
        };
        sync();
        const id = settings.connect(`changed::${key}`, sync);
        row.connect('destroy', () => settings.disconnect(id));
        row.connect('notify::selected', () => {
            const choice = choices[row.get_selected()];
            if (choice && settings.get_string(key) !== choice[0])
                settings.set_string(key, choice[0]);
        });
        return row;
    }

    private shortcutRow(settings: Gio.Settings, key: SettingKey, title: string): Adw.ActionRow {
        const row = new Adw.ActionRow({title, activatable: true});
        const label = new Gtk.ShortcutLabel({disabled_text: _('Disabled'), valign: Gtk.Align.CENTER});
        const sync = () => {
            label.set_accelerator(settings.get_strv(key)[0] ?? '');
        };
        sync();
        const id = settings.connect(`changed::${key}`, sync);
        row.connect('destroy', () => settings.disconnect(id));
        row.add_suffix(label);
        row.connect('activated', () => this.captureShortcut(settings, key, row));
        return row;
    }

    private captureShortcut(settings: Gio.Settings, key: SettingKey, row: Adw.ActionRow): void {
        const root = row.get_root() as Gtk.Window | null;
        if (!root)
            return;

        const dialog = new Adw.Dialog();
        dialog.set_title(_('Press the new shortcut'));
        dialog.set_content_width(380);
        dialog.set_content_height(150);

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_top: 24,
            margin_bottom: 24,
            margin_start: 24,
            margin_end: 24,
            focusable: true,
        });
        box.append(new Gtk.Label({
            label: _('Escape cancels. BackSpace disables.'),
            wrap: true,
        }));

        const controller = new Gtk.EventControllerKey();
        controller.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
        dialog.add_controller(controller);
        dialog.set_child(box);
        dialog.set_focus(box);

        const surface = root.get_surface();
        const toplevel = surface as Gdk.Toplevel | null;
        if (toplevel)
            toplevel.inhibit_system_shortcuts(null);

        controller.connect('key-pressed', (_controller, keyval, _keycode, state) => {
            if (keyval === Gdk.KEY_Escape) {
                dialog.close();
                return true;
            }
            const mask = (state & Gtk.accelerator_get_default_mod_mask()) as Gdk.ModifierType;
            if (keyval === Gdk.KEY_BackSpace && mask === 0) {
                settings.set_strv(key, []);
                dialog.close();
                return true;
            }
            if (mask === 0 && (keyval < Gdk.KEY_F1 || keyval > Gdk.KEY_F35))
                return true;
            if (!Gtk.accelerator_valid(keyval, mask))
                return true;
            settings.set_strv(key, [Gtk.accelerator_name(keyval, mask)]);
            dialog.close();
            return true;
        });

        dialog.connect('closed', () => {
            if (toplevel)
                toplevel.restore_system_shortcuts();
        });

        dialog.present(root);
        box.grab_focus();
    }

    // ----- D-Bus -------------------------------------------------------------

    private call(method: string, parameters: GLib.Variant | null, timeoutMs: number): Promise<GLib.Variant> {
        const {promise, resolve, reject} = Promise.withResolvers<GLib.Variant>();
        Gio.DBus.session.call(
            BUS_NAME, OBJECT_PATH, INTERFACE, method, parameters, null,
            Gio.DBusCallFlags.NONE, timeoutMs, this._cancellable,
            (_connection, result) => {
                try {
                    resolve(Gio.DBus.session.call_finish(result));
                } catch (error: unknown) {
                    reject(error);
                }
            });
        return promise;
    }

    private async refreshStatus(row: Adw.ActionRow, warning: Adw.ActionRow): Promise<void> {
        if (this._cancellable.is_cancelled())
            return;
        try {
            const reply = await this.call('Status', null, STATUS_TIMEOUT_MS);
            const status = reply.get_child_value(0);
            const entries = status.lookup_value('entries', null).get_uint32();
            const pinned = status.lookup_value('pinned', null).get_uint32();
            const bytes = status.lookup_value('bytes', null).get_uint64();
            const [health] = status.lookup_value('health', null).get_string();
            row.title = _('%d entries, %d pinned, %s used')
                .replace('%d', String(entries))
                .replace('%d', String(pinned))
                .replace('%s', GLib.format_size(bytes));
            row.subtitle = '';
            warning.set_visible(health === 'memory');
        } catch {
            if (this._cancellable.is_cancelled())
                return;
            row.title = _('The stowage service is not running');
            row.subtitle = _('Install it from github.com/hotamago/stowage, then log in again');
            warning.set_visible(false);
        }
    }

    private async importFromClipboardIndicator(window: Adw.PreferencesWindow,
        button: Gtk.Button): Promise<void> {
        if (this._cancellable.is_cancelled())
            return;
        button.set_sensitive(false);
        try {
            const reply = await this.call('ImportClipboardIndicator',
                new GLib.Variant('(s)', ['']), IMPORT_TIMEOUT_MS);
            const added = reply.get_child_value(0).get_uint32();
            const skipped = reply.get_child_value(1).get_uint32();
            window.add_toast(new Adw.Toast({
                title: _('%d entries imported, %d skipped')
                    .replace('%d', String(added))
                    .replace('%d', String(skipped)),
            }));
        } catch (error: unknown) {
            if (this._cancellable.is_cancelled())
                return;
            window.add_toast(new Adw.Toast({
                title: _('Import failed: %s').replace('%s',
                    error instanceof Error ? error.message : String(error)),
            }));
        } finally {
            if (!this._cancellable.is_cancelled())
                button.set_sensitive(true);
        }
    }
}
