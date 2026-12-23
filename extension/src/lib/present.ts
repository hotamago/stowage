/** What the list and the preview say about an entry. Pure: gettext is passed in. */

import type {Item} from './item.ts';
import {escapeMarkup, formatSize, highlight, shortAge, type Translate} from './text.ts';

export type Plural = (one: string, many: string, count: number) => string;

const dim = (markup: string) => markup && `<span alpha="60%">${markup}</span>`;

/** "https://www.gnome.org/a?b" → ["gnome.org", "/a?b"] */
export function splitLink(url: string): [host: string, rest: string] {
    const [, host, rest] = /^(?:[a-z]+:(?:\/\/)?)?(?:www\.)?([^\/?#]*)(.*)$/is.exec(url) ?? ['', url, ''];
    return host ? [host, rest === '/' ? '' : rest] : [url, ''];
}

export function splitPath(path: string, home: string): [name: string, folder: string] {
    const bare = path.replace(/(?<=.)\/+$/, '');
    const cut = bare.lastIndexOf('/');
    const folder = bare.slice(0, Math.max(cut, cut === 0 && bare.length > 1 ? 1 : 0));
    const short = home && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder;
    return [bare.slice(cut + 1) || bare, short];
}

export function kindName(item: Item, _: Translate): string {
    if (item.kind === 'files' && item.height === 1)
        return _('File');
    return {
        text: _('Text'), code: _('Code'), command: _('Command'), address: _('Address'), email: _('Email'),
        link: _('Link'), color: _('Color'), files: _('Files'), image: _('Image'),
    }[item.kind];
}

/** Pango markup of the first line of a row. */
export function title(item: Item, query: string): string {
    if (item.kind === 'link') {
        const [host, rest] = splitLink(item.preview);
        return highlight(host, query) + dim(highlight(rest, query));
    }
    return highlight(item.kind === 'files' && item.height === 1 ? splitPath(item.preview, '')[0] : item.preview, query);
}

/** Number of files or lines, size, folder: whatever tells this entry from the next. */
export function facts(item: Item, home: string, plural: Plural): string[] {
    const count = (one: string, many: string) => plural(one, many, item.height).replace('%d', String(item.height));
    const size = formatSize(item.size);
    switch (item.kind) {
    case 'image':
        return [size];
    case 'files':
        return item.height === 1 ? [splitPath(item.preview, home)[1]] : item.height ? [count('%d file', '%d files')] : [];
    default:
        return [
            ...item.height > 1 ? [count('%d line', '%d lines')] : [],
            ...item.size >= 1000 ? [size] : [],
        ];
    }
}

/** Age of a row, only where it differs from the row above. */
export function rowAge(item: Item, above: Item | undefined, now: number, _: Translate): string {
    if (item.pinned)
        return '';
    const age = shortAge(item.used, now, _);
    return above && !above.pinned && shortAge(above.used, now, _) === age ? '' : age;
}

/** Pango markup of the text in the preview. */
export function bodyMarkup(item: Item, text: string, home: string): string {
    if (item.kind === 'link') {
        const [host] = splitLink(text.trim());
        return `<span size="140%" weight="bold">${escapeMarkup(host)}</span>\n${dim(escapeMarkup(text.trim()))}`;
    }
    if (item.kind === 'files') {
        return text.split('\n').filter(Boolean).map(path => {
            const [name, folder] = splitPath(path, home);
            return `<b>${escapeMarkup(name)}</b>\n${dim(escapeMarkup(folder))}`;
        }).join('\n');
    }
    return escapeMarkup(text);
}

/** Style classes of that text: code in a fixed-width font, short things large. */
export function bodyStyle(item: Item, text: string): string {
    const fixed = ['code', 'command', 'address', 'color'].includes(item.kind);
    const large = !['link', 'files', 'code'].includes(item.kind) && text.length <= 60 && !text.trim().includes('\n');
    return `${fixed ? ' stowage-fixed' : ''}${large ? ' stowage-large' : ''}`;
}

/** The usual ways to write a color. Channels 0 … 255. */
export function colorForms(red: number, green: number, blue: number, alpha: number): string[] {
    const hex = (v: number) => v.toString(16).padStart(2, '0');
    const [r, g, b] = [red / 255, green / 255, blue / 255];
    const [max, min] = [Math.max(r, g, b), Math.min(r, g, b)];
    const [light, range] = [(max + min) / 2, max - min];
    const saturation = range ? range / (1 - Math.abs(2 * light - 1)) : 0;
    let hue = 0;
    if (range)
        hue = max === r ? ((g - b) / range + 6) % 6 : max === g ? (b - r) / range + 2 : (r - g) / range + 4;
    const percent = (v: number) => `${Math.round(v * 100)}%`;
    const opaque = alpha === 255;
    const a = opaque ? '' : `, ${Number((alpha / 255).toFixed(2))}`;
    return [
        `#${hex(red)}${hex(green)}${hex(blue)}${opaque ? '' : hex(alpha)}`,
        `rgb${opaque ? '' : 'a'}(${red}, ${green}, ${blue}${a})`,
        `hsl${opaque ? '' : 'a'}(${Math.round(hue * 60)}, ${percent(saturation)}, ${percent(light)}${a})`,
    ];
}
