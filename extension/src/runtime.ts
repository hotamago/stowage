import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import type {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ClipboardWatcher} from './clipboard/watcher.ts';
import {Paster} from './clipboard/paster.ts';
import {guard, reportError} from './core/guard.ts';
import {setDebugLogging} from './core/log.ts';
import type {Scope} from './core/scope.ts';
import {Settings} from './core/settings.ts';
import type {Item} from './lib/item.ts';
import {SETTINGS, type SettingKey} from './lib/settingsSpec.ts';
import {ServiceClient, ServiceError} from './service/client.ts';
import {Indicator} from './ui/indicator.ts';
import {Surface} from './ui/surface.ts';
import {HistoryView} from './ui/view.ts';

const WEBSITE = 'https://github.com/hotamago/stowage#install';

/** Everything between enable() and disable(). */
export class Runtime {
    private readonly scope: Scope;
    private readonly settings: Settings;
    private readonly service: ServiceClient;
    private readonly watcher: ClipboardWatcher;
    private readonly paster: Paster;
    private readonly indicator: Indicator;
    private readonly surface: Surface;
    private readonly view: HistoryView;

    constructor(extension: Extension, scope: Scope) {
        this.scope = scope;
        this.settings = new Settings(extension.getSettings());
        setDebugLogging(this.settings.get('debug-logging'));

        this.indicator = Indicator.create(this.scope);
        this.service = new ServiceClient(this.scope, () => this.settings.forService(), {
            ready: () => this.watcher.resync(),
            changed: () => this.view.changed(),
            link: () => this.showState(),
        });
        this.watcher = new ClipboardWatcher(this.scope, this.service, () => !this.isPrivate());
        this.paster = new Paster(this.scope);
        this.view = HistoryView.create(this.scope, this.service, {
            choose: (item, rich) => this.choose(item, rich),
            clearClipboard: () => this.watcher.put('text/plain;charset=utf-8', new GLib.Bytes(new Uint8Array())),
            settings: () => {
                this.close();
                extension.openPreferences();
            },
            setPrivate: on => this.settings.setBoolean('private-mode', on),
            isPrivate: () => this.isPrivate(),
            wantsPreview: () => this.settings.get('show-preview'),
            pastes: () => this.settings.get('paste-on-select'),
            retry: () => this.service.connect(),
            openWebsite: () => {
                this.close();
                Gio.AppInfo.launch_default_for_uri_async(WEBSITE, global.create_app_launch_context(0, -1), null, null);
            },
        });
        const menu = this.indicator.popup;
        this.surface = new Surface(this.scope, menu.box, () => this.settings.get('transparency'));
        menu.box.add_child(this.view);
        this.scope.connect(menu, 'open-state-changed', (_m: unknown, open: boolean) => {
            if (open) {
                this.view.activate();
                this.scope.idle('focus', () => this.view.focus());
                if (this.service.link !== 'ready')
                    this.service.connect();
            } else {
                // Before the menu gives its grab back: that of the viewer is on top of it.
                this.view.leave();
            }
        });
        this.scope.connect(menu, 'menu-closed', () => this.view.deactivate());
        // The menu manager closes on Escape before any actor sees the key. It
        // gets connected by addToStatusArea() below, so this handler comes first.
        this.scope.connect(menu.actor, 'captured-event', (_a: unknown, event: Clutter.Event) =>
            event.type() === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape && this.view.back(),
        false);

        this.indicator.container.visible = this.settings.get('show-indicator');
        Main.panel.addToStatusArea(extension.uuid, this.indicator);
        this.bindKey('toggle-menu', () => this.toggle());
        this.bindKey('toggle-private-mode', () => this.settings.setBoolean('private-mode', !this.isPrivate()));
        this.settings.watch(this.scope, keys => this.settingsChanged(keys));
        this.showState();
    }

    private isPrivate(): boolean {
        return this.settings.get('private-mode');
    }

    private bindKey(name: 'toggle-menu' | 'toggle-private-mode', run: () => void): void {
        Main.wm.addKeybinding(name, this.settings.gsettings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP, guard(name, run));
        this.scope.add(() => Main.wm.removeKeybinding(name));
    }

    private settingsChanged(keys: ReadonlySet<SettingKey>): void {
        setDebugLogging(this.settings.get('debug-logging'));
        if (keys.has('show-indicator'))
            this.indicator.container.visible = this.settings.get('show-indicator');
        if (keys.has('private-mode'))
            this.showState();
        if (keys.has('transparency'))
            this.surface.paint();
        if ([...keys].some(key => 'service' in SETTINGS[key]))
            this.service.connect();
    }

    private showState(): void {
        // The service reports its state while this object is still being built.
        if (!this.view)
            return;
        const {link} = this.service;
        this.indicator.setState(this.isPrivate(), link === 'missing' || link === 'stalled');
        this.view.refresh();
    }

    private toggle(): void {
        if (this.indicator.popup.isOpen) {
            this.close();
        } else {
            // The size decides where it fits.
            this.view.layOut();
            this.indicator.openAt(this.settings.get('open-position'));
        }
    }

    private close(): void {
        this.indicator.popup.close(BoxPointer.PopupAnimation.FULL);
    }

    private choose(item: Item, rich: boolean): void {
        const paste = this.settings.get('paste-on-select');
        this.close();
        this.service.open(item.id, rich && item.rich).then(({mime, bytes}) => {
            if (this.scope.destroyed)
                return;
            this.watcher.put(mime, bytes);
            if (paste)
                this.paster.paste(item.kind);
        }).catch((e: unknown) => {
            if (e instanceof ServiceError && e.reason === 'cancelled')
                return;
            reportError('choose', e);
            Main.notify('Stowage', (e as Error).message);
        });
    }
}
