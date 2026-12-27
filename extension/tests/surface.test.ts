import assert from 'node:assert/strict';
import {test} from 'node:test';

import {withSurface} from '../src/lib/surface.ts';
import {VARIANTS} from '../tools/palette.mjs';

type Color = number[];
const parse = (text: string): Color => text.startsWith('#')
    ? [...[1, 3, 5].map(i => parseInt(text.slice(i, i + 2), 16)), 1]
    : text.match(/[\d.]+/g)!.map(Number);
const over = ([r, g, b, a]: Color, behind: Color): Color => [r, g, b].map((v, i) => v * a + behind[i] * (1 - a));
const light = (color: Color) => {
    const [r, g, b] = color.map(v => v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Color, b: Color) => {
    const [high, low] = [light(a), light(b)].sort((x, y) => y - x);
    return (high + 0.05) / (low + 0.05);
};

test('every text is readable over any window up to a transparency of 8%', () => {
    const alpha = 0.92;
    for (const [name, colors] of Object.entries(VARIANTS)) {
        for (const window of [0, 64, 128, 192, 255].map(v => [v, v, v])) {
            const menu = over([...parse(colors.surface).slice(0, 3), alpha], window);
            for (const [place, tint] of [['the menu'], ['a selected row', colors.hover], ['a button', colors.fill]] as const) {
                const back = tint ? over(parse(tint), menu) : menu;
                const got = (key: 'text' | 'dim') => contrast(over(parse(colors[key]), back), back);
                assert.ok(got('text') >= 7, `${name}: text on ${place} over ${window[0]}: ${got('text').toFixed(2)}`);
                assert.ok(place === 'a button' || got('dim') >= 4.5,
                    `${name}: small text on ${place} over ${window[0]}: ${got('dim').toFixed(2)}`);
            }
        }
    }
});

test('the background replaces only its own part of the style', () => {
    const first = withSurface(null, [46, 46, 50, 0.92]);
    assert.equal(first, 'background-color: rgba(46, 46, 50, 0.92) /* stowage */;');
    const corners = 'border-radius: 20px /* bms-popup-corners */;';
    const both = withSurface(`${first} ${corners}`, [250, 250, 251, 1]);
    assert.equal(both, `background-color: rgba(250, 250, 251, 1.00) /* stowage */; ${corners}`);
    assert.equal(withSurface(both, [250, 250, 251, 1]), both);
});
