import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import type {Item} from '../lib/item.ts';
import type {ServiceClient} from '../service/client.ts';
import {pictureContent} from './picture.ts';
import {describe, iconButton, kindName} from './row.ts';

const MAX_CHARS = 20_000;

/** The whole entry: scrollable text or the picture. */
export class Details extends St.BoxLayout {
    static {
        GObject.registerClass({GTypeName: 'StowageDetails'}, this);
    }

    item: Item | null = null;
    private service!: ServiceClient;
    private title!: St.Label;
    private info!: St.Label;
    private text!: St.Label;
    private picture!: St.Widget;
    private scroll!: St.ScrollView;
    private rich!: St.Button;

    static create(service: ServiceClient, back: () => void, choose: (item: Item, rich: boolean) => void): Details {
        const view = new Details({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'stowage-details',
            x_expand: true,
            y_expand: true,
            visible: false,
        });
        view.service = service;
        view.title = new St.Label({style_class: 'stowage-details-title', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        const header = new St.BoxLayout({style_class: 'stowage-details-header'});
        header.add_child(iconButton('go-previous-symbolic', _('Back'), back));
        header.add_child(view.title);
        view.text = new St.Label({style_class: 'stowage-details-text', x_expand: true, reactive: true});
        view.text.clutter_text.line_wrap = true;
        view.text.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        view.text.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        view.picture = new St.Widget({x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER, y_expand: true});
        const body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        body.add_child(view.text);
        body.add_child(view.picture);
        view.scroll = new St.ScrollView({
            style_class: 'stowage-details-body',
            hscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            child: body,
        });
        view.info = new St.Label({style_class: 'stowage-subtitle', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const button = (label: string, rich: boolean) => {
            const b = new St.Button({label, style_class: 'button stowage-button'});
            b.connect('clicked', () => view.item && choose(view.item, rich));
            return b;
        };
        view.rich = button(_('With formatting'), true);
        const footer = new St.BoxLayout({style_class: 'stowage-details-footer'});
        [view.info, view.rich, button(_('Use'), false)].forEach(child => footer.add_child(child));
        [header, view.scroll, footer].forEach(child => view.add_child(child));
        return view;
    }

    async open(item: Item, maxWidth: number, maxHeight: number): Promise<void> {
        this.close();
        this.item = item;
        this.title.text = kindName(item.kind);
        this.info.text = describe(item);
        this.rich.visible = item.rich;
        this.text.visible = item.kind !== 'image';
        this.picture.visible = item.kind === 'image';
        this.scroll.vadjustment.value = 0;
        this.show();
        if (item.kind === 'image') {
            const scale = Math.ceil(global.display.get_monitor_scale(global.display.get_current_monitor()));
            const {width, height, rgba} = await this.service.picture(item.id, maxWidth * scale, maxHeight * scale);
            if (this.item !== item)
                return;
            const fit = Math.min(1, maxWidth / width, maxHeight / height);
            this.picture.set_size(Math.round(width * fit), Math.round(height * fit));
            this.picture.set_content(pictureContent(rgba, width, height));
        } else {
            const {text, complete} = await this.service.text(item.id, MAX_CHARS);
            if (this.item === item)
                this.text.text = complete ? text : `${text}…`;
        }
    }

    scrollBy(pages: number): void {
        const {vadjustment} = this.scroll;
        vadjustment.value += pages * vadjustment.page_size;
    }

    close(): void {
        this.item = null;
        this.hide();
        this.text.text = '';
        this.picture.set_content(null as unknown as Clutter.Content);
    }
}
