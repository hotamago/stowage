import assert from 'node:assert/strict';
import {test} from 'node:test';

import {Gallery} from '../src/lib/gallery.ts';

function shelf(count: number) {
    const ids = Array.from({length: count}, (_, i) => count - i);
    let asked = 0;
    const gallery = new Gallery<{id: number}>((offset, limit) => {
        asked++;
        return Promise.resolve({total: ids.length, rows: ids.slice(offset, offset + limit).map(id => ({id}))});
    });
    return {ids, gallery, asked: () => asked};
}

test('finds a picture far down and goes on from there', async () => {
    const {gallery, asked} = shelf(1000);
    assert.equal((await gallery.find(599))?.id, 599);
    assert.deepEqual([gallery.index, gallery.total, asked()], [401, 1000, 3]);
    assert.equal((await gallery.step(1))?.id, 598);
    assert.equal((await gallery.step(-1))?.id, 599);
    assert.equal((await gallery.step(300))?.id, 299);
    assert.equal(asked(), 4);
});

test('stops at both ends', async () => {
    const {gallery} = shelf(2);
    await gallery.find(2);
    assert.equal(await gallery.step(-1), null);
    assert.equal((await gallery.step(1))?.id, 1);
    assert.equal(await gallery.step(1), null);
    assert.equal(gallery.index, 1);
});

test('steps asked for quickly add up', async () => {
    const {gallery} = shelf(9);
    void gallery.find(9);
    const steps = await Promise.all([gallery.step(1), gallery.step(1), gallery.step(1)]);
    assert.deepEqual(steps.map(row => row?.id), [8, 7, 6]);
});

test('a deleted picture gives way to the one that took its place', async () => {
    const {ids, gallery} = shelf(3);
    await gallery.find(1);
    ids.splice(2, 1);
    assert.equal((await gallery.find(1))?.id, 2, 'the last one is gone: the one before');
    ids.shift();
    assert.equal((await gallery.find(3))?.id, 2);
    ids.length = 0;
    assert.equal(await gallery.find(2), null, 'none left');
    assert.equal(gallery.total, 0);
});

test('an error does not block the next question', async () => {
    let fail = true;
    const gallery = new Gallery<{id: number}>(() => fail ? Promise.reject(new Error('gone')) : Promise.resolve({total: 1, rows: [{id: 7}]}));
    await assert.rejects(gallery.find(7));
    fail = false;
    assert.equal((await gallery.find(7))?.id, 7);
});
