/** An entry of the history as the service lists it (docs/DBUS.md). */

export type Kind = 'text' | 'code' | 'command' | 'address' | 'email' | 'link' | 'color' | 'files' | 'image';
export const FILTERS = ['all', 'pinned', 'text', 'links', 'images', 'files'] as const;
export type Filter = (typeof FILTERS)[number];

export interface Item {
    id: number;
    kind: Kind;
    preview: string;
    app: string;
    pinned: boolean;
    /** Last use, ms since 1970. */
    used: number;
    size: number;
    /** Pixels of an image, otherwise 0. */
    width: number;
    /** Pixels of an image, lines of a text, number of files. 0: unknown. */
    height: number;
    /** Has HTML formatting. */
    rich: boolean;
    /** The clipboard holds it now. */
    current: boolean;
}
