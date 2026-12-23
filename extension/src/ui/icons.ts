import Gio from 'gi://Gio';

import type {Item} from '../lib/item.ts';
import {splitPath} from '../lib/present.ts';

/** An icon that comes with the extension. */
export function ownIcon(name: string): Gio.Icon {
    return Gio.FileIcon.new(Gio.File.new_for_uri(import.meta.url.replace(/ui\/[^/]*$/, `icons/stowage-${name}-symbolic.svg`)));
}

/** The icon of a single file by its name, e.g. the one for PDF. Looks at nothing on the disk. */
export function fileIcon(item: Item): Gio.Icon | null {
    if (item.kind !== 'files' || item.height !== 1)
        return null;
    const [type] = Gio.content_type_guess(splitPath(item.preview, '')[0], null);
    return type === 'application/octet-stream' ? null : Gio.content_type_get_icon(type);
}
