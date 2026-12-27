/** Geometry of a picture shown in an area: fitted, zoomed, dragged, turned by quarter turns, mirrored. */

export interface Size {width: number; height: number}
export interface Rect extends Size {x: number; y: number}

const COS = [1, 0, -1, 0];
const SIN = [0, 1, 0, -1];

/** The angle equal to `angle` modulo 360 that is nearest to `old`, so that an animation takes the short way. */
function nearest(angle: number, old: number): number {
    return old + ((((angle - old) % 360) + 540) % 360 - 180);
}

export class Viewport {
    /** Picture in its own pixels. */
    image: Size = {width: 1, height: 1};
    /** Units of the stage per pixel of the picture. */
    scale = 1;
    /** Center of the picture, from the center of the area, in units. */
    x = 0;
    y = 0;
    /** Clockwise, in degrees. Keeps counting past 360 so that an animation takes the short way. */
    angle = 0;
    /** Mirrored left to right BEFORE it is turned. */
    flipped = false;
    /** The whole picture is on show and stays so when the area changes or the picture is turned. */
    fitted = true;
    /** Where the picture is fitted into, in units. */
    area: Size = {width: 0, height: 0};
    private density = 1;

    /** `density`: pixels of the monitor per unit of the stage. */
    setArea(area: Size, density: number): void {
        this.area = {width: area.width, height: area.height};
        this.density = density;
        if (this.fitted)
            this.fit();
        else
            this.clamp();
    }

    /** New picture: upright, not mirrored, fitted. */
    show(image: Size): void {
        this.image = {width: image.width, height: image.height};
        this.angle = 0;
        this.flipped = false;
        this.fit();
    }

    fit(): void {
        this.scale = this.fitScale;
        this.x = 0;
        this.y = 0;
        this.fitted = true;
    }

    /** The point `px, py` (from the area's top left corner) stays where it is. */
    zoomTo(scale: number, px: number, py: number): void {
        const next = Math.min(this.maxScale, Math.max(this.minScale, scale));
        const ratio = this.scale > 0 ? next / this.scale : 1;
        this.x = px - this.area.width / 2 - ratio * (px - this.area.width / 2 - this.x);
        this.y = py - this.area.height / 2 - ratio * (py - this.area.height / 2 - this.y);
        this.scale = next;
        this.fitted = Math.abs(next - this.fitScale) <= 1e-6 * Math.max(next, this.fitScale);
        this.clamp();
    }

    zoomBy(factor: number, px: number, py: number): void {
        this.zoomTo(this.scale * factor, px, py);
    }

    /** One pixel of the picture on one pixel of the monitor. */
    actual(px: number, py: number): void {
        this.zoomTo(1 / this.density, px, py);
    }

    pan(dx: number, dy: number): void {
        this.x += dx;
        this.y += dy;
        this.clamp();
    }

    /** Around the center of the area: what is in the middle stays there. */
    turn(quarters: 1 | -1): void {
        this.angle += 90 * quarters;
        if (this.fitted) {
            this.fit();
            return;
        }
        const scale = Math.max(this.scale, this.minScale);
        const ratio = scale / this.scale;
        const x = quarters === 1 ? -ratio * this.y : ratio * this.y;
        const y = quarters === 1 ? ratio * this.x : -ratio * this.x;
        this.x = x;
        this.y = y;
        this.scale = scale;
        this.clamp();
    }

    /** Mirrors what is on the screen, whatever the angle. */
    flip(axis: 'horizontal' | 'vertical'): void {
        if (axis === 'horizontal') {
            this.angle = nearest(-this.angle, this.angle);
            this.x = -this.x;
        } else {
            this.angle = nearest(180 - this.angle, this.angle);
            this.y = -this.y;
        }
        this.flipped = !this.flipped;
        this.clamp();
    }

    /** Whole turned picture inside the area, but never larger than 1 pixel : 1 pixel. */
    get fitScale(): number {
        const [width, height] = this.turned;
        return Math.min(this.area.width / width, this.area.height / height, 1 / this.density);
    }

    get minScale(): number {
        return Math.min(this.fitScale, 1 / this.density);
    }

    get maxScale(): number {
        return 32 / this.density;
    }

    get percent(): number {
        return Math.round(this.scale * this.density * 100);
    }

    /** The picture is larger than the area in this direction. */
    get overflow(): {x: boolean; y: boolean} {
        const [width, height] = this.turned;
        return {x: width * this.scale > this.area.width, y: height * this.scale > this.area.height};
    }

    /** Is this point (from the area's top left corner) on the picture? */
    hits(px: number, py: number): boolean {
        const [u, v] = this.fromArea(px, py);
        return u >= 0 && u <= this.image.width && v >= 0 && v <= this.image.height;
    }

    /** Part of the picture inside the area widened by `margins` (units); whole pixels, clamped; null if none. */
    visible(margins: {top: number; right: number; bottom: number; left: number}): Rect | null {
        if (this.scale <= 0)
            return null;
        const corners = [
            this.fromArea(-margins.left, -margins.top),
            this.fromArea(this.area.width + margins.right, -margins.top),
            this.fromArea(-margins.left, this.area.height + margins.bottom),
            this.fromArea(this.area.width + margins.right, this.area.height + margins.bottom),
        ];
        const xs = corners.map(corner => corner[0]);
        const ys = corners.map(corner => corner[1]);
        const x = Math.max(0, Math.floor(Math.min(...xs)));
        const y = Math.max(0, Math.floor(Math.min(...ys)));
        const right = Math.min(this.image.width, Math.ceil(Math.max(...xs)));
        const bottom = Math.min(this.image.height, Math.ceil(Math.max(...ys)));
        if (right <= x || bottom <= y)
            return null;
        return {x, y, width: right - x, height: bottom - y};
    }

