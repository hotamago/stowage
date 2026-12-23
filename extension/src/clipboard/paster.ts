import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import type {Scope} from '../core/scope.ts';
import type {Kind} from '../lib/item.ts';
import {pasteCombo, type Combo} from '../lib/paste.ts';

const HELD = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
    Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK;
const KEYS: Record<Combo, number[]> = {
    'ctrl-v': [Clutter.KEY_Control_L, Clutter.KEY_v],
    'ctrl-shift-v': [Clutter.KEY_Control_L, Clutter.KEY_Shift_L, Clutter.KEY_v],
    'shift-insert': [Clutter.KEY_Shift_L, Clutter.KEY_Insert],
};

/** Presses the paste shortcut of the focused app, once the menu gave the focus back. */
export class Paster {
    private readonly scope: Scope;
    private device: Clutter.VirtualInputDevice | null = null;
    private waitId = 0;

    constructor(parent: Scope) {
        this.scope = parent.child('paster');
        this.scope.add(() => {
            this.device?.run_dispose();
            this.device = null;
        });
    }

    paste(kind: Kind): void {
        let tries = 0;
        this.scope.clear(this.waitId);
        this.waitId = this.scope.timeout(20, 'focus', () => {
            const [, , held] = global.get_pointer();
            const ready = Main.modalCount === 0 && global.display.focus_window && !(held & HELD);
            if (!ready)
                return ++tries < 60;
            this.waitId = 0;
            this.press(kind);
            return false;
        });
    }

    private press(kind: Kind): void {
        const app = Shell.WindowTracker.get_default().focus_app;
        const info = app?.get_app_info();
        const id = app?.get_id() || global.display.focus_window?.get_wm_class() || '';
        const terminal = Main.inputMethod.content_purpose === Clutter.InputContentPurpose.TERMINAL;
        const keys = KEYS[terminal ? 'ctrl-shift-v' : pasteCombo(kind, info?.get_categories() ?? null, id)];
        this.device ??= global.stage.context.get_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        const send = (key: number, state: Clutter.KeyState) =>
            this.device!.notify_keyval(GLib.get_monotonic_time(), key, state);
        keys.forEach(key => send(key, Clutter.KeyState.PRESSED));
        [...keys].reverse().forEach(key => send(key, Clutter.KeyState.RELEASED));
    }
}
