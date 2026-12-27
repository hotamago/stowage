import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import type {Item} from '../lib/item.ts';
import {bodyMarkup, bodyStyle, colorForms, kindName} from '../lib/present.ts';
import {formatAge} from '../lib/text.ts';
import type {ServiceClient} from '../service/client.ts';
import {density, pictureContent} from './picture.ts';
import {describe, dressTile, parseColor} from './row.ts';

const MAX_CHARS = 8000;

export interface DetailsActions {
    choose(item: Item, rich: boolean): void;
    /** Choosing pastes, not just copies. */
    pastes(): boolean;
    /** Show the picture on the whole monitor. */
    view(item: Item): void;
}

/** One entry as large as it fits: the picture, the text, the color. Or the list of shortcuts. */
export class Details extends St.BoxLayout {
    static {
        GObject.registerClass({GTypeName: 'StowageDetails'}, this);
    }

    item: Item | null = null;
    private service!: ServiceClient;
    private callbacks!: DetailsActions;
    private header!: St.BoxLayout;
    private tile!: St.Bin;
    private icon!: St.Icon;
    private title!: St.Label;
    private info!: St.Label;
    private text!: St.Label;
    private picture!: St.Button;
    private keys!: St.BoxLayout;
    private scroll!: St.ScrollView;
    private footer!: St.BoxLayout;
    private use!: St.Label;
    private rich!: St.Label;
    /** Counts the requests: only the answer to the last one is shown. */
    private asked = 0;

