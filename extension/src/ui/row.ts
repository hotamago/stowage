import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import type {Item, Kind} from '../lib/item.ts';
import {formatAge, formatSize, highlight} from '../lib/text.ts';

export interface RowActions {
    query(): string;
    /** Picture for an image entry, if it is loaded. */
    tile(id: number): Clutter.Content | null;
    hover(index: number): void;
    activate(item: Item, rich: boolean): void;
    pin(item: Item): void;
    remove(item: Item): void;
    details(item: Item): void;
}

export const KIND_ICON: Record<Kind, string> = {
    text: 'text-x-generic-symbolic',
    link: 'web-browser-symbolic',
    color: 'color-select-symbolic',
    files: 'folder-symbolic',
    image: 'image-x-generic-symbolic',
};

export function kindName(kind: Kind): string {
    return {text: _('Text'), link: _('Link'), color: _('Color'), files: _('Files'), image: _('Image')}[kind];
}

/** What the entry is from, how old and how large it is. */
export function describe(item: Item): string {
    const app = item.app && Shell.AppSystem.get_default().lookup_app(item.app)?.get_name();
    return [app, formatAge(item.used, Date.now(), _), item.size >= 1000 || item.kind === 'image' ? formatSize(item.size) : '']
        .filter(Boolean).join('  ·  ');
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
    private pin!: St.Button;
    private buttons!: St.BoxLayout;
    private shown = '';

    static create(actions: RowActions): Row {
        const row = new Row({
            style_class: 'stowage-row',
            accessible_role: Atk.Role.LIST_ITEM,
            can_focus: false,
            track_hover: true,
        });
        row.callbacks = actions;
        row.icon = new St.Icon({style_class: 'stowage-tile-icon'});
        row.tile = new St.Bin({
            style_class: 'stowage-tile',
            child: row.icon,
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.title = new St.Label({style_class: 'stowage-title', x_expand: true});
        row.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.subtitle = new St.Label({style_class: 'stowage-subtitle', x_expand: true});
        row.subtitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'stowage-text',
        });
        text.add_child(row.title);
        text.add_child(row.subtitle);
        const act = (run: (item: Item) => void) => () => {
            if (row.item)
                run(row.item);
        };
        row.pin = iconButton('view-pin-symbolic', _('Pin'), act(i => actions.pin(i)));
        row.buttons = new St.BoxLayout({style_class: 'stowage-row-buttons', y_align: Clutter.ActorAlign.CENTER});
        row.buttons.add_child(iconButton('view-more-horizontal-symbolic', _('Details'), act(i => actions.details(i))));
        row.buttons.add_child(iconButton('user-trash-symbolic', _('Delete'), act(i => actions.remove(i))));
        const box = new St.BoxLayout({x_expand: true, style_class: 'stowage-row-box'});
        [row.tile, text, row.buttons, row.pin].forEach(child => box.add_child(child));
        row.set_child(box);
        row.connect('clicked', () => {
            const shift = (global.get_pointer()[2] & Clutter.ModifierType.SHIFT_MASK) !== 0;
            act(i => actions.activate(i, shift))();
        });
        row.connect('notify::hover', () => {
            if (row.hover && row.item)
                actions.hover(row.index);
        });
        return row;
    }

    bind(index: number, item: Item | undefined, selected: boolean): void {
        this.index = index;
        this.item = item;
        const query = item ? this.callbacks.query() : '';
        const key = item ? `${item.id} ${item.used} ${item.pinned} ${item.current} ${item.app} ${item.preview} ${query}` : '';
        if (key !== this.shown || !item) {
            this.shown = key;
            this.fill(item, query);
        }
        this[selected && item ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('selected');
        this.buttons.opacity = selected ? 255 : 0;
        this.buttons.reactive = selected;
        this.pin.opacity = selected || item?.pinned ? 255 : 0;
        this.paintTile();
    }

    private fill(item: Item | undefined, query: string): void {
        if (item)
            this.title.clutter_text.set_markup(highlight(item.preview, query));
        else
            this.title.text = '';
        this.subtitle.text = item ? describe(item) : '';
        this.accessible_name = item ? `${kindName(item.kind)}: ${item.preview}` : '';
        this.pin[item?.pinned ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked');
        this.pin.accessible_name = item?.pinned ? _('Unpin') : _('Pin');
        this[item?.current ? 'add_style_class_name' : 'remove_style_class_name']('stowage-current');
        const lines = item?.kind === 'text' ? 2 : 1;
        this.title.clutter_text.line_wrap = lines > 1;
        this.title.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this.icon.icon_name = item ? KIND_ICON[item.kind] : '';
        // The value was validated by the service; it is the preview of a color entry.
        const color = item?.kind === 'color' ? parseColor(item.preview) : null;
        this.tile.style = color ? `background-color: ${color};` : null;
        this.icon.visible = !color;
    }

    paintTile(): void {
        const picture = this.item?.kind === 'image' ? this.callbacks.tile(this.item.id) : null;
        this.tile.set_content(picture);
        if (this.item && this.item.kind !== 'color')
            this.icon.visible = !picture;
    }
}

function parseColor(text: string): string | null {
    const [ok, color] = Cogl.Color.from_string(text);
    return ok ? `rgba(${color.red}, ${color.green}, ${color.blue}, ${(color.alpha / 255).toFixed(3)})` : null;
}
