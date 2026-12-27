import Clutter from 'gi://Clutter';
import type Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {gettext as _, ngettext} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {reportError} from '../core/guard.ts';
import type {Scope} from '../core/scope.ts';
import {FILTERS, type Filter, type Item} from '../lib/item.ts';
import {Pager} from '../lib/pager.ts';
import {ServiceError, type ServiceClient} from '../service/client.ts';
import {Details} from './details.ts';
import {ownIcon} from './icons.ts';
import {HistoryList} from './list.ts';
import {density, pictureContent, TileCache} from './picture.ts';
import {iconButton} from './row.ts';
import {Viewer} from './viewer.ts';

/** Logical pixels at the normal font size. The stylesheet has the rest. */
const WIDTH = 420;
const PREVIEW_WIDTH = 400;
const ROW_HEIGHT = 54;
/** One for each number key. */
const ROWS = 9;
/** Search, filters and status line. */
const AROUND = 150;
const TILE = 38;
/** How long the service can restore what was deleted, less a moment. */
const UNDO_MS = 14_500;

interface Emptiness {
    icon: string | Gio.Icon;
    title: string;
    text: string;
    /** Label of the button, what it does, and whether Enter does it too. */
    action?: [label: string, run: () => void, enter: boolean];
}

export interface ViewActions {
    choose(item: Item, rich: boolean): void;
    /** The clipboard holds something the user just deleted. */
    clearClipboard(): void;
    settings(): void;
    setPrivate(on: boolean): void;
    isPrivate(): boolean;
    /** Show the selected entry next to the list if there is room. */
    wantsPreview(): boolean;
    pastes(): boolean;
    retry(): void;
    openWebsite(): void;
}

