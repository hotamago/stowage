import St from 'gi://St';

import type {Scope} from '../core/scope.ts';
import {withSurface} from '../lib/surface.ts';

/**
 * The background of the menu. The one of the shell theme cannot be relied on: Blur my Shell and see-through themes take
 * it away from every menu, and then the text is only as readable as the window that happens to be behind it.
 */
export class Surface {
    private readonly box: St.Widget;
    private readonly transparency: () => number;

    constructor(scope: Scope, box: St.Widget, transparency: () => number) {
        this.box = box;
        this.transparency = transparency;
        // Also comes when the shell switches between dark and light, which changes the color.
        scope.connect(box, 'style-changed', () => this.paint());
    }

    paint(): void {
        const {box} = this;
        if (!box.get_stage())
            return;
        const [found, color] = box.get_theme_node().lookup_color('-stowage-surface', false);
        if (!found)
            return;
        const alpha = St.Settings.get().high_contrast ? 1 : 1 - this.transparency() / 100;
        const style = withSurface(box.style, [color.red, color.green, color.blue, alpha]);
        if (style !== box.style)
            box.style = style;
    }
}
