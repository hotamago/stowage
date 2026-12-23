import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {gettext as _, ngettext} from 'resource:///org/gnome/shell/extensions/extension.js';

import type {Item} from '../lib/item.ts';
import {facts, kindName, rowAge, title} from '../lib/present.ts';
import {fileIcon, ownIcon} from './icons.ts';

export interface RowActions {
    query(): string;
    /** Picture for an image entry, if it is loaded. */
    tile(id: number): Clutter.Content | null;
    hover(index: number): void;
    activate(item: Item, rich: boolean): void;
    pin(item: Item): void;
    remove(item: Item): void;
}

/** Where a row stands. */
export interface Place {
    index: number;
    selected: boolean;
    /** The number key that pastes it, 0 for none. */
    digit: number;
    above: Item | undefined;
}

/** How much of it and from where, after `first`. */
export function describe(item: Item, ...first: string[]): string {
    const app = item.app && Shell.AppSystem.get_default().lookup_app(item.app)?.get_name();
    return [...first, ...facts(item, GLib.get_home_dir(), ngettext), app].filter(Boolean).join('  ·  ');
}

export function iconButton(icon: string, name: string, onClick: () => void): St.Button {
    const button = new St.Button({
        style_class: 'stowage-icon-button',
        child: new St.Icon({icon_name: icon, style_class: 'popup-menu-icon'}),
        accessible_name: name,
        y_align: Clutter.ActorAlign.CENTER,
    });
    button.connect('clicked', onClick);
    return button;
}

/** One line of the list. Row actors are reused: bind() fills them with another entry. */
export class Row extends St.Button {
    static {
        GObject.registerClass({GTypeName: 'StowageRow'}, this);
    }

    item: Item | undefined;
    private index = 0;
    private callbacks!: RowActions;
    private tile!: St.Bin;
    private icon!: St.Icon;
    private title!: St.Label;
    private subtitle!: St.Label;
    private age!: St.Label;
    private digit!: St.Label;
    private pin!: St.Button;
    private trash!: St.Button;
    private shown = '';

    static create(actions: RowActions): Row {
        const row = new Row({
            style_class: 'stowage-row',
            accessible_role: Atk.Role.LIST_ITEM,
            can_focus: false,
            track_hover: true,
        });
        const {CENTER} = Clutter.ActorAlign;
        row.callbacks = actions;
        row.icon = new St.Icon({style_class: 'stowage-tile-icon'});
        row.tile = new St.Bin({style_class: 'stowage-tile', child: row.icon, y_align: CENTER});
        row.title = new St.Label({style_class: 'stowage-title', x_expand: true});
        row.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.subtitle = new St.Label({style_class: 'stowage-subtitle', x_expand: true});
        row.subtitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: CENTER,
            style_class: 'stowage-text',
        });
        text.add_child(row.title);
        text.add_child(row.subtitle);
        const act = (run: (item: Item) => void) => () => {
            if (row.item)
                run(row.item);
        };
        row.age = new St.Label({style_class: 'stowage-age', y_align: CENTER});
        row.trash = iconButton('user-trash-symbolic', _('Delete'), act(i => actions.remove(i)));
        row.pin = iconButton('view-pin-symbolic', _('Pin'), act(i => actions.pin(i)));
        row.digit = new St.Label({style_class: 'stowage-digit', y_align: CENTER});
        const box = new St.BoxLayout({x_expand: true, y_expand: true, style_class: 'stowage-row-box'});
        const side = new St.BoxLayout({y_align: CENTER});
        [row.age, row.trash, row.pin].forEach(child => side.add_child(child));
        [row.tile, text, side, row.digit].forEach(child => box.add_child(child));
        row.set_child(box);
        row.connect('clicked', () => {
            const shift = (global.get_pointer()[2] & Clutter.ModifierType.SHIFT_MASK) !== 0;
            act(i => actions.activate(i, shift))();
        });
        // Not `hover`: rows also move under a resting pointer while the keyboard scrolls.
        row.connect('motion-event', () => {
            if (row.item)
                actions.hover(row.index);
            return Clutter.EVENT_PROPAGATE;
        });
        return row;
    }

    bind(item: Item | undefined, {index, selected, digit, above}: Place): void {
        this.index = index;
        this.item = item;
        const query = item ? this.callbacks.query() : '';
        const key = item ? `${item.id} ${item.used} ${item.pinned} ${item.current} ${item.app} ${item.preview} ${query}` : '';
        if (key !== this.shown || !item) {
            this.shown = key;
            this.fill(item, query);
        }
        this[selected && item ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('selected');
        this.age.text = item ? rowAge(item, above, Date.now(), _) : '';
        this.age.visible = !selected && this.age.text !== '';
        this.trash.visible = selected;
        this.pin.visible = selected || (item?.pinned ?? false);
        this.digit.text = item && digit ? String(digit) : '';
        this.digit.opacity = this.digit.text ? 255 : 0;
        this.paintTile();
    }

    private fill(item: Item | undefined, query: string): void {
        if (item)
            this.title.clutter_text.set_markup(title(item, query));
        else
            this.title.text = '';
        const fixed = item?.kind === 'code' || item?.kind === 'command' || item?.kind === 'address';
        this.title.style_class = fixed ? 'stowage-title stowage-fixed' : 'stowage-title';
        this.subtitle.text = item ? describe(item, item.current ? _('In the clipboard') : '', kindName(item, _)) : '';
        this.accessible_name = item ? `${kindName(item, _)}: ${item.preview}` : '';
        this.pin[item?.pinned ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked');
        this.pin.accessible_name = item?.pinned ? _('Unpin') : _('Pin');
        dressTile(this.tile, this.icon, item);
    }

    paintTile(): void {
        const picture = this.item?.kind === 'image' ? this.callbacks.tile(this.item.id) : null;
        this.tile.set_content(picture);
        if (this.item?.kind === 'image')
            this.icon.visible = !picture;
    }
}

/** The mark that tells the kinds apart: a tinted icon, the icon of the file type, or the color itself. */
export function dressTile(tile: St.Bin, icon: St.Icon, item: Item | undefined): void {
    const color = item?.kind === 'color' ? parseColor(item.preview) : null;
    const file = item ? fileIcon(item) : null;
    // The value was validated by the service; it is the preview of a color entry.
    tile.style = color ? `background-color: rgba(${color.red}, ${color.green}, ${color.blue}, ${(color.alpha / 255).toFixed(3)});` : null;
    icon.visible = !color;
    icon.style_class = `stowage-tile-icon ${file ? 'stowage-file-icon' : item ? `stowage-kind-${item.kind}` : ''}`;
    icon.fallback_gicon = item ? ownIcon(item.kind) : null as unknown as St.Icon['fallback_gicon'];
    icon.gicon = file ?? icon.fallback_gicon;
}

export function parseColor(text: string): Cogl.Color | null {
    const [ok, color] = Cogl.Color.from_string(text.trim());
    return ok ? color : null;
}
