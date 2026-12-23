/** Text shown to the user. `_` is gettext, passed in so this stays testable. */

export type Translate = (message: string) => string;

export function formatSize(bytes: number): string {
    if (bytes < 1000)
        return `${bytes} B`;
    const units = ['kB', 'MB', 'GB'];
    let value = bytes / 1000;
    let unit = 0;
    while (value >= 999.5 && unit < units.length - 1) {
        value /= 1000;
        unit++;
    }
    return `${value < 10 ? value.toFixed(1).replace(/\.0$/, '') : Math.round(value)} ${units[unit]}`;
}

export function formatAge(then: number, now: number, _: Translate): string {
    const minutes = Math.floor(Math.max(0, now - then) / 60_000);
    if (minutes < 1)
        return _('Just now');
    if (minutes < 60)
        return _('%d min ago').replace('%d', String(minutes));
    if (minutes < 24 * 60)
        return _('%d h ago').replace('%d', String(Math.floor(minutes / 60)));
    return _('%d d ago').replace('%d', String(Math.floor(minutes / 1440)));
}

/** The same for the narrow column of the list. Empty for the last minute. */
export function shortAge(then: number, now: number, _: Translate): string {
    const minutes = Math.floor(Math.max(0, now - then) / 60_000);
    if (minutes < 1)
        return '';
    if (minutes < 60)
        return _('%d min').replace('%d', String(minutes));
    if (minutes < 24 * 60)
        return _('%d h').replace('%d', String(Math.floor(minutes / 60)));
    return _('%d d').replace('%d', String(Math.floor(minutes / 1440)));
}

const fold = (c: string) => c.normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();

export function escapeMarkup(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Pango markup with the words of `query` in bold. Folds like the service:
 * "tieng" marks "Tiếng". `text` is a short preview, never the content.
 */
export function highlight(text: string, query: string): string {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (!words.length)
        return escapeMarkup(text);
    const chars = [...text];
    let folded = '';
    const origin: number[] = [];
    chars.forEach((c, i) => {
        for (const f of fold(c)) {
            for (let unit = 0; unit < f.length; unit++)
                origin.push(i);
            folded += f;
        }
    });
    const marked = new Uint8Array(chars.length);
    for (const word of words) {
        for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + word.length))
            marked.fill(1, origin[at], origin[at + word.length - 1] + 1);
    }
    let out = '';
    chars.forEach((c, i) => {
        if (marked[i] && !marked[i - 1])
            out += '<b>';
        out += escapeMarkup(c);
        // Combining marks belong to the letter before them.
        if (marked[i] && !marked[i + 1])
            out += '</b>';
    });
    return out;
}
