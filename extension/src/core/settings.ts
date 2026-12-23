import type Gio from 'gi://Gio';

import {SETTINGS, sanitize, serviceConfig, type SettingKey, type SettingValue, type ServiceValue} from '../lib/settingsSpec.ts';
import type {Scope} from './scope.ts';

/** Typed view over the extension's Gio.Settings; every value is checked by settingsSpec. */
export class Settings {
    readonly gsettings: Gio.Settings;

    constructor(gsettings: Gio.Settings) {
        this.gsettings = gsettings;
    }

    get<K extends SettingKey>(key: K): SettingValue<K> {
        const read = {
            b: () => this.gsettings.get_boolean(key),
            i: () => this.gsettings.get_int(key),
            s: () => this.gsettings.get_string(key),
            as: () => this.gsettings.get_strv(key),
        }[SETTINGS[key].type];
        return sanitize(key, read());
    }

    setBoolean(key: 'private-mode', value: boolean): void {
        this.gsettings.set_boolean(key, value);
    }

    forService(): Record<string, ServiceValue> {
        return serviceConfig(key => this.get(key));
    }

    /** `callback` gets the keys changed in the same main loop iteration (dconf writes arrive in bursts). */
    watch(scope: Scope, callback: (keys: ReadonlySet<SettingKey>) => void): void {
        const pending = new Set<SettingKey>();
        let idleId = 0;
        scope.connect(this.gsettings, 'changed', (_s: Gio.Settings, key: string) => {
            if (!(key in SETTINGS))
                return;
            pending.add(key as SettingKey);
            idleId ||= scope.idle('settings', () => {
                idleId = 0;
                const keys = new Set(pending);
                pending.clear();
                callback(keys);
            });
        });
    }
}
