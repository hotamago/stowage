import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import type {Item} from '../lib/item.ts';
import {scrollTo, visibleRange} from '../lib/pager.ts';
import {Row, type RowActions} from './row.ts';

export interface ListSource {
    total(): number;
    get(index: number): Item | undefined;
    /** The rows on screen changed. */
    show(first: number, count: number): void;
    actions: RowActions;
}

/**
 * Scrolls over any number of entries with a dozen row actors. The content
 * actor is as tall as the whole list; the rows are moved to where the view is
 * and filled again.
 */
export class HistoryList extends St.ScrollView {
    static {
        GObject.registerClass({GTypeName: 'StowageHistoryList'}, this);
    }

    selected = 0;
    private source!: ListSource;
    private rows: Row[] = [];
    private canvas!: St.Widget;
    private filler!: St.Widget;
    private rowHeight = 1;
    private rowWidth = 1;
    private painted = '';

    static create(source: ListSource): HistoryList {
        const list = new HistoryList({
            style_class: 'stowage-list',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        list.source = source;
        list.canvas = new St.Viewport({layout_manager: new Clutter.FixedLayout()});
        list.filler = new St.Widget();
        list.canvas.add_child(list.filler);
        list.set_child(list.canvas as St.Viewport);
        // `this` goes away together with its adjustment, so no Scope is needed.
        list.vadjustment.connect('notify::value', () => list.sync());
        return list;
    }

    /** Sizes in physical pixels. */
    setGeometry(width: number, height: number, rowHeight: number): void {
        this.rowWidth = width;
        this.rowHeight = rowHeight;
        this.set_size(width, height);
        this.refresh();
    }

    get pageRows(): number {
        return Math.max(1, Math.floor(this.height / this.rowHeight) - 1);
    }

    /** The data changed. */
    refresh(): void {
        this.painted = '';
        const total = this.source.total();
        this.selected = Math.max(0, Math.min(this.selected, total - 1));
        this.filler.set_size(this.rowWidth, total * this.rowHeight);
        // The adjustment learns the new height at the next layout only.
        this.vadjustment.upper = Math.max(total * this.rowHeight, this.height);
        this.vadjustment.page_size = this.height;
        this.sync();
    }

    select(index: number, scroll = true): void {
        this.selected = Math.max(0, Math.min(index, this.source.total() - 1));
        if (scroll) {
            this.vadjustment.remove_transition('value');
            this.vadjustment.value = scrollTo(this.selected, this.vadjustment.value, this.height, this.rowHeight);
        }
        this.sync();
    }

    private sync(): void {
        const [first, count] = visibleRange(this.vadjustment.value, this.height, this.rowHeight, this.source.total());
        while (this.rows.length < count) {
            const row = Row.create(this.source.actions);
            this.rows.push(row);
            this.canvas.add_child(row);
        }
        const key = `${first} ${count} ${this.selected}`;
        if (key === this.painted)
            return;
        this.painted = key;
        this.source.show(first, count);
        // Row i always shows the entries i, i + n, i + 2n, …: scrolling by one refills one row.
        const n = this.rows.length;
        const used = new Set<number>();
        for (let index = first; index < first + count; index++) {
            const row = this.rows[index % n];
            used.add(index % n);
            row.set_position(0, index * this.rowHeight);
            row.set_size(this.rowWidth, this.rowHeight);
            row.bind(index, this.source.get(index), index === this.selected);
            row.show();
        }
        this.rows.forEach((row, i) => used.has(i) || row.hide());
    }

    rowFor(id: number): Row | undefined {
        return this.rows.find(r => r.visible && r.item?.id === id);
    }

    /** Forget contents, keep the actors: a closed menu holds no history. */
    reset(): void {
        this.selected = 0;
        this.painted = '';
        this.rows.forEach(r => {
            r.bind(0, undefined, false);
            r.hide();
        });
        this.vadjustment.remove_transition('value');
        this.vadjustment.value = 0;
    }
}
