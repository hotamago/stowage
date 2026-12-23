/** An entry of the history as the service lists it (docs/DBUS.md). */

export type Kind = 'text' | 'link' | 'color' | 'files' | 'image';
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
    width: number;
    height: number;
    /** Has HTML formatting. */
    rich: boolean;
    /** The clipboard holds it now. */
    current: boolean;
}