    /** x, y moved by less than one monitor pixel to put the top left corner of the picture on a whole monitor pixel. */
    snapped(): {x: number; y: number} {
        const [u, v] = this.toArea(0, 0);
        const px = u * this.density;
        const py = v * this.density;
        return {x: this.x + (Math.round(px) - px) / this.density, y: this.y + (Math.round(py) - py) / this.density};
    }

    /** Size of the picture on the stage, in picture pixels, after the turn. */
    private get turned(): [number, number] {
        if (Math.round(this.angle / 90) % 2 === 0)
            return [this.image.width, this.image.height];
        return [this.image.height, this.image.width];
    }

    /** Cos and sin of the angle, which is always a multiple of 90. */
    private get cosSin(): [number, number] {
        const quarter = ((Math.round(this.angle / 90) % 4) + 4) % 4;
        return [COS[quarter], SIN[quarter]];
    }

    /** Picture pixel to area units, from the area's top left corner. */
    private toArea(u: number, v: number): [number, number] {
        const [cos, sin] = this.cosSin;
        const mx = this.flipped ? this.image.width / 2 - u : u - this.image.width / 2;
        const my = v - this.image.height / 2;
        return [
            this.area.width / 2 + this.x + this.scale * (cos * mx - sin * my),
            this.area.height / 2 + this.y + this.scale * (sin * mx + cos * my),
        ];
    }

    /** Area units to picture pixel; the inverse of `toArea`. */
    private fromArea(px: number, py: number): [number, number] {
        const [cos, sin] = this.cosSin;
        const ux = (px - this.area.width / 2 - this.x) / this.scale;
        const uy = (py - this.area.height / 2 - this.y) / this.scale;
        const mx = cos * ux + sin * uy;
        const my = -sin * ux + cos * uy;
        return [this.image.width / 2 + (this.flipped ? -mx : mx), this.image.height / 2 + my];
    }

    /** Center a picture that fits, otherwise keep its edges against the area's. */
    private clamp(): void {
        const [width, height] = this.turned;
        const roomX = (width * this.scale - this.area.width) / 2;
        const roomY = (height * this.scale - this.area.height) / 2;
        this.x = roomX > 0 ? Math.min(roomX, Math.max(-roomX, this.x)) : 0;
        this.y = roomY > 0 ? Math.min(roomY, Math.max(-roomY, this.y)) : 0;
    }
}

/** A part of the picture that is loaded, or asked for. `width`, `height`: pixels it has, or may have at most. */
export interface Detail extends Size {region: Rect}

/** Is everything that is on show in the loaded part? */
export function covers({region}: Detail, visible: Rect): boolean {
    return region.x <= visible.x && region.y <= visible.y &&
        region.x + region.width >= visible.x + visible.width && region.y + region.height >= visible.y + visible.height;
}

/**
 * What to load so that the picture is as sharp as the monitor can show it, or null if what is there is enough.
 * `ratio`: pixels of the monitor per pixel of the picture. `overview`: size of the small version of the whole picture that is
 * always there. `have`: the part asked for last. `limit`: longest side of what is loaded at once.
 */
export function detailFor(
    image: Size, visible: Rect, ratio: number, overview: Size, have: Detail | null, limit: number,
): Detail | null {
    // On a monitor wider than the limit the visible part comes a little coarser, but whole.
    const needed = Math.min(1, ratio, limit / visible.width, limit / visible.height);
    if (overview.width >= image.width * needed * 0.98)
        return null;
    if (have && covers(have, visible) && have.width >= have.region.width * needed * 0.98)
        return null;
    const wholeWidth = Math.max(1, Math.ceil(image.width * needed));
    const wholeHeight = Math.max(1, Math.ceil(image.height * needed));
    if (wholeWidth <= limit && wholeHeight <= limit && wholeWidth * wholeHeight <= 16_000_000)
        return {region: {x: 0, y: 0, width: image.width, height: image.height}, width: wholeWidth, height: wholeHeight};
    // Twice the visible part, no wider than the box the service can fill, with the visible part in the middle.
    const width = Math.min(visible.width * 2, limit / needed, image.width);
    const height = Math.min(visible.height * 2, limit / needed, image.height);
    const x = Math.max(0, Math.min(visible.x + visible.width / 2 - width / 2, image.width - width));
    const y = Math.max(0, Math.min(visible.y + visible.height / 2 - height / 2, image.height - height));
    const region = {
        x: Math.floor(x),
        y: Math.floor(y),
        width: Math.ceil(x + width) - Math.floor(x),
        height: Math.ceil(y + height) - Math.floor(y),
    };
    return {
        region,
        width: Math.min(limit, Math.max(1, Math.ceil(region.width * needed))),
        height: Math.min(limit, Math.max(1, Math.ceil(region.height * needed))),
    };
}
