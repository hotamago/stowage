import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import type * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {quietly} from '../core/guard.ts';
import type {Scope} from '../core/scope.ts';

export type OpenAt = 'pointer' | 'center' | 'panel';

/** The icon in the top bar and the menu that holds the history. */
export class Indicator extends PanelMenu.Button {
    static {
        GObject.registerClass({GTypeName: 'StowageIndicator'}, this);
    }

    private icon!: St.Icon;
    /** Invisible actor the menu points at when it does not open at the icon. */
    private anchor!: Clutter.Actor;

    static create(scope: Scope): Indicator {
        const indicator = new Indicator(0.5, 'Stowage', false);
        indicator.icon = new St.Icon({icon_name: 'edit-paste-symbolic', style_class: 'system-status-icon'});
        indicator.add_child(indicator.icon);
        indicator.anchor = new Clutter.Actor({width: 1, height: 1, opacity: 0});
        Main.uiGroup.add_child(indicator.anchor);
        const menu = indicator.popup;
        menu.actor.add_style_class_name('stowage-menu');
        scope.connect(menu, 'menu-closed', () => indicator.pointAt(indicator));
        scope.add(() => indicator.release());
        return indicator;
    }

    get popup(): PopupMenu.PopupMenu {
        return this.menu as PopupMenu.PopupMenu;
    }

    private pointAt(actor: Clutter.Actor): void {
        (this.popup as unknown as {sourceActor: Clutter.Actor}).sourceActor = actor;
    }

    openAt(where: OpenAt): void {
        if (this.popup.isOpen)
            return;
        if (where !== 'panel' || !this.container.visible) {
            const [px, py] = global.get_pointer();
            const area = Main.layoutManager.getWorkAreaForMonitor(global.display.get_current_monitor());
            const inside = px >= area.x && px < area.x + area.width && py >= area.y && py < area.y + area.height;
            const [x, y] = where === 'pointer' && inside ? [px, py]
                : [area.x + Math.round(area.width / 2), area.y + Math.round(area.height / 8)];
            // The box moves sideways to stay on the screen, but not up.
            const lowest = area.y + area.height - this.popup.actor.get_preferred_height(-1)[1];
            this.anchor.set_position(x, Math.max(area.y, Math.min(y, lowest)));
            this.pointAt(this.anchor);
        }
        this.popup.open(BoxPointer.PopupAnimation.FULL);
    }

    setState(isPrivate: boolean, offline: boolean): void {
        this.icon.icon_name = isPrivate ? 'view-conceal-symbolic' : 'edit-paste-symbolic';
        this.icon.opacity = offline ? 110 : 255;
    }

    private release(): void {
        const menu = this.popup;
        quietly(() => menu.close(BoxPointer.PopupAnimation.NONE));
        this.pointAt(this);
        // The panel connects to the menu with connectObject(). A menu is not a
        // GObject, so nothing ever undoes that and every disable() (each screen
        // lock) would keep the whole menu alive.
        (menu as unknown as {disconnectObject(o: unknown): void}).disconnectObject(Main.panel);
        this.anchor.destroy();
        this.destroy();
    }
}
