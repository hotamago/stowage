import assert from 'node:assert/strict';
import {test} from 'node:test';

import {PAGE, Pager, scrollTo, visibleRange, type Fetch} from '../src/lib/pager.ts';

interface Question {
    offset: number;
    answer(total: number, prefix?: string): Promise<void>;
    fail(): Promise<void>;
}

/** A service that answers when the test says so. */
function service(): {asked: Question[]; fetch: Fetch<string>} {
    const asked: Question[] = [];
    const settle = () => new Promise<void>(resolve => {
        setImmediate(resolve);
    });
    return {
        asked,
        fetch: (offset, limit) => new Promise((resolve, reject) => {
            asked.push({
                offset,
                answer(total, prefix = 'row') {
                    const rows = Array.from({length: Math.min(limit, total - offset)}, (_, i) => `${prefix} ${offset + i}`);
                    resolve({total, rows});
                    return settle();
                },
                fail() {
                    reject(new Error('no answer'));
                    return settle();
                },
            });
        }),
    };
}

test('loads the pages that are looked at, each once', async () => {
    const {asked, fetch} = service();
    let updates = 0;
    const pager = new Pager<string>(() => updates++);
    pager.reset(fetch, false, 0, 9);
    pager.ensure(0, 9);
    assert.deepEqual(asked.map(q => q.offset), [0]);
    assert.equal(pager.loaded, false);
    await asked[0].answer(1000);
    assert.equal(updates, 1);
    assert.equal(pager.total, 1000);
    assert.equal(pager.get(3), 'row 3');
    assert.equal(pager.get(PAGE), undefined);
    pager.ensure(PAGE - 2, 9);
    assert.deepEqual(asked.map(q => q.offset), [0, PAGE]);
    await asked[1].answer(1000);
    assert.equal(pager.get(PAGE), `row ${PAGE}`);
    assert.equal(pager.find(row => row === `row ${PAGE + 1}`), PAGE + 1);
});

test('drops answers to old questions', async () => {
    const {asked, fetch} = service();
    const pager = new Pager<string>(() => undefined);
    pager.reset(fetch, false, 0, 1);
    pager.reset(fetch, false, 0, 1);
    await asked[1].answer(5, 'new');
    await asked[0].answer(9, 'old');
    assert.equal(pager.get(0), 'new 0');
    assert.equal(pager.total, 5);
});

test('keeps the old rows readable until the new ones are there', async () => {
    const {asked, fetch} = service();
    const pager = new Pager<string>(() => undefined);
    pager.reset(fetch, false, 0, 1);
    await asked[0].answer(5, 'old');
    pager.reset(fetch, true, 0, 1);
    assert.equal(pager.get(0), 'old 0');
    assert.equal(pager.loaded, true);
    await asked[1].answer(4, 'new');
    assert.equal(pager.get(0), 'new 0');
});

test('reports errors and tries again when asked', async () => {
    const {asked, fetch} = service();
    const seen: unknown[] = [];
    const pager = new Pager<string>(e => seen.push(e));
    pager.reset(fetch, false, 0, 1);
    await asked[0].fail();
    assert.ok(seen[0] instanceof Error);
    pager.ensure(0, 1);
    await asked[1].answer(1);
    assert.equal(pager.get(0), 'row 0');
    assert.equal(seen[1], null);
});

test('holds only the pages around the view, and nothing after clear()', async () => {
    const {asked, fetch} = service();
    const pager = new Pager<string>(() => undefined);
    pager.reset(fetch, false, 0, 1);
    await asked[0].answer(10_000);
    for (let page = 1; page < 9; page++) {
        pager.ensure(page * PAGE, 1);
        await asked[page].answer(10_000);
    }
    const held = Array.from({length: 9}, (_, page) => pager.get(page * PAGE)).filter(Boolean);
    assert.equal(held.length, 5);
    assert.equal(pager.get(8 * PAGE), `row ${8 * PAGE}`);
    pager.ensure(0, 1);
    pager.clear();
    await asked[9].answer(10_000);
    assert.equal(pager.get(0), undefined);
    assert.equal(pager.total, 0);
});

test('visibleRange has a spare row at each end and stays inside the list', () => {
    assert.deepEqual(visibleRange(0, 400, 50, 1000), [0, 9]);
    assert.deepEqual(visibleRange(1000, 400, 50, 1000), [19, 10]);
    assert.deepEqual(visibleRange(49_600, 400, 50, 1000), [991, 9]);
    assert.deepEqual(visibleRange(0, 400, 50, 0), [0, 0]);
});

test('scrollTo moves as little as possible', () => {
    assert.equal(scrollTo(2, 500, 400, 50), 100);
    assert.equal(scrollTo(12, 500, 400, 50), 500);
    assert.equal(scrollTo(20, 500, 400, 50), 650);
});
