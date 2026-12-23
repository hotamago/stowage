import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {Item} from '../src/lib/item.ts';
import {bodyMarkup, bodyStyle, colorForms, facts, rowAge, splitLink, splitPath, title} from '../src/lib/present.ts';

const entry = (more: Partial<Item>): Item => ({
    id: 1, kind: 'text', preview: '', app: '', pinned: false, used: 0, size: 10, width: 0, height: 1, rich: false,
    current: false, ...more,
});
const plural = (one: string, many: string, n: number) => n === 1 ? one : many;
const plain = (m: string) => m;

test('links show the host first', () => {
    assert.deepEqual(splitLink('https://www.gnome.org/'), ['gnome.org', '']);
    assert.deepEqual(splitLink('HTTPS://a.b/c?d#e'), ['a.b', '/c?d#e']);
    assert.deepEqual(splitLink('mailto:me@example.org'), ['me@example.org', '']);
    assert.deepEqual(splitLink('https:///x'), ['https:///x', '']);
    assert.equal(title(entry({kind: 'link', preview: 'https://a.b/<x>'}), 'a.b'), '<b>a.b</b><span alpha="60%">/&lt;x&gt;</span>');
    assert.equal(bodyMarkup(entry({kind: 'link'}), 'https://a.b/?x&y\n', ''),
        '<span size="140%" weight="bold">a.b</span>\n<span alpha="60%">https://a.b/?x&amp;y</span>');
});

test('files show the name, then where they are', () => {
    assert.deepEqual(splitPath('/home/me/Tài liệu/a b.pdf', '/home/me'), ['a b.pdf', '~/Tài liệu']);
    assert.deepEqual(splitPath('/home/me/x/', '/home/me'), ['x', '~']);
    assert.deepEqual(splitPath('/home/meow/x', '/home/me'), ['x', '/home/meow']);
    assert.deepEqual(splitPath('/etc', '/home/me'), ['etc', '/']);
    assert.deepEqual(splitPath('/', ''), ['/', '']);
    const one = entry({kind: 'files', preview: '/tmp/a.txt'});
    assert.equal(title(one, ''), 'a.txt');
    assert.deepEqual(facts(one, '', plural), ['/tmp']);
    const two = entry({kind: 'files', preview: 'a.txt, b.txt', height: 2});
    assert.equal(title(two, ''), 'a.txt, b.txt');
    assert.deepEqual(facts(two, '', plural), ['2 files']);
});

test('facts leave out what says nothing', () => {
    assert.deepEqual(facts(entry({}), '', plural), []);
    assert.deepEqual(facts(entry({height: 12, size: 4321}), '', plural), ['12 lines', '4.3 kB']);
    assert.deepEqual(facts(entry({kind: 'image', height: 1080, size: 81_000}), '', plural), ['81 kB']);
});

test('the age is written once per group', () => {
    const now = 100 * 60_000;
    const at = (minutes: number, pinned = false) => entry({used: now - minutes * 60_000, pinned});
    assert.equal(rowAge(at(0), undefined, now, plain), '');
    assert.equal(rowAge(at(5), at(0), now, plain), '5 min');
    assert.equal(rowAge(at(5), at(5), now, plain), '');
    assert.equal(rowAge(at(5), at(5, true), now, plain), '5 min', 'a pinned row above has no age');
    assert.equal(rowAge(at(5, true), undefined, now, plain), '');
});

test('text of the preview', () => {
    assert.equal(bodyStyle(entry({kind: 'code'}), 'x'), ' stowage-fixed');
    assert.equal(bodyStyle(entry({kind: 'address'}), '192.0.2.17'), ' stowage-fixed stowage-large');
    assert.equal(bodyStyle(entry({}), 'a\nb'), '');
});

test('colors', () => {
    assert.deepEqual(colorForms(224, 27, 36, 255), ['#e01b24', 'rgb(224, 27, 36)', 'hsl(357, 78%, 49%)']);
    assert.deepEqual(colorForms(0, 0, 0, 128), ['#00000080', 'rgba(0, 0, 0, 0.5)', 'hsla(0, 0%, 0%, 0.5)']);
    assert.deepEqual(colorForms(0, 0, 255, 255)[2], 'hsl(240, 100%, 50%)');
});
