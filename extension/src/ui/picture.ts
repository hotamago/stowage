import type Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import St from 'gi://St';

/**
 * Pixels of the monitor per unit of the stage. Not Clutter's resource scale:
 * that one is still 1 before the menu was painted for the first time.
 */
export function density(monitor = global.display.get_current_monitor()): number {
    const theme = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    return Math.max(1, global.display.get_monitor_scale(monitor) / theme);
}

export const ONE_PIXEL = new GLib.Bytes(new Uint8Array(4));

/** For an actor that gets its pixels later, and others again and again. */
export function emptyContent(): Clutter.Content {
    return St.ImageContent.new_with_preferred_size(1, 1);
}

/** Upload RGBA pixels as a texture. */
export function pictureContent(rgba: GLib.Bytes, width: number, height: number): Clutter.Content {
    const content = St.ImageContent.new_with_preferred_size(width, height) as St.ImageContent;
    const context = global.stage.context.get_backend().get_cogl_context();
    content.set_bytes(context, rgba, Cogl.PixelFormat.RGBA_8888, width, height, width * 4);
    return content;
}

/** Row pictures by entry id; the ones not used for the longest time go first. */
export class TileCache {
    private readonly tiles = new Map<number, Clutter.Content | null>();

    /** Undefined: not loaded. Null: there is no picture. */
    get(id: number): Clutter.Content | null | undefined {
        const tile = this.tiles.get(id);
        if (tile !== undefined) {
            this.tiles.delete(id);
            this.tiles.set(id, tile);
        }
        return tile;
    }

    set(id: number, tile: Clutter.Content | null): void {
        this.tiles.set(id, tile);
        for (const old of this.tiles.keys()) {
            if (this.tiles.size <= 48)
                break;
            this.tiles.delete(old);
        }
    }

    clear(): void {
        this.tiles.clear();
    }
}
