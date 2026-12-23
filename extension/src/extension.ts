/**
 * Stowage: entry point loaded by GNOME Shell.
 *
 * Keep this file tiny: all work happens in Runtime so that enable() and
 * disable() are trivially correct and symmetric. disable() must always
 * leave the shell exactly as it was (GNOME also calls it on lock screen).
 */

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {log} from './core/log.ts';
import {Runtime} from './runtime.ts';

export default class StowageExtension extends Extension {
    private runtime: Runtime | null = null;

    override enable(): void {
        try {
            this.runtime = new Runtime(this);
        } catch (e) {
            log.error('enable', e);
            this.disable();
            throw e;
        }
    }

    override disable(): void {
        const runtime = this.runtime;
        this.runtime = null;
        try {
            runtime?.destroy();
        } catch (e) {
            log.error('disable', e);
        }
    }
}
