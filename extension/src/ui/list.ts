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

    /** Height a row needs with the user's font. */
    naturalRowHeight(): number {
        if (!this.rows.length)
            this.addRow();
        // Of what is in it: the row itself answers with the size it was given.
        return this.rows[0].get_first_child()!.get_preferred_height(-1)[1];
    }

    private addRow(): void {
        const row = Row.create(this.source.actions);
        row.hide();
        this.rows.push(row);
        this.canvas.add_child(row);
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

    /** The first row that is not cut off: the one with the number 1. */
    get top(): number {
        return Math.ceil(this.vadjustment.value / this.rowHeight - 0.3);
    }

    /** Show that the number keys paste now. */
    arm(on: boolean): void {
        this[on ? 'add_style_class_name' : 'remove_style_class_name']('stowage-armed');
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
        while (this.rows.length < count)
            this.addRow();
        const {top} = this;
        const key = `${first} ${count} ${top} ${this.selected}`;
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
            const nth = index - top + 1;
            row.bind(this.source.get(index), {
                index, selected: index === this.selected, digit: nth >= 1 && nth <= 9 ? nth : 0, above: this.source.get(index - 1),
            });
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
        this.arm(false);
        this.rows.forEach(r => {
            r.bind(undefined, {index: 0, selected: false, digit: 0, above: undefined});
            r.hide();
        });
        this.vadjustment.remove_transition('value');
        this.vadjustment.value = 0;
    }
}
