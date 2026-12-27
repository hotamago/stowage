/**
 * Single source of truth for every GSettings key. `npm run gen:schema` writes
 * the schema and docs/SETTINGS.md from it. Pure module (no GJS imports).
 */

interface Base {
    summary: string;
    /** Name in the service's Configure() call, with the factor to its unit. */
    service?: {key: string; type: 'u' | 't' | 'b' | 'as'; factor?: number};
}
export interface BoolSpec extends Base {type: 'b'; default: boolean}
export interface IntSpec extends Base {type: 'i'; default: number; min: number; max: number}
export interface EnumSpec extends Base {type: 's'; default: string; choices: readonly string[]}
export interface ListSpec extends Base {type: 'as'; default: readonly string[]}
export type KeySpec = BoolSpec | IntSpec | EnumSpec | ListSpec;

export const SCHEMA_ID = 'org.gnome.shell.extensions.stowage';
const MIB = 1024 * 1024;

export const SETTINGS = {
    'toggle-menu': {type: 'as', default: ['<Super>c'],
        summary: 'Shortcut that opens the clipboard history'},
    'toggle-private-mode': {type: 'as', default: [],
        summary: 'Shortcut that switches private mode on and off'},
    'open-position': {type: 's', default: 'pointer', choices: ['pointer', 'center', 'panel'],
        summary: 'Where the shortcut opens the history'},
    'show-preview': {type: 'b', default: true,
        summary: 'Show the selected entry next to the list'},
    'transparency': {type: 'i', default: 0, min: 0, max: 100,
        summary: 'How much shows through the background of the history (%, 0 = solid)'},
    'show-indicator': {type: 'b', default: true,
        summary: 'Show the icon in the top bar'},
    'paste-on-select': {type: 'b', default: true,
        summary: 'Paste into the focused window right after choosing an entry'},
    'private-mode': {type: 'b', default: false,
        summary: 'Do not record anything while this is on'},
    'move-to-top': {type: 'b', default: true, service: {key: 'move-to-top', type: 'b'},
        summary: 'Move an entry to the top when it is used again'},
    'pinned-first': {type: 'b', default: true, service: {key: 'pinned-first', type: 'b'},
        summary: 'Keep pinned entries at the top of the list'},
    'max-entries': {type: 'i', default: 500, min: 10, max: 10000, service: {key: 'max-entries', type: 'u'},
        summary: 'How many entries to keep (pinned entries are always kept)'},
    'max-total-size': {type: 'i', default: 256, min: 16, max: 4096,
        service: {key: 'max-total-bytes', type: 't', factor: MIB},
        summary: 'Space the history may use (MiB)'},
    'max-item-size': {type: 'i', default: 64, min: 1, max: 256,
        service: {key: 'max-item-bytes', type: 't', factor: MIB},
        summary: 'Contents larger than this are not recorded (MiB)'},
    'expire-days': {type: 'i', default: 0, min: 0, max: 365, service: {key: 'expire-days', type: 'u'},
        summary: 'Forget unpinned entries after this many days (0 = never)'},
    'record-images': {type: 'b', default: true, service: {key: 'images', type: 'b'},
        summary: 'Record images'},
    'record-rich-text': {type: 'b', default: true, service: {key: 'rich-text', type: 'b'},
        summary: 'Record the formatting of copied text'},
    'excluded-apps': {type: 'as', default: [], service: {key: 'excluded-apps', type: 'as'},
        summary: 'Applications (desktop file ids) that are never recorded'},
    'debug-logging': {type: 'b', default: false,
        summary: 'Verbose logging to the journal (never clipboard content)'},
} as const satisfies Record<string, KeySpec>;

export type SettingKey = keyof typeof SETTINGS;
type ValueOf<S> = S extends {type: 'b'} ? boolean
    : S extends {type: 'i'} ? number
        : S extends {type: 's'; choices: readonly (infer C)[]} ? C
            : S extends {type: 'as'} ? string[] : never;
export type SettingValue<K extends SettingKey> = ValueOf<(typeof SETTINGS)[K]>;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

/** Clamp/validate a raw value; invalid values fall back to the default. */
export function sanitize<K extends SettingKey>(key: K, raw: unknown): SettingValue<K> {
    const spec: KeySpec = SETTINGS[key];
    const pick = (): unknown => {
        switch (spec.type) {
        case 'b':
            return typeof raw === 'boolean' ? raw : spec.default;
        case 'i': {
            const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : spec.default;
            return Math.min(spec.max, Math.max(spec.min, n));
        }
        case 's':
            return typeof raw === 'string' && spec.choices.includes(raw) ? raw : spec.default;
        case 'as':
            return Array.isArray(raw) ? raw.filter(v => typeof v === 'string' && v) : [...spec.default];
        }
    };
    return pick() as SettingValue<K>;
}

export type ServiceValue = [type: 'u' | 't' | 'b' | 'as', value: number | boolean | string[]];

/** Arguments of the service's Configure() call. */
export function serviceConfig(get: <K extends SettingKey>(key: K) => SettingValue<K>): Record<string, ServiceValue> {
    const out: Record<string, ServiceValue> = {};
    for (const key of SETTING_KEYS) {
        const {service}: Base = SETTINGS[key];
        if (service) {
            const value: number | boolean | string | string[] = get(key);
            if (typeof value === 'string')
                throw new Error(`${key} has no service type`);
            out[service.key] = [service.type, typeof value === 'number' ? value * (service.factor ?? 1) : value];
        }
    }
    return out;
}
