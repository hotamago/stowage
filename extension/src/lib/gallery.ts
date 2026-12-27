/** The pictures of the history in their order, and which one is on show. Loads as far as it is looked at. Pure. */

import type {Fetch} from './pager.ts';

const STEP = 200;

export class Gallery<T extends {id: number}> {
    total = 0;
    /** Of the picture on show. -1: it is not in the list (any more). */
    index = -1;
    private rows: T[] = [];
    private readonly fetch: Fetch<T>;
    /** One question at a time: every answer is built on the one before. */
    private queue: Promise<unknown> = Promise.resolve();

    constructor(fetch: Fetch<T>) {
        this.fetch = fetch;
    }

    /**
     * Load the list again and find picture `id`. Without it: the one that is at its place now, or null when none are left.
     */
    find(id: number): Promise<T | null> {
        return this.next(async () => {
            const before = this.index;
            this.rows = [];
            this.total = Infinity;
            for (;;) {
                const known = this.rows.length;
                await this.more();
                const at = this.rows.findIndex((row, i) => i >= known && row.id === id);
                if (at >= 0)
                    return this.rows[this.index = at];
                if (this.rows.length >= this.total)
                    break;
            }
            this.index = Math.min(Math.max(0, before), this.total - 1);
            return this.rows[this.index] ?? null;
        });
    }

    /** Go `by` pictures on. Null when that is past the end. */
    step(by: number): Promise<T | null> {
        return this.next(async () => {
            const to = this.index + by;
            if (this.index < 0 || to < 0 || to >= this.total)
                return null;
            while (to >= this.rows.length && this.rows.length < this.total)
                await this.more();
            const row = this.rows[to];
            if (row)
                this.index = to;
            return row ?? null;
        });
    }

    private async more(): Promise<void> {
        const {total, rows} = await this.fetch(this.rows.length, STEP);
        this.rows.push(...rows);
        // An empty page ends it whatever the total says: the list may shrink in the meantime.
        this.total = rows.length ? total : this.rows.length;
    }

    private next<R>(run: () => Promise<R>): Promise<R> {
        const done = this.queue.then(run);
        this.queue = done.catch(() => {});
        return done;
    }
}