    static create(service: ServiceClient, callbacks: DetailsActions): Details {
        const {CENTER} = Clutter.ActorAlign;
        const {VERTICAL} = Clutter.Orientation;
        const view = new Details({orientation: VERTICAL, style_class: 'stowage-details', reactive: true, can_focus: true, visible: false});
        view.service = service;
        view.callbacks = callbacks;
        view.icon = new St.Icon();
        view.tile = new St.Bin({style_class: 'stowage-tile', child: view.icon, y_align: CENTER});
        view.title = new St.Label({style_class: 'stowage-details-title', x_expand: true});
        view.info = new St.Label({style_class: 'stowage-subtitle', x_expand: true});
        view.info.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const names = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_align: CENTER, style_class: 'stowage-text'});
        names.add_child(view.title);
        names.add_child(view.info);
        view.header = new St.BoxLayout({style_class: 'stowage-details-header'});
        view.header.add_child(view.tile);
        view.header.add_child(names);

        view.text = new St.Label({x_expand: true});
        view.text.clutter_text.line_wrap = true;
        view.text.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        view.text.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        view.picture = new St.Button({x_expand: true, y_expand: true, x_align: CENTER, y_align: CENTER, track_hover: true});
        const mark = new St.Icon({
            icon_name: 'zoom-in-symbolic', style_class: 'stowage-picture-mark', visible: false,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.END, x_expand: true, y_expand: true,
        });
        view.picture.set_child(mark);
        view.picture.connect('notify::hover', () => {
            const {hover, width, height} = view.picture;
            // It would cover a small picture.
            mark.visible = hover && Math.min(width, height) >= 96;
        });
        view.picture.connect('clicked', () => view.item && callbacks.view(view.item));
        view.keys = new St.BoxLayout({orientation: VERTICAL, x_expand: true, style_class: 'stowage-keys', visible: false});
        const body = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_expand: true});
        [view.picture, view.text, view.keys].forEach(child => body.add_child(child));
        view.scroll = new St.ScrollView({
            style_class: 'stowage-details-body',
            hscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            child: body,
        });

        view.footer = new St.BoxLayout({style_class: 'stowage-details-footer'});
        const button = (key: string, rich: boolean) => {
            const label = new St.Label({y_align: CENTER, x_expand: true});
            const child = new St.BoxLayout({x_expand: true});
            child.add_child(label);
            child.add_child(new St.Label({text: key, style_class: 'stowage-button-key', y_align: CENTER}));
            const b = new St.Button({style_class: 'button stowage-button', x_expand: true, child, label_actor: label});
            b.connect('clicked', () => view.item && callbacks.choose(view.item, rich));
            view.footer.add_child(b);
            return label;
        };
        view.use = button('Enter', false);
        view.rich = button('Shift+Enter', true);
        [view.header, view.scroll, view.footer].forEach(child => view.add_child(child));
        return view;
    }

    /** True when this entry is on show already. Then no other one takes its place. */
    holds(item: Item): boolean {
        if (this.item?.id !== item.id)
            return false;
        this.asked++;
        return true;
    }

    /** The old content stays until the new one is here: no flicker. Sizes in physical pixels. */
    async open(item: Item, maxWidth: number, maxHeight: number): Promise<void> {
        const asked = ++this.asked;
        if (item.kind === 'image') {
            const scale = Math.ceil(density());
            const {width, height, rgba} = await this.service.picture(item.id, maxWidth * scale, maxHeight * scale);
            if (this.asked !== asked)
                return;
            this.head(item);
            const fit = Math.min(1 / scale, maxWidth / width, maxHeight / height);
            this.picture.set_size(Math.round(width * fit), Math.round(height * fit));
            this.picture.set_content(pictureContent(rgba, width, height));
            this.picture.style_class = 'stowage-picture';
            this.offer(true);
            this.picture.y_expand = true;
            this.picture.show();
            return;
        }
        const {text, complete} = await this.service.text(item.id, MAX_CHARS);
        if (this.asked !== asked)
            return;
        this.head(item);
        const color = item.kind === 'color' ? parseColor(text) : null;
        if (color) {
            this.picture.set_size(maxWidth, Math.round(maxHeight / 3));
            this.picture.style = this.tile.style;
            this.picture.style_class = 'stowage-swatch';
            this.offer(false);
            this.picture.y_expand = false;
            this.picture.show();
        }
        const shown = color ? colorForms(color.red, color.green, color.blue, color.alpha).join('\n')
            : complete ? text : `${text}…`;
        this.text.style_class = `stowage-details-text${bodyStyle(item, color ? '' : shown)}`;
        this.text.clutter_text.set_markup(bodyMarkup(item, shown, GLib.get_home_dir()));
        this.text.show();
    }

    /** Whether a click enlarges it: a picture, not the swatch of a color. */
    private offer(on: boolean): void {
        this.picture.reactive = on;
        this.picture.cursor_type = on ? Clutter.CursorType.POINTER : Clutter.CursorType.INHERIT;
        this.picture.accessible_name = on ? _('View the picture') : '';
    }

    private head(item: Item): void {
        this.empty();
        this.item = item;
        dressTile(this.tile, this.icon, item);
        this.title.text = kindName(item, _);
        this.info.text = describe(item, formatAge(item.used, Date.now(), _));
        this.use.text = this.callbacks.pastes() ? _('Paste') : _('Copy');
        this.rich.text = _('Formatted');
        this.rich.get_parent()!.get_parent()!.visible = item.rich;
        this.header.show();
        this.footer.show();
    }

    /** What the keys do, instead of an entry. */
    showKeys(rows: [keys: string, what: string][]): void {
        this.asked++;
        this.empty();
        for (const [keys, what] of rows) {
            const line = new St.BoxLayout({style_class: 'stowage-key-row'});
            line.add_child(new St.Label({text: what, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'stowage-title'}));
            line.add_child(new St.Label({text: keys, y_align: Clutter.ActorAlign.CENTER, style_class: 'stowage-key'}));
            this.keys.add_child(line);
        }
        this.keys.show();
    }

    scrollBy(pages: number): void {
        const {vadjustment} = this.scroll;
        vadjustment.value += pages * vadjustment.page_size;
    }

    /** Nothing in it, but it keeps its place. */
    empty(): void {
        this.item = null;
        this.header.hide();
        this.footer.hide();
        this.keys.hide();
        this.keys.destroy_all_children();
        this.text.hide();
        this.text.text = '';
        this.picture.hide();
        this.picture.style = null;
        this.picture.set_content(null as unknown as Clutter.Content);
        this.scroll.vadjustment.value = 0;
    }

    close(): void {
        this.asked++;
        this.empty();
        this.hide();
    }
}
