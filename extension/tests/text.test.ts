import {test} from 'node:test';
import assert from 'node:assert/strict';
import {formatAge, formatSize, highlight} from '../src/lib/text.ts';

const translate = (message: string) => message;

test('highlight escapes markup', () => {
    assert.equal(highlight('<b>&"', ''), '&lt;b&gt;&amp;"');
});

test('highlight returns the escaped text for an empty query', () => {
    assert.equal(highlight('a<b', ''), 'a&lt;b');
});

test('highlight marks a match that differs in case and Vietnamese accents', () => {
    assert.equal(highlight('Tiếng Việt', 'tieng viet'), '<b>Tiếng</b> <b>Việt</b>');
});

test('highlight marks đ for d', () => {
    assert.equal(highlight('Đường', 'd'), '<b>Đ</b>ường');
});

test('highlight marks several words', () => {
    assert.equal(highlight('cat and dog', 'cat dog'), '<b>cat</b> and <b>dog</b>');
});

test('highlight never breaks a surrogate pair', () => {
    assert.equal(highlight('😀 cat', 'cat'), '😀 <b>cat</b>');
});

test('formatAge covers seconds, minutes, hours and days', () => {
    const now = 1798761600000;
    assert.equal(formatAge(now - 59000, now, translate), 'Just now');
    assert.equal(formatAge(now - 605000, now, translate), '10 min ago');
    assert.equal(formatAge(now - 18120000, now, translate), '5 h ago');
    assert.equal(formatAge(now - 264600000, now, translate), '3 d ago');
});

test('formatSize covers bytes, kB and MB', () => {
    assert.equal(formatSize(735), '735 B');
    assert.equal(formatSize(1578), '1.6 kB');
    assert.equal(formatSize(25774192), '26 MB');
});