/** What the menu contains: search, filters, the list with the preview, the status line. */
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
    private chipBox!: St.BoxLayout;
    private body!: St.BoxLayout;
    private empty!: St.BoxLayout;
    private emptyIcon!: St.Icon;
    private emptyTitle!: St.Label;
    private emptyText!: St.Label;
    private emptyButton!: St.Button;
    private emptiness: Emptiness | null = null;
    private status!: St.Label;
    private undoButton!: St.Button;
    private privateButton!: St.Button;
    private pager!: Pager<Item>;
    private viewer: Viewer | null = null;
    private readonly tiles = new TileCache();
    private filter: Filter = 'all';
    private active = false;
    /** What was asked last, with the letters the input method still holds. */
    private asked = '';
    /** Entry to keep selected when the list changes under it. */
    private keepId = 0;
    /** The preview stands next to the list and follows the selection. Otherwise it takes the list's place. */
    private beside = false;
    /** The keys go to the preview. */
    private inside = false;
    private keysShown = false;
    private previewSize: [width: number, height: number] = [0, 0];
    private followId = 0;
    /** Enter came before the answer to what was typed. */
    private chooseWhenLoaded: 'no' | 'plain' | 'rich' = 'no';
    /** What can be undone, oldest first. `id`: the entry, if it was a single one. */
    private deletions: {count: number; id: number; until: number}[] = [];
    private noticeId = 0;
    private problem = '';
    private failure: ServiceError | null = null;

    static create(parent: Scope, service: ServiceClient, callbacks: ViewActions): HistoryView {
        const view = new HistoryView({orientation: Clutter.Orientation.VERTICAL, style_class: 'stowage-view', reactive: true});
        view.scope = parent.child('view');
        view.service = service;
        view.callbacks = callbacks;
        view.pager = new Pager<Item>(error => view.loaded(error));
        view.build();
        return view;
    }

    /**
     * What is written in the search field. The layout also has the letters an
     * input method holds back until the word is finished (Vietnamese, Japanese…).
     */
    private get query(): string {
        return (this.entry.clutter_text.get_layout().get_text() || this.entry.text).trim();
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
        // The only sign of a change in the letters that the input method still holds.
        this.scope.connect(Main.inputMethod, 'cursor-location-changed', () => this.search());
        this.scope.connect(this.entry.clutter_text, 'activate', () => this.enter(false));
        this.scope.connect(this.entry.clutter_text, 'key-press-event',
            (_a: Clutter.Actor, event: Clutter.Event) => this.key(event), Clutter.EVENT_PROPAGATE);
        this.scope.connect(this.entry.clutter_text, 'key-release-event', () => {
            this.list.arm(false);
            return Clutter.EVENT_PROPAGATE;
        }, Clutter.EVENT_PROPAGATE);

        const labels: Record<Filter, string> = {
            all: _('All'), pinned: _('Pinned'), text: _('Text'), links: _('Links'), images: _('Images'), files: _('Files'),
        };
        this.chipBox = new St.BoxLayout({style_class: 'stowage-chips'});
        this.chips = new Map(FILTERS.map(filter => {
            const chip = new St.Button({label: labels[filter], style_class: 'stowage-chip'});
            this.scope.connect(chip, 'clicked', () => this.setFilter(filter));
            this.chipBox.add_child(chip);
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
            },
        });
        const {CENTER} = Clutter.ActorAlign;
        this.emptyIcon = new St.Icon({style_class: 'stowage-empty-icon', x_align: CENTER});
        this.emptyTitle = new St.Label({style_class: 'stowage-empty-title', x_align: CENTER});
        this.emptyText = new St.Label({style_class: 'stowage-empty-text', x_align: CENTER});
        this.emptyText.clutter_text.line_wrap = true;
        this.emptyButton = new St.Button({style_class: 'button stowage-button stowage-primary', x_align: CENTER});
        this.scope.connect(this.emptyButton, 'clicked', () => this.emptiness?.action?.[1]());
        this.empty = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'stowage-empty',
            x_expand: true, y_expand: true,
            visible: false,
        });
        const inner = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'stowage-empty-inner',
            x_expand: true, y_expand: true,
            y_align: CENTER,
        });
        [new St.Bin({style_class: 'stowage-empty-disc', x_align: CENTER, child: this.emptyIcon}), this.emptyTitle, this.emptyText, this.emptyButton]
            .forEach(child => inner.add_child(child));
        this.empty.add_child(inner);
        this.details = Details.create(this.service, {
            choose: (item, rich) => this.callbacks.choose(item, rich),
            pastes: () => this.callbacks.pastes(),
            view: item => this.enlarge(item),
        });
        this.body = new St.BoxLayout();
        [this.list, this.empty, this.details].forEach(child => this.body.add_child(child));

        this.status = new St.Label({style_class: 'stowage-status', y_align: CENTER});
        this.undoButton = new St.Button({style_class: 'button stowage-button', label: _('Undo'), visible: false, y_align: CENTER});
        this.scope.connect(this.undoButton, 'clicked', () => this.undo());
        this.privateButton = iconButton('view-conceal-symbolic', _('Private mode'), () => this.togglePrivate());
        const footer = new St.BoxLayout({style_class: 'stowage-footer'});
        [
            this.status, this.undoButton, new St.Widget({x_expand: true}), this.privateButton,
            iconButton('edit-clear-all-symbolic', _('Clear history'), () => this.clear()),
            iconButton('input-keyboard-symbolic', _('Keyboard shortcuts'), () => this.toggleKeys()),
            iconButton('emblem-system-symbolic', _('Settings'), () => this.callbacks.settings()),
        ].forEach(child => footer.add_child(child));

        [this.entry, this.chipBox, this.body, footer].forEach(child => this.add_child(child));
    }

    // ----- life cycle of the menu ---------------------------------------------

    /** Right before the menu opens. */
    activate(): void {
        this.active = true;
        this.filter = 'all';
        this.failure = null;
        this.problem = '';
        this.asked = '';
        this.layOut();
        this.refresh();
        this.reload(false);
    }

    /** Fit the menu to the monitor and to the size of the user's font. */
    layOut(): void {
        const theme = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const area = Main.layoutManager.getWorkAreaForMonitor(global.display.get_current_monitor());
        const font = global.stage.context.get_backend().get_resolution() / 96 / theme;
        const unit = theme * Math.min(1.5, Math.max(1, font));
        const width = Math.round(Math.min(WIDTH * unit, area.width * 0.9));
        const preview = Math.round(PREVIEW_WIDTH * unit);
        const row = Math.max(ROW_HEIGHT * theme, this.list.naturalRowHeight() + 8 * theme);
        const height = row * Math.max(3, Math.min(ROWS, Math.floor((area.height * 0.94 - AROUND * unit) / row)));
        this.beside = this.callbacks.wantsPreview() && width + preview < area.width * 0.94;
        this.list.setGeometry(width, height, row);
        this.body.set_size(this.beside ? width + preview : width, height);
        this.details.set_size(this.beside ? preview : width, height);
        this.details[this.beside ? 'add_style_class_name' : 'remove_style_class_name']('stowage-beside');
        // Less the margins of the text, the header and the buttons.
        this.previewSize = [(this.beside ? preview + 8 * theme : width) - 52 * theme, Math.round(height - 134 * unit)];
        this.chips.forEach(chip => {
            chip.x_expand = !this.beside;
        });
        this.showDetails(this.beside);
    }

    focus(): void {
        // The keys belong to the viewer as long as it covers the menu.
        if (!this.viewer)
            this.entry.grab_key_focus();
    }

    /** The menu starts to close, whatever the reason. */
    leave(): void {
        this.viewer?.close();
    }

    /** After the menu closed: no clipboard content stays in the shell. */
    deactivate(): void {
        this.active = false;
        this.inside = false;
        this.keysShown = false;
        this.chooseWhenLoaded = 'no';
        this.entry.text = '';
        this.followId = this.scope.clear(this.followId);
        this.details.close();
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
        this.showEmpty();
        this.showStatus();
    }

    changed(): void {
        if (this.active)
            this.reload(true);
        this.viewer?.locate();
    }

    // ----- data ---------------------------------------------------------------

    private reload(keep: boolean): void {
        const {query, filter} = this;
        if (keep) {
            this.keepId ||= this.pager.get(this.list.selected)?.id ?? 0;
        } else {
            this.keepId = 0;
            this.list.selected = 0;
        }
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
        this.follow();
        const item = this.pager.get(this.list.selected);
        const how = this.chooseWhenLoaded;
        this.chooseWhenLoaded = 'no';
        if (how !== 'no' && item && !error)
            this.callbacks.choose(item, how === 'rich');
    }

    private search(): void {
        const {query} = this;
        if (!this.active || query === this.asked)
            return;
        this.asked = query;
        this.chooseWhenLoaded = 'no';
        if (this.keysShown)
            this.toggleKeys();
        this.reload(false);
    }

    private clearSearch(): void {
        // Losing the focus is what makes the input method let go of an unfinished word.
        this.grab_key_focus();
        this.entry.text = '';
        this.focus();
        this.search();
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
        const side = Math.ceil(TILE * theme * density());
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
        if (!this.active)
            return;
        if (error instanceof ServiceError && error.reason === 'gone') {
            this.reload(true);
        } else {
            this.problem = (error as Error).message;
            this.showStatus();
        }
    }

    // ----- texts --------------------------------------------------------------

    /** Why there is no list, or null when there is one. */
    private whyEmpty(): Emptiness | null {
        const {link} = this.service;
        if (this.pager.total > 0 || !(this.pager.loaded || this.failure))
            return null;
        if (link === 'missing') {
            return {
                icon: 'system-software-install-symbolic',
                title: _('One part is missing'),
                text: _('Stowage keeps the history in a small service, and it is not installed.'),
                action: [_('How to install it'), () => this.callbacks.openWebsite(), true],
            };
        }
        if (this.failure) {
            return {
                icon: 'dialog-warning-symbolic',
                title: _('The history does not answer'),
                text: _('Copy and paste keep working. Trying again on its own…'),
                action: [_('Try now'), () => {
                    this.callbacks.retry();
                    this.reload(false);
                }, true],
            };
        }
        if (this.query) {
            return {
                icon: 'edit-find-symbolic',
                title: _('Nothing found'),
                text: _('No entry contains “%s”.').replace('%s', this.query),
                ...this.filter === 'all' ? {} : {action: [_('Search all entries'), () => this.setFilter('all'), true]},
            };
        }
        if (this.filter !== 'all') {
            return {
                icon: this.filter === 'pinned' ? 'view-pin-symbolic' : ownIcon({text: 'text', links: 'link', images: 'image', files: 'files'}[this.filter]),
                title: _('Nothing here yet'),
                text: this.filter === 'pinned' ? _('Press Ctrl+P on an entry to keep it for good.') : _('No entry of this kind.'),
                action: [_('Show all entries'), () => this.setFilter('all'), true],
            };
        }
        if (this.callbacks.isPrivate()) {
            return {
                icon: 'view-conceal-symbolic',
                title: _('Private mode'),
                text: _('Nothing you copy is recorded.'),
                // Not with Enter: that is too easily pressed by habit.
                action: [_('Turn off'), () => this.togglePrivate(), false],
            };
        }
        return {icon: ownIcon('shelf'), title: _('The shelf is empty'), text: _('Copy something, and it appears here.')};
    }

    private showEmpty(): void {
        const why = this.whyEmpty();
        this.emptiness = why;
        this.empty.visible = why !== null && !this.keysShown;
        this.list.visible = why === null && (this.beside || !this.details.visible);
        if (why)
            this.details.visible = this.keysShown;
        else if (this.beside)
            this.details.show();
        if (!why)
            return;
        if (typeof why.icon === 'string')
            this.emptyIcon.icon_name = why.icon;
        else
            this.emptyIcon.gicon = why.icon;
        this.emptyTitle.text = why.title;
        this.emptyText.text = why.text;
        this.emptyButton.visible = why.action !== undefined;
        this.emptyButton.label = why.action?.[0] ?? '';
    }

    private showStatus(): void {
        const now = Date.now();
        this.deletions = this.deletions.filter(d => d.until > now);
        this.noticeId = this.scope.clear(this.noticeId);
        const last = this.deletions.at(-1);
        this.undoButton.visible = last !== undefined;
        const {total} = this.pager;
        const count = (one: string, many: string, n: number) => ngettext(one, many, n).replace('%d', String(n));
        let mark = '';
        if (last) {
            this.status.text = count('%d entry deleted', '%d entries deleted', last.count);
            this.noticeId = this.scope.timeout(last.until - now, 'notice', () => {
                this.noticeId = 0;
                this.showStatus();
            });
        } else if (this.problem) {
            [this.status.text, mark] = [this.problem, 'warning'];
        } else if (this.failure && total) {
            [this.status.text, mark] = [_('The history does not answer'), 'warning'];
        } else if (this.service.health === 'memory') {
            [this.status.text, mark] = [_('Disk full: new entries are kept in memory only'), 'warning'];
        } else if (this.callbacks.isPrivate()) {
            [this.status.text, mark] = [_('Private mode: nothing is recorded'), 'accent'];
        } else {
            this.status.text = total ? count('%d entry', '%d entries', total) : '';
        }
        this.status.style_class = `stowage-status ${mark && `stowage-${mark}`}`;
    }

    // ----- actions ------------------------------------------------------------

    private select(index: number, scroll = true): void {
        this.list.select(index, scroll);
        this.follow();
    }

    /** Show the selected entry next to the list, once the selection rests. */
    private follow(): void {
        if (!this.active || !this.beside || this.keysShown)
            return;
        this.followId = this.scope.clear(this.followId);
        const item = this.pager.get(this.list.selected);
        if (!item) {
            this.details.empty();
            return;
        }
        // The list changed around it: leave it scrolled as it is.
        if (this.details.holds(item))
            return;
        const first = this.details.item === null;
        this.followId = this.scope.timeout(first ? 0 : 60, 'preview', () => {
            this.followId = 0;
            this.preview(item);
        });
    }

    private preview(item: Item): void {
        this.details.open(item, ...this.previewSize).catch((e: unknown) => this.failed('preview', e));
    }

    private pin(item: Item): void {
        this.service.setPinned(item.id, !item.pinned).catch((e: unknown) => this.failed('pin', e));
        this.focus();
    }

    private remove(item: Item): void {
        this.deleted(this.service.remove(item.id), item.id);
        this.focus();
    }

    private clear(): void {
        this.deleted(this.service.clear(), 0);
        this.focus();
    }

    private deleted(done: Promise<{count: number; current: boolean}>, id: number): void {
        done.then(({count, current}) => {
            if (current)
                this.callbacks.clearClipboard();
            if (count)
                this.deletions.push({count, id, until: Date.now() + UNDO_MS});
            if (this.active)
                this.showStatus();
        }).catch((e: unknown) => this.failed('delete', e));
    }

    /** Bring back what was deleted last, then what was deleted before that… */
    private undo(): void {
        const last = this.deletions.pop();
        if (last) {
            this.keepId = last.id;
            this.service.undo().catch((e: unknown) => this.failed('undo', e));
        }
        this.showStatus();
        this.focus();
    }

    private togglePrivate(): void {
        this.callbacks.setPrivate(!this.callbacks.isPrivate());
        this.focus();
    }

    private showDetails(on: boolean): void {
        this.details.visible = on;
        this.list.visible = this.beside || !on;
    }

    /** Go to the preview with the keys. */
    private enterDetails(item: Item): void {
        if (!this.beside) {
            this.preview(item);
            this.showDetails(true);
        }
        this.inside = true;
        this.details.grab_key_focus();
    }

    /** The picture on the whole monitor, on top of the menu. */
    private enlarge(item: Item): void {
        if (item.kind !== 'image' || this.viewer)
            return;
        this.viewer = Viewer.open(this.scope, this.service, item, this.query, this, {
            choose: (picture, rich) => this.callbacks.choose(picture, rich),
            pastes: () => this.callbacks.pastes(),
            remove: picture => this.remove(picture),
            undo: () => this.undo(),
            closed: picture => {
                this.viewer = null;
                const index = this.pager.find(i => i.id === picture.id);
                if (this.active && index >= 0)
                    this.select(index);
            },
        });
    }

    private leaveDetails(): void {
        this.inside = false;
        if (!this.beside)
            this.details.close();
        this.showDetails(this.beside);
        this.focus();
    }

    private toggleKeys(): void {
        this.keysShown = !this.keysShown;
        this.inside = false;
        if (this.keysShown) {
            this.details.showKeys([
                ['↑ ↓', _('Select')],
                ['Enter', this.callbacks.pastes() ? _('Paste') : _('Copy')],
                ['Shift+Enter', this.callbacks.pastes() ? _('Paste with formatting') : _('Copy with formatting')],
                ['Ctrl+1 … 9', _('Use the entry with that number')],
                ['Tab', _('Next filter')],
                ['→  ←', _('Go to the preview and back')],
                ['Ctrl+O', _('View the picture')],
                ['Ctrl+P', _('Pin or unpin')],
                ['Delete', _('Delete')],
                ['Ctrl+Z', _('Undo')],
                ['Ctrl+Shift+Delete', _('Clear all but the pinned')],
                ['Ctrl+Shift+P', _('Private mode')],
                ['Ctrl+,', _('Settings')],
                ['F1', _('Keyboard shortcuts')],
            ]);
            this.showDetails(true);
        } else {
            this.details.empty();
            this.showDetails(this.beside);
            this.follow();
        }
        this.showEmpty();
        this.focus();
    }

    // ----- keyboard -----------------------------------------------------------

    /** Escape goes back one step. False when there is nothing left but closing the menu. */
    back(): boolean {
        if (this.keysShown)
            this.toggleKeys();
        else if (this.inside)
            this.leaveDetails();
        else if (this.query)
            this.clearSearch();
        else
            return false;
        return true;
    }

    override vfunc_key_press_event(event: Clutter.Event): boolean {
        const symbol = event.get_key_symbol();
        const enter = symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter;
        if (enter) {
            // From the preview, or Shift+Enter: the search field has no use for that and passes it on.
            this.enter((event.get_state() & Clutter.ModifierType.SHIFT_MASK) !== 0);
            return Clutter.EVENT_STOP;
        }
        if (!this.inside)
            return super.vfunc_key_press_event(event);
        switch (symbol) {
        case Clutter.KEY_Left:
        case Clutter.KEY_BackSpace:
            this.leaveDetails();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Down:
        case Clutter.KEY_Down:
            this.details.scrollBy(symbol === Clutter.KEY_Down ? 0.2 : 0.9);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Up:
        case Clutter.KEY_Up:
            this.details.scrollBy(symbol === Clutter.KEY_Up ? -0.2 : -0.9);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Right:
            // One step further in.
            if (this.details.item)
                this.enlarge(this.details.item);
            return Clutter.EVENT_STOP;
        }
        // Everything else works as in the list.
        return this.key(event);
    }

    /** Use the selected entry, or the first result if the answer to the last letters is still on its way. */
    private enter(rich: boolean): void {
        const item = this.pager.loaded ? this.pager.get(this.list.selected) : undefined;
        if (item)
            this.callbacks.choose(item, rich);
        else if (!this.pager.loaded && !this.failure)
            this.chooseWhenLoaded = rich ? 'rich' : 'plain';
        else if (this.emptiness?.action?.[2])
            this.emptiness.action[1]();
    }

    /**
     * Keys the search field must not get. They arrive here before the input
     * method sees them, so Enter is not one of them: letters typed just before
     * may still be on their way through IBus.
     */
    private key(event: Clutter.Event): boolean {
        const state = event.get_state();
        const ctrl = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const alt = (state & Clutter.ModifierType.MOD1_MASK) !== 0;
        const shift = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const symbol = event.get_key_symbol();
        // Until the answer is there the list still shows the previous question.
        const {loaded} = this.pager;
        const item = loaded ? this.pager.get(this.list.selected) : undefined;
        const text = this.entry.clutter_text;
        const caretAtEnd = text.cursor_position === -1 || text.cursor_position === [...this.entry.text].length;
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
        case Clutter.KEY_Tab:
        case Clutter.KEY_ISO_Left_Tab: {
            const back = shift || symbol === Clutter.KEY_ISO_Left_Tab;
            const next = FILTERS.indexOf(this.filter) + (back ? -1 : 1);
            this.setFilter(FILTERS[(next + FILTERS.length) % FILTERS.length]);
            return Clutter.EVENT_STOP;
        }
        case Clutter.KEY_Right:
            return caretAtEnd && !ctrl && !shift ? stop(i => this.enterDetails(i)) : Clutter.EVENT_PROPAGATE;
        case Clutter.KEY_Delete:
            if (ctrl && shift) {
                this.clear();
                return Clutter.EVENT_STOP;
            }
            return shift || (caretAtEnd && !ctrl) ? stop(i => this.remove(i)) : Clutter.EVENT_PROPAGATE;
        case Clutter.KEY_F1: this.toggleKeys(); return Clutter.EVENT_STOP;
        case Clutter.KEY_Control_L:
        case Clutter.KEY_Control_R:
        case Clutter.KEY_Alt_L:
            this.list.arm(true);
            return Clutter.EVENT_PROPAGATE;
        }
        if (!ctrl && !alt)
            return Clutter.EVENT_PROPAGATE;
        // By the place of the key: some layouts have the digits on Shift.
        const code = event.get_key_code();
        const digit = code >= 10 && code <= 18 ? code - 9 : symbol - Clutter.KEY_KP_0;
        if (digit >= 1 && digit <= 9) {
            const target = loaded ? this.pager.get(this.list.top + digit - 1) : undefined;
            if (target)
                this.callbacks.choose(target, false);
            return Clutter.EVENT_STOP;
        }
        if (!ctrl)
            return Clutter.EVENT_PROPAGATE;
        switch (symbol) {
        case Clutter.KEY_Home: this.select(0); return Clutter.EVENT_STOP;
        case Clutter.KEY_End: this.select(this.pager.total - 1); return Clutter.EVENT_STOP;
        case Clutter.KEY_o: return stop(i => this.enlarge(i));
        case Clutter.KEY_p: return stop(i => this.pin(i));
        case Clutter.KEY_P: this.togglePrivate(); return Clutter.EVENT_STOP;
        case Clutter.KEY_z: this.undo(); return Clutter.EVENT_STOP;
        case Clutter.KEY_comma: this.callbacks.settings(); return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
}
