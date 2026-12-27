import assert from 'node:assert/strict';
import {test} from 'node:test';

import {covers, detailFor, Viewport, type Detail, type Rect, type Size} from '../src/lib/viewport.ts';

interface Pose {
    image: Size;
    area: Size;
    scale: number;
    x: number;
    y: number;
    angle: number;
    flipped: boolean;
}

/** A quarter turn clockwise in whole numbers, so that the mapping stays exact. */
function turn(u: number, v: number, quarters: number): [number, number] {
    switch (((quarters % 4) + 4) % 4) {
        case 1: return [-v, u];
        case 2: return [-u, -v];
        case 3: return [v, -u];
        default: return [u, v];
    }
}

/** Picture pixel to area units, from the definition: mirror, turn clockwise, scale, move. */
function toArea(state: Pose, u: number, v: number): [number, number] {
    const mx = (state.flipped ? -1 : 1) * (u - state.image.width / 2);
    const my = v - state.image.height / 2;
    const [rx, ry] = turn(mx, my, state.angle / 90);
    return [state.area.width / 2 + state.x + state.scale * rx, state.area.height / 2 + state.y + state.scale * ry];
}

/** Area units to picture pixel; the inverse of `toArea`. */
function toPicture(state: Pose, px: number, py: number): [number, number] {
    const ux = (px - state.area.width / 2 - state.x) / state.scale;
    const uy = (py - state.area.height / 2 - state.y) / state.scale;
    const [rx, ry] = turn(ux, uy, -state.angle / 90);
    return [state.image.width / 2 + (state.flipped ? -rx : rx), state.image.height / 2 + ry];
}

/** The pose of a viewport, with the area it was given. */
function pose(viewport: Viewport, area: Size): Pose {
    return {
        image: viewport.image,
        area,
        scale: viewport.scale,
        x: viewport.x,
        y: viewport.y,
        angle: viewport.angle,
        flipped: viewport.flipped,
    };
}

const ORIENTATIONS: [number, boolean][] = [
    [0, false], [0, true], [90, false], [90, true],
    [180, false], [180, true], [270, false], [270, true],
];

function close(actual: number, expected: number, message?: string): void {
    assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `${actual} is not ${expected}`);
}

/** A viewport with a picture larger than the area, turned and mirrored as asked. */
function viewportAt(area: Size, angle: number, flipped: boolean): Viewport {
    const viewport = new Viewport();
    viewport.setArea(area, 1);
    viewport.show({width: 500, height: 400});
    viewport.scale = 1;
    viewport.x = 20;
    viewport.y = -10;
    viewport.angle = angle;
    viewport.flipped = flipped;
    viewport.fitted = false;
    return viewport;
}

/** The region by mapping the four corners of the widened area, as the definition says. */
function expectedVisible(state: Pose, margins: {top: number; right: number; bottom: number; left: number}): Rect | null {
    const corners = [
        toPicture(state, -margins.left, -margins.top),
        toPicture(state, state.area.width + margins.right, -margins.top),
        toPicture(state, -margins.left, state.area.height + margins.bottom),
        toPicture(state, state.area.width + margins.right, state.area.height + margins.bottom),
    ];
    const xs = corners.map(corner => corner[0]);
    const ys = corners.map(corner => corner[1]);
    const x = Math.max(0, Math.floor(Math.min(...xs)));
    const y = Math.max(0, Math.floor(Math.min(...ys)));
    const right = Math.min(state.image.width, Math.ceil(Math.max(...xs)));
    const bottom = Math.min(state.image.height, Math.ceil(Math.max(...ys)));
    return right <= x || bottom <= y ? null : {x, y, width: right - x, height: bottom - y};
}

test('fit shows a wide picture whole', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 400, height: 200});
    assert.equal(viewport.scale, 0.75);
    assert.equal(viewport.x, 0);
    assert.equal(viewport.y, 0);
    assert.equal(viewport.fitted, true);
    assert.equal(viewport.percent, 75);
});

test('fit shows a tall picture whole', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 200, height: 400});
    assert.equal(viewport.scale, 0.75);
    assert.equal(viewport.x, 0);
    assert.equal(viewport.y, 0);
});

