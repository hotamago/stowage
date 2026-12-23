/**
 * Window onto a long list that lives in the service: only the pages around the
 * visible rows are loaded, answers to outdated questions are dropped.
 */

export const PAGE = 40;
const KEEP = 5;

export type Fetch<T> = (offset: number, limit: number) => Promise<{total: number; rows: T[]}>;

export class Pager<T> {
    total = 0;
    /** False until the first answer to the current question. */
    loaded = false;
    private readonly update: (error: unknown) => void;
    private fetch: Fetch<T> | null = null;
    private pages = new Map<number, T[]>();
    private pending = new Set<number>();
    private generation = 0;
    private stale = false;

    constructor(update: (error: unknown) => void) {
        this.update = update;
    }

    /** Ask a new question (query or filter changed, or `keep`: same question, the answer changed). */
    reset(fetch: Fetch<T>, keep: boolean, first: number, count: number): void {
        this.fetch = fetch;
        this.generation++;
        this.pending.clear();
        // The old rows stay on screen until the new ones are here: no flicker.
        this.stale = true;
        if (!keep)
            this.loaded = false;
        this.ensure(first, count);
    }

    clear(): void {
        this.generation++;
        this.fetch = null;
        this.pages.clear();
        this.pending.clear();
        this.total = 0;
        this.loaded = false;
        this.stale = false;
    }

    get(index: number): T | undefined {
        if (index < 0)
            return undefined;
        return this.pages.get(Math.floor(index / PAGE))?.[index % PAGE];
    }

    find(match: (row: T) => boolean): number {
        for (const [page, rows] of this.pages) {
            const i = rows.findIndex(match);
            if (i >= 0)
                return page * PAGE + i;
        }
        return -1;
    }

    /** Load the pages behind rows `first` … `first + count - 1`. */
    ensure(first: number, count: number): void {
        const from = Math.floor(Math.max(0, first) / PAGE);
        const to = Math.floor(Math.max(0, first + count - 1) / PAGE);
        for (let page = from; page <= to; page++) {
            const known = this.pages.has(page) && !this.stale;
            if (known || this.pending.has(page) || (page > from && page * PAGE >= this.total && this.loaded))
                continue;
            this.load(page);
        }
    }

    private load(page: number): void {
        const {fetch, generation} = this;
        if (!fetch)
            return;
        this.pending.add(page);
        fetch(page * PAGE, PAGE).then(({total, rows}) => {
            if (generation !== this.generation)
                return;
            this.pending.delete(page);
            if (this.stale) {
                this.pages.clear();
                this.stale = false;
            }
            this.pages.set(page, rows);
            // Drop the pages farthest away from this one.
            const far = [...this.pages.keys()].sort((a, b) => Math.abs(b - page) - Math.abs(a - page));
            far.slice(0, Math.max(0, far.length - KEEP)).forEach(p => this.pages.delete(p));
            this.total = total;
            this.loaded = true;
            this.update(null);
        }).catch((e: unknown) => {
            if (generation !== this.generation)
                return;
            this.pending.delete(page);
            this.update(e);
        });
    }
}

/** First and last row to show, with one spare row at each end. */
export function visibleRange(scroll: number, height: number, row: number, total: number): [first: number, count: number] {
    const first = Math.max(0, Math.floor(scroll / row) - 1);
    const last = Math.min(total, Math.ceil((scroll + height) / row) + 1);
    return [first, Math.max(0, last - first)];
}

/** Scroll position that shows row `index` completely, moving as little as possible. */
export function scrollTo(index: number, scroll: number, height: number, row: number): number {
    return Math.max(Math.min(scroll, index * row), (index + 1) * row - height);
}
