import assert from 'node:assert/strict';
import {test} from 'node:test';

import {Backoff, CaptureGate, RateLimiter} from '../src/lib/resilience.ts';

test('Backoff doubles up to 30 s and starts over', () => {
    const backoff = new Backoff();
    assert.deepEqual(Array.from({length: 8}, () => backoff.next()), [500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    backoff.reset();
    assert.equal(backoff.next(), 500);
});

test('CaptureGate lets a burst through, then one per interval', () => {
    const gate = new CaptureGate(3, 100);
    assert.deepEqual([gate.request(1000), gate.request(1001), gate.request(1002)], [0, 0, 0]);
    const wait = gate.request(1003);
    assert.equal(wait, 97);
    assert.equal(gate.request(1003 + wait), 0);
    assert.ok(gate.request(1101) > 0);
    assert.deepEqual([gate.request(5000), gate.request(5000), gate.request(5000)], [0, 0, 0]);
    assert.ok(gate.request(5000) > 0);
});

test('CaptureGate reads the newest content within one interval when changes never stop', () => {
    const gate = new CaptureGate(5, 250);
    let reads = 0;
    for (let now = 10_000; now < 12_000; now++)
        reads += gate.request(now) === 0 ? 1 : 0;
    assert.equal(reads, 5 + 7);
});

test('RateLimiter counts what it drops', () => {
    const limiter = new RateLimiter(1000);
    assert.equal(limiter.check('a', 0), 0);
    assert.equal(limiter.check('a', 10), -1);
    assert.equal(limiter.check('b', 10), 0);
    assert.equal(limiter.check('a', 999), -1);
    assert.equal(limiter.check('a', 1000), 2);
});