test('fit never enlarges a small picture past one pixel to one pixel', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 100, height: 50});
    assert.equal(viewport.scale, 1);
    assert.equal(viewport.fitted, true);
});

test('density 2 makes one picture pixel one monitor pixel', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 2);
    viewport.show({width: 400, height: 200});
    assert.equal(viewport.scale, 0.5);
    assert.equal(viewport.percent, 100);
    assert.equal(viewport.minScale, 0.5);
    assert.equal(viewport.maxScale, 16);
    viewport.show({width: 100, height: 50});
    assert.equal(viewport.scale, 0.5);
});

test('setArea fits a fitted picture again and clamps a zoomed one', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 400, height: 200});
    viewport.setArea({width: 200, height: 200}, 1);
    assert.equal(viewport.scale, 0.5);
    assert.equal(viewport.fitted, true);
    viewport.scale = 1;
    viewport.fitted = false;
    viewport.pan(1000, 1000);
    assert.equal(viewport.x, 100);
    viewport.setArea({width: 500, height: 500}, 1);
    assert.equal(viewport.x, 0);
});

test('zoom keeps the point under the pointer', () => {
    const area = {width: 300, height: 300};
    for (const [angle, flipped] of ORIENTATIONS) {
        const viewport = viewportAt(area, angle, flipped);
        const before = toPicture(pose(viewport, area), 100, 80);
        viewport.zoomTo(2, 100, 80);
        const after = toPicture(pose(viewport, area), 100, 80);
        close(after[0], before[0], `x at ${angle} ${flipped}`);
        close(after[1], before[1], `y at ${angle} ${flipped}`);
        assert.equal(viewport.scale, 2);
        assert.equal(viewport.fitted, false);
    }
});

test('clamping keeps a large picture against the edges and centers a small one', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 400, height: 400});
    viewport.scale = 1;
    viewport.fitted = false;
    viewport.pan(1000, 1000);
    assert.equal(viewport.x, 50);
    assert.equal(viewport.y, 50);
    viewport.pan(-1000, -1000);
    assert.equal(viewport.x, -50);
    assert.equal(viewport.y, -50);
    viewport.scale = 0.5;
    viewport.pan(100, 100);
    assert.equal(viewport.x, 0);
    assert.equal(viewport.y, 0);
});

test('pan moves the picture by the given amount', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 400, height: 400});
    viewport.scale = 1;
    viewport.fitted = false;
    viewport.pan(20, 10);
    assert.equal(viewport.x, 20);
    assert.equal(viewport.y, 10);
    viewport.pan(-5, -5);
    assert.equal(viewport.x, 15);
    assert.equal(viewport.y, 5);
});

test('turn keeps the picture point in the middle of the area', () => {
    const area = {width: 300, height: 300};
    for (const quarters of [1, -1] as const) {
        const viewport = viewportAt(area, 0, false);
        const before = toPicture(pose(viewport, area), 150, 150);
        viewport.turn(quarters);
        const after = toPicture(pose(viewport, area), 150, 150);
        close(after[0], before[0], `x after ${quarters}`);
        close(after[1], before[1], `y after ${quarters}`);
        assert.equal(viewport.angle, 90 * quarters);
    }
});

test('four quarter turns bring the picture back', () => {
    const area = {width: 300, height: 300};
    const viewport = viewportAt(area, 0, false);
    const before = toPicture(pose(viewport, area), 0, 0);
    for (let i = 0; i < 4; i++)
        viewport.turn(1);
    assert.equal(viewport.angle, 360);
    assert.equal(viewport.x, 20);
    assert.equal(viewport.y, -10);
    assert.equal(viewport.scale, 1);
    const after = toPicture(pose(viewport, area), 0, 0);
    close(after[0], before[0]);
    close(after[1], before[1]);
});

