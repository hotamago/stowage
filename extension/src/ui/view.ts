import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {gettext as _, ngettext} from 'resource:///org/gnome/shell/extensions/extension.js';

import {reportError} from '../core/guard.ts';
import type {Scope} from '../core/scope.ts';
import {FILTERS, type Filter, type Item} from '../lib/item.ts';
import {Pager} from '../lib/pager.ts';
import {ServiceError, type ServiceClient} from '../service/client.ts';
import {Details} from './details.ts';
import {HistoryList} from './list.ts';
import {pictureContent, TileCache} from './picture.ts';
import {iconButton} from './row.ts';

/** Logical pixels. The stylesheet has the rest. */
const WIDTH = 420;
const LIST_HEIGHT = 432;
const ROW_HEIGHT = 54;
const TILE = 38;

export interface ViewActions {
    choose(item: Item, rich: boolean): void;
    /** The clipboard holds something the user just deleted. */
    clearClipboard(): void;
    settings(): void;
    setPrivate(on: boolean): void;
    isPrivate(): boolean;
    confirmClear(): boolean;
}

/** What the menu contains: search, filters, the list, the status line. */
export class HistoryView extends St.BoxLayout {
    static {
        GObject.registerClass({GTypeName: 'StowageHistoryView'}, this);
    }

    private scope!: Scope;
    private service!: ServiceClient;
    private callbacks!: ViewActions;
    private entry!: St.Entry;
    private chips!: Map<Filter, St.Button>;
    private list!: HistoryList;
    private details!: Details;
    private main!: St.BoxLayout;
    private empty!: St.BoxLayout;
    private emptyIcon!: St.Icon;
    private emptyText!: St.Label;
    private status!: St.Label;
    private statusButtons!: [no: St.Button, yes: St.Button];
    private privateButton!: St.Button;
    private pager!: Pager<Item>;
    private readonly tiles = new TileCache();
    private filter: Filter = 'all';
    private active = false;
    /** Entry to keep selected when the list changes under it. */
    private keepId = 0;
    private noticeId = 0;
    private notice: 'none' | 'undo' | 'clear' = 'none';
    private failure: ServiceError | null = null;

    static create(parent: Scope, service: ServiceClient, callbacks: ViewActions): HistoryView {
        const view = new HistoryView({orientation: Clutter.Orientation.VERTICAL, style_class: 'stowage-view'});
        view.scope = parent.child('view');
        view.service = service;
        view.callbacks = callbacks;
        view.pager = new Pager<Item>(error => view.loaded(error));
        view.build();
        return view;
    }

    private get query(): string {
        return this.entry.text.trim();
    }

    // ----- construction -------------------------------------------------------