test('flip mirrors the picture on the screen', () => {
    const area = {width: 300, height: 300};
    const corners: [number, number][] = [[0, 0], [500, 0], [0, 400], [500, 400]];
    for (const [angle, flipped] of ORIENTATIONS) {
        for (const axis of ['horizontal', 'vertical'] as const) {
            const viewport = viewportAt(area, angle, flipped);
            const before = corners.map(([u, v]) => toArea(pose(viewport, area), u, v));
            viewport.flip(axis);
            const after = corners.map(([u, v]) => toArea(pose(viewport, area), u, v));
            before.forEach(([x, y], i) => {
                const expected = axis === 'horizontal' ? [area.width - x, y] : [x, area.height - y];
                close(after[i][0], expected[0], `${axis} x at ${angle} ${flipped}`);
                close(after[i][1], expected[1], `${axis} y at ${angle} ${flipped}`);
            });
        }
    }
});

test('visible covers the picture inside the area and its margins', () => {
    const area = {width: 300, height: 300};
    const margins = {top: 10, right: 20, bottom: 30, left: 40};
    for (const [angle, flipped] of ORIENTATIONS) {
        const viewport = viewportAt(area, angle, flipped);
        assert.deepEqual(viewport.visible(margins), expectedVisible(pose(viewport, area), margins), `${angle} ${flipped}`);
    }
});

test('percent shows the zoom as a percentage', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 400, height: 400});
    assert.equal(viewport.percent, 75);
    viewport.scale = 1;
    assert.equal(viewport.percent, 100);
    viewport.scale = 1 / 3;
    assert.equal(viewport.percent, 33);
    viewport.setArea({width: 300, height: 300}, 2);
    assert.equal(viewport.percent, 100);
});

test('snapped puts the top left corner on a whole monitor pixel', () => {
    const area = {width: 300, height: 300};
    const density = 2;
    for (const [angle, flipped] of ORIENTATIONS) {
        const viewport = new Viewport();
        viewport.setArea(area, density);
        viewport.show({width: 400, height: 300});
        viewport.scale = 1;
        viewport.x = 0.1;
        viewport.y = 0.2;
        viewport.angle = angle;
        viewport.flipped = flipped;
        viewport.fitted = false;
        const snapped = viewport.snapped();
        assert.ok(Math.abs(snapped.x - viewport.x) < 1 / density, `x moved too far at ${angle} ${flipped}`);
        assert.ok(Math.abs(snapped.y - viewport.y) < 1 / density, `y moved too far at ${angle} ${flipped}`);
        const [u, v] = toArea({...pose(viewport, area), x: snapped.x, y: snapped.y}, 0, 0);
        close(u * density, Math.round(u * density), `corner x at ${angle} ${flipped}`);
        close(v * density, Math.round(v * density), `corner y at ${angle} ${flipped}`);
    }
});

test('actual puts one picture pixel on one monitor pixel', () => {
    const area = {width: 100, height: 100};
    const viewport = new Viewport();
    viewport.setArea(area, 2);
    viewport.show({width: 400, height: 300});
    viewport.zoomTo(2, 20, 30);
    const before = toPicture(pose(viewport, area), 20, 30);
    viewport.actual(20, 30);
    assert.equal(viewport.scale, 0.5);
    assert.equal(viewport.percent, 100);
    assert.equal(viewport.fitted, false);
    const after = toPicture(pose(viewport, area), 20, 30);
    close(after[0], before[0]);
    close(after[1], before[1]);
});

test('overflow says when the picture is larger than the area', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 400, height: 200});
    assert.deepEqual(viewport.overflow, {x: false, y: false});
    viewport.scale = 1;
    assert.deepEqual(viewport.overflow, {x: true, y: false});
    viewport.show({width: 200, height: 200});
    assert.deepEqual(viewport.overflow, {x: false, y: false});
});

test('hits says whether a point is on the picture', () => {
    const viewport = new Viewport();
    viewport.setArea({width: 300, height: 300}, 1);
    viewport.show({width: 200, height: 200});
    assert.equal(viewport.hits(150, 150), true);
    assert.equal(viewport.hits(50, 50), true);
    assert.equal(viewport.hits(49, 150), false);
    assert.equal(viewport.hits(150, 251), false);
});

test('detailFor keeps the overview when it is sharp enough', () => {
    const image = {width: 4000, height: 3000};
    const visible = {x: 0, y: 0, width: 100, height: 100};
    assert.equal(detailFor(image, visible, 1, {width: 3950, height: 3000}, null, 4096), null);
    assert.deepEqual(detailFor(image, visible, 1, {width: 3900, height: 3000}, null, 4096),
        {region: {x: 0, y: 0, width: 4000, height: 3000}, width: 4000, height: 3000});
});

test('detailFor keeps what is loaded when it covers the view', () => {
    const image = {width: 4000, height: 3000};
    const visible = {x: 100, y: 100, width: 500, height: 500};
    const have: Detail = {region: {x: 0, y: 0, width: 4000, height: 3000}, width: 4000, height: 3000};
    assert.equal(detailFor(image, visible, 1, {width: 1, height: 1}, have, 4096), null);
    assert.deepEqual(detailFor(image, visible, 1, {width: 1, height: 1}, {...have, width: 3900}, 4096),
        {region: {x: 0, y: 0, width: 4000, height: 3000}, width: 4000, height: 3000});
    assert.deepEqual(detailFor(image, visible, 1, {width: 1, height: 1},
        {region: {x: 0, y: 0, width: 500, height: 500}, width: 500, height: 500}, 4096),
        {region: {x: 0, y: 0, width: 4000, height: 3000}, width: 4000, height: 3000});
});

test('detailFor loads the whole image when it is small enough', () => {
    const visible = {x: 100, y: 100, width: 200, height: 200};
    assert.deepEqual(detailFor({width: 1000, height: 800}, visible, 1, {width: 1, height: 1}, null, 4096),
        {region: {x: 0, y: 0, width: 1000, height: 800}, width: 1000, height: 800});
    assert.deepEqual(detailFor({width: 8000, height: 6000}, visible, 0.5, {width: 1, height: 1}, null, 4096),
        {region: {x: 0, y: 0, width: 8000, height: 6000}, width: 4000, height: 3000});
});

test('detailFor loads twice the visible part when the whole image is too large', () => {
    const image = {width: 8000, height: 6000};
    const visible = {x: 3000, y: 2000, width: 1000, height: 800};
    assert.deepEqual(detailFor(image, visible, 1, {width: 1, height: 1}, null, 4096),
        {region: {x: 2500, y: 1600, width: 2000, height: 1600}, width: 2000, height: 1600});
});

test('detailFor limits the region to the box the service can fill', () => {
    const image = {width: 20000, height: 10000};
    const visible = {x: 5000, y: 2000, width: 5000, height: 4000};
    assert.deepEqual(detailFor(image, visible, 0.5, {width: 1, height: 1}, null, 4096),
        {region: {x: 3404, y: 0, width: 8192, height: 8000}, width: 4096, height: 4000});
    assert.deepEqual(detailFor({width: 4096, height: 4096}, {x: 1000, y: 1000, width: 500, height: 500}, 1,
        {width: 1, height: 1}, null, 4096),
        {region: {x: 750, y: 750, width: 1000, height: 1000}, width: 1000, height: 1000});
});

test('detailFor is content with what it asked for, also on a monitor wider than the limit', () => {
    const image = {width: 30000, height: 20000};
    for (const visible of [{x: 9000, y: 7001, width: 7680, height: 4320}, {x: 0, y: 0, width: 5001, height: 333}]) {
        for (const ratio of [0.4, 0.77, 1, 3]) {
            const detail = detailFor(image, visible, ratio, {width: 1500, height: 1000}, null, 4096)!;
            assert.ok(covers(detail, visible));
            assert.ok(detail.width <= 4096 && detail.height <= 4096);
            assert.equal(detailFor(image, visible, ratio, {width: 1500, height: 1000}, detail, 4096), null, `ratio ${ratio}`);
        }
    }
});

test('detailFor keeps the region inside the picture at the edges', () => {
    const image = {width: 8000, height: 6000};
    const visible = {x: 0, y: 0, width: 1000, height: 800};
    assert.deepEqual(detailFor(image, visible, 1, {width: 1, height: 1}, null, 4096),
        {region: {x: 0, y: 0, width: 2000, height: 1600}, width: 2000, height: 1600});
    const corner = {x: 7000, y: 5200, width: 1000, height: 800};
    assert.deepEqual(detailFor(image, corner, 1, {width: 1, height: 1}, null, 4096),
        {region: {x: 6000, y: 4400, width: 2000, height: 1600}, width: 2000, height: 1600});
});