    private build(): void {
        this.entry = new St.Entry({
            style_class: 'stowage-search',
            hint_text: _('Search the clipboard history'),
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'edit-find-symbolic', style_class: 'stowage-search-icon'}),
        });
        this.scope.connect(this.entry.clutter_text, 'text-changed', () => this.search());
        this.scope.connect(this.entry.clutter_text, 'key-press-event',
            (_a: Clutter.Actor, event: Clutter.Event) => this.key(event), Clutter.EVENT_PROPAGATE);

        const labels: Record<Filter, string> = {
            all: _('All'), pinned: _('Pinned'), text: _('Text'), links: _('Links'), images: _('Images'), files: _('Files'),
        };
        const chipBox = new St.BoxLayout({style_class: 'stowage-chips'});
        this.chips = new Map(FILTERS.map(filter => {
            const chip = new St.Button({label: labels[filter], style_class: 'stowage-chip', x_expand: true});
            this.scope.connect(chip, 'clicked', () => this.setFilter(filter));
            chipBox.add_child(chip);
            return [filter, chip];
        }));

        this.list = HistoryList.create({
            total: () => this.pager.total,
            get: index => this.pager.get(index),
            show: (first, count) => this.shown(first, count),
            actions: {
                query: () => this.query,
                tile: id => this.tiles.get(id) ?? null,
                hover: index => {
                    if (index !== this.list.selected)
                        this.select(index, false);
                },
                activate: (item, rich) => this.callbacks.choose(item, rich),
                pin: item => this.pin(item),
                remove: item => this.remove(item),
                details: item => this.openDetails(item),
            },
        });
        this.emptyIcon = new St.Icon({style_class: 'stowage-empty-icon'});
        this.emptyText = new St.Label({style_class: 'stowage-empty-text'});
        this.emptyText.clutter_text.line_wrap = true;
        this.empty = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'stowage-empty',
            x_expand: true, y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this.empty.add_child(this.emptyIcon);
        this.empty.add_child(this.emptyText);

        this.main = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        [this.entry, chipBox, this.list, this.empty].forEach(child => this.main.add_child(child));

        this.details = Details.create(this.service, () => this.closeDetails(), (item, rich) => this.callbacks.choose(item, rich));

        this.status = new St.Label({style_class: 'stowage-status', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const button = (style: string, run: () => void) => {
            const b = new St.Button({style_class: `button stowage-button ${style}`, visible: false});
            this.scope.connect(b, 'clicked', run);
            return b;
        };
        this.statusButtons = [button('', () => this.setNotice('none')), button('stowage-primary', () => this.answer())];
        this.privateButton = iconButton('view-conceal-symbolic', _('Private mode'),
            () => this.callbacks.setPrivate(!this.callbacks.isPrivate()));
        const footer = new St.BoxLayout({style_class: 'stowage-footer'});
        [
            this.status, ...this.statusButtons, this.privateButton,
            iconButton('edit-clear-all-symbolic', _('Clear history'), () => this.askClear()),
            iconButton('emblem-system-symbolic', _('Settings'), () => this.callbacks.settings()),
        ].forEach(child => footer.add_child(child));

        [this.main, this.details, footer].forEach(child => this.add_child(child));
    }

    // ----- life cycle of the menu ---------------------------------------------

    /** Right before the menu opens. */
    activate(): void {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.active = true;
        this.filter = 'all';
        this.failure = null;
        this.setNotice('none');
        this.list.setGeometry(WIDTH * scale, LIST_HEIGHT * scale, ROW_HEIGHT * scale);
        this.main.set_size(WIDTH * scale, -1);
        this.details.set_size(WIDTH * scale, -1);
        this.refresh();
        this.reload(false);
    }

    focus(): void {
        this.entry.grab_key_focus();
    }

    /** After the menu closed: no clipboard content stays in the shell. */
    deactivate(): void {
        this.active = false;
        this.entry.text = '';
        this.details.close();
        this.main.show();
        this.pager.clear();
        this.tiles.clear();
        this.list.reset();
        this.noticeId = this.scope.clear(this.noticeId);
    }

    /** Service state, private mode or the list changed. */
    refresh(): void {
        if (!this.active)
            return;
        this.privateButton[this.callbacks.isPrivate() ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked');
        for (const [filter, chip] of this.chips)
            chip[filter === this.filter ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked');
        this.showStatus();
        this.showEmpty();
    }

    changed(): void {
        if (this.active)
            this.reload(true);
    }

    // ----- data ---------------------------------------------------------------

    private reload(keep: boolean): void {
        const {query, filter} = this;
        if (keep)
            this.keepId = this.pager.get(this.list.selected)?.id ?? 0;
        else
            this.list.selected = 0;
        this.pager.reset((offset, limit) => this.service.list(query, filter, offset, limit), keep,
            keep ? this.list.selected : 0, keep ? this.list.pageRows : 1);
    }

    private loaded(error: unknown): void {
        if (!this.active)
            return;
        this.failure = error instanceof ServiceError ? error : null;
        if (error && !this.failure)
            reportError('list', error);
        if (!error && this.keepId) {
            const index = this.pager.find(i => i.id === this.keepId);
            if (index >= 0)
                this.list.selected = index;
            this.keepId = 0;
        }
        this.list.refresh();
        this.refresh();
    }

    private search(): void {
        if (this.active)
            this.reload(false);
    }

    private setFilter(filter: Filter): void {
        this.filter = filter;
        this.reload(false);
        this.refresh();
        this.focus();
    }

    private shown(first: number, count: number): void {
        this.pager.ensure(first, count);
        const missing: number[] = [];
        for (let i = first; i < first + count; i++) {
            const item = this.pager.get(i);
            if (item?.kind === 'image' && this.tiles.get(item.id) === undefined) {
                missing.push(item.id);
                this.tiles.set(item.id, null);
            }
        }
        if (missing.length)
            this.loadTiles(missing).catch((e: unknown) => this.failed('tiles', e));
    }

    private async loadTiles(ids: number[]): Promise<void> {
        const theme = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const side = Math.ceil(TILE * theme * global.display.get_monitor_scale(global.display.get_current_monitor()));
        const tiles = await this.service.tiles(ids, side, side);
        if (!this.active)
            return;
        for (const [id, rgba] of tiles) {
            this.tiles.set(id, pictureContent(rgba, side, side));
            this.list.rowFor(id)?.paintTile();
        }
    }

    private failed(what: string, error: unknown): void {
        if (error instanceof ServiceError && error.reason === 'cancelled')
            return;
        reportError(what, error);
        if (this.active && error instanceof ServiceError && error.reason === 'gone')
            this.reload(true);
    }

    // ----- texts --------------------------------------------------------------

    private showEmpty(): void {
        const none = this.pager.total === 0 && (this.pager.loaded || this.failure !== null);
        this.list.visible = !none;
        this.empty.visible = none;
        if (!none)
            return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.empty.set_height(LIST_HEIGHT * scale);
        const [icon, text] = this.failure || this.service.link === 'missing'
            ? ['dialog-warning-symbolic', this.service.link === 'missing'
                ? _('The stowage service is not installed.\nGet it from github.com/hotamago/stowage')
                : _('The stowage service does not answer.\nTrying again…')]
            : this.query
                ? ['edit-find-symbolic', _('Nothing found')]
                : this.callbacks.isPrivate()
                    ? ['view-conceal-symbolic', _('Private mode is on: nothing is recorded')]
                    : ['edit-paste-symbolic', _('What you copy appears here')];
        this.emptyIcon.icon_name = icon;
        this.emptyText.text = text;
    }

    private showStatus(): void {
        const [no, yes] = this.statusButtons;
        no.visible = this.notice === 'clear';
        yes.visible = this.notice !== 'none';
        if (this.notice === 'clear') {
            this.status.text = _('Clear everything that is not pinned?');
            no.label = _('Cancel');
            yes.label = _('Clear');
        } else if (this.notice === 'undo') {
            this.status.text = _('Deleted');
            yes.label = _('Undo');
        } else if (this.service.health === 'memory') {
            this.status.text = _('Disk full: new entries are kept in memory only');
        } else if (this.callbacks.isPrivate()) {
            this.status.text = _('Private mode');
        } else {
            const {total} = this.pager;
            this.status.text = total ? ngettext('%d entry', '%d entries', total).replace('%d', String(total)) : '';
        }
    }

    private setNotice(notice: 'none' | 'undo' | 'clear'): void {
        this.noticeId = this.scope.clear(this.noticeId);
        this.notice = notice;
        if (notice !== 'none')
            // The service restores deleted entries for 15 seconds.
            this.noticeId = this.scope.timeout(14_000, 'notice', () => this.setNotice('none'));
        this.showStatus();
    }

    // ----- actions ------------------------------------------------------------

    private select(index: number, scroll = true): void {
        this.list.select(index, scroll);
    }

    private pin(item: Item): void {
        this.service.setPinned(item.id, !item.pinned).catch((e: unknown) => this.failed('pin', e));
        this.focus();
    }

    private remove(item: Item): void {
        this.deleted(this.service.remove(item.id));
        this.focus();
    }

    private askClear(): void {
        if (this.callbacks.confirmClear() && this.notice !== 'clear')
            this.setNotice('clear');
        else
            this.deleted(this.service.clear());
        this.focus();
    }

    private deleted(done: Promise<{count: number; current: boolean}>): void {
        done.then(({count, current}) => {
            if (current)
                this.callbacks.clearClipboard();
            if (this.active)
                this.setNotice(count ? 'undo' : 'none');
        }).catch((e: unknown) => this.failed('delete', e));
    }

    /** The highlighted button of the status line. */
    private answer(): void {
        const {notice} = this;
        this.setNotice('none');
        if (notice === 'clear')
            this.deleted(this.service.clear());
        else if (notice === 'undo')
            this.service.undo().catch((e: unknown) => this.failed('undo', e));
        this.focus();
    }

    private openDetails(item: Item): void {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.details.set_height(this.main.height);
        this.main.hide();
        this.details.open(item, (WIDTH - 24) * scale, (LIST_HEIGHT - 24) * scale).catch((e: unknown) => {
            this.failed('details', e);
            this.closeDetails();
        });
        // The keys keep working: the entry is hidden, so take them here.
        this.details.can_focus = true;
        this.details.grab_key_focus();
    }

    private closeDetails(): void {
        this.details.close();
        this.main.show();
        this.focus();
    }

    // ----- keyboard -----------------------------------------------------------

    /** Escape goes back one step. False when there is nothing left but closing the menu. */
    back(): boolean {
        if (this.details.item)
            this.closeDetails();
        else if (this.notice === 'clear')
            this.setNotice('none');
        else if (this.entry.text)
            this.entry.text = '';
        else
            return false;
        return true;
    }

    override vfunc_key_press_event(event: Clutter.Event): boolean {
        const {item} = this.details;
        if (!item)
            return super.vfunc_key_press_event(event);
        switch (event.get_key_symbol()) {
        case Clutter.KEY_Left:
        case Clutter.KEY_BackSpace:
            this.closeDetails();
            break;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            this.callbacks.choose(item, (event.get_state() & Clutter.ModifierType.SHIFT_MASK) !== 0);
            break;
        case Clutter.KEY_Page_Down:
        case Clutter.KEY_Down:
            this.details.scrollBy(event.get_key_symbol() === Clutter.KEY_Down ? 0.2 : 0.9);
            break;
        case Clutter.KEY_Page_Up:
        case Clutter.KEY_Up:
            this.details.scrollBy(event.get_key_symbol() === Clutter.KEY_Up ? -0.2 : -0.9);
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
        return Clutter.EVENT_STOP;
    }

    private key(event: Clutter.Event): boolean {
        const state = event.get_state();
        const ctrl = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const shift = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const symbol = event.get_key_symbol();
        const item = this.pager.get(this.list.selected);
        const text = this.entry.clutter_text;
        const caretAtEnd = text.cursor_position === -1 || text.cursor_position === this.entry.text.length;
        const move = (by: number) => this.select(this.list.selected + by);
        const stop = (run?: (item: Item) => void) => {
            if (item)
                run?.(item);
            return Clutter.EVENT_STOP;
        };
        switch (symbol) {
        case Clutter.KEY_Down: move(1); return Clutter.EVENT_STOP;
        case Clutter.KEY_Up: move(-1); return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Down: move(this.list.pageRows); return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Up: move(-this.list.pageRows); return Clutter.EVENT_STOP;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            return stop(i => this.callbacks.choose(i, shift));
        case Clutter.KEY_Tab:
        case Clutter.KEY_ISO_Left_Tab: {
            const back = shift || symbol === Clutter.KEY_ISO_Left_Tab;
            const next = FILTERS.indexOf(this.filter) + (back ? -1 : 1);
            this.setFilter(FILTERS[(next + FILTERS.length) % FILTERS.length]);
            return Clutter.EVENT_STOP;
        }
        case Clutter.KEY_Right:
            return caretAtEnd && !ctrl && !shift ? stop(i => this.openDetails(i)) : Clutter.EVENT_PROPAGATE;
        case Clutter.KEY_Delete:
            return shift || (caretAtEnd && !ctrl) ? stop(i => this.remove(i)) : Clutter.EVENT_PROPAGATE;
        }
        if (!ctrl)
            return Clutter.EVENT_PROPAGATE;
        switch (symbol) {
        case Clutter.KEY_Home: this.select(0); return Clutter.EVENT_STOP;
        case Clutter.KEY_End: this.select(this.pager.total - 1); return Clutter.EVENT_STOP;
        case Clutter.KEY_p: return stop(i => this.pin(i));
        case Clutter.KEY_z:
            if (this.notice === 'undo')
                this.answer();
            return Clutter.EVENT_STOP;
        }
        // Ctrl+1 … Ctrl+9: the first entries.
        const digit = symbol - Clutter.KEY_1;
        if (digit >= 0 && digit < 9) {
            const target = this.pager.get(digit);
            if (target)
                this.callbacks.choose(target, false);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
}
