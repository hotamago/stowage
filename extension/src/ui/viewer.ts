import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Spinner} from 'resource:///org/gnome/shell/ui/animation.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ease} from '../core/ease.ts';
import {quietly, reportError} from '../core/guard.ts';
import type {Scope} from '../core/scope.ts';
import {Gallery} from '../lib/gallery.ts';
import type {Item} from '../lib/item.ts';
import {formatAge} from '../lib/text.ts';
import {covers, detailFor, Viewport, type Detail, type Size} from '../lib/viewport.ts';
import {ServiceError, type PictureView, type ServiceClient} from '../service/client.ts';
import {density, emptyContent, ONE_PIXEL} from './picture.ts';
import {describe, iconButton} from './row.ts';

/** Room around the fitted picture for the two bars, logical pixels. */
const MARGINS = {top: 60, right: 24, bottom: 84, left: 24};
/** Longest side of what the service sends at once. */
const LIMIT = 4096;
const ZOOM_STEP = 1.25;
const EASE_MS = 140;
const SETTLE_MS = 70;

export interface ViewerActions {
    choose(item: Item, rich: boolean): void;
    remove(item: Item): void;
    undo(): void;
    pastes(): boolean;
    /** It is gone. `item`: the picture that was on show last. */
    closed(item: Item): void;
}

/**
 * One picture on the whole monitor: zoom, move, turn, go to the next one. The shell never has the picture itself, only two
 * textures: the whole picture as large as the monitor shows it, and the visible part with every pixel once it is zoomed.
 * The service writes both into the same piece of shared memory, so looking at a hundred pictures leaves nothing behind for
 * the garbage collector.
 */
export class Viewer extends St.Widget {
    static {
        GObject.registerClass({GTypeName: 'StowageViewer'}, this);
    }

    private scope!: Scope;
    private service!: ServiceClient;
    private callbacks!: ViewerActions;
    private readonly viewport = new Viewport();
    private gallery!: Gallery<Item>;
    /** The picture asked for, and the one whose pixels are on show. */
    private item!: Item;
    private shown: Item | null = null;

    private canvas!: St.Widget;
    /** Has the size of the picture in its own pixels; everything else is done by its transformation. */
    private holder!: St.Widget;
    /** Checkerboard behind transparent pictures. */
    private paper!: St.Widget;
    private overview!: Clutter.Actor;
    private part!: Clutter.Actor;
    private spinner!: Spinner;
    private message!: St.Label;
    private info!: St.Label;
    private counter!: St.Label;
    private percent!: St.Label;
    private previous!: St.Button;
    private next!: St.Button;

    private view: Promise<PictureView> | null = null;
    private overviewSize: Size = {width: 0, height: 0};
    private detail: Detail | null = null;
    private density = 1;
    private busy = false;
    private failures = 0;
    /** The view rested for a moment: worth loading every pixel. */
    private rested = false;
    private settleId = 0;
    private pinchScale = 1;
    private lastClick = 0;

    /** `query`: what the history is searched for. The viewer goes through the pictures that match. */
    static open(parent: Scope, service: ServiceClient, item: Item, query: string, over: Clutter.Actor, callbacks: ViewerActions): Viewer {
        const viewer = new Viewer({
            style_class: 'stowage-viewer',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            can_focus: true,
            accessible_name: _('Picture'),
        });
        viewer.scope = parent.child('viewer');
        viewer.scope.own(viewer);
        viewer.scope.add(() => viewer.release());
        viewer.service = service;
        viewer.callbacks = callbacks;
        viewer.item = item;
        viewer.gallery = new Gallery((offset, limit) => service.list(query, 'images', offset, limit));
        viewer.build();
        const {x, y, width, height, index} = Main.layoutManager.findMonitorForActor(over) ?? Main.layoutManager.primaryMonitor!;
        viewer.set_position(x, y);
        viewer.set_size(width, height);
        viewer.density = density(index);
        const {left, right, top, bottom} = viewer.margins;
        viewer.viewport.setArea({width: width - left - right, height: height - top - bottom}, viewer.density);
        Main.uiGroup.add_child(viewer);
        // On top of the grab of the menu, which stays open below.
        const grab = Main.pushModal(viewer, {actionMode: Shell.ActionMode.POPUP});
        viewer.scope.add(() => Main.popModal(grab));
        viewer.scope.connect(Main.layoutManager, 'monitors-changed', () => viewer.close());
        viewer.opacity = 0;
        ease(viewer, {opacity: 255, duration: EASE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        viewer.display(item);
        viewer.locate();
        return viewer;
    }

    close(): void {
        const {scope, callbacks, item} = this;
        if (scope.destroyed)
            return;
        scope.destroy();
        callbacks.closed(item);
    }

    private release(): void {
        const {service, view} = this;
        // The wrappers of the textures stay until the next garbage collection. Their pixels need not.
        quietly(() => [this.overview, this.part].forEach(actor => this.upload(actor, ONE_PIXEL, 1, 1)));
        view?.then(({id}) => service.endView(id)).catch(() => {});
    }

    /** The history changed: the picture may have moved, or be deleted. */
    locate(): void {
        this.follow(this.gallery.find(this.item.id).then(item => item ? this.display(item) : this.close()));
    }

    // ----- construction -------------------------------------------------------

    private build(): void {
        const {CENTER, START, END, FILL} = Clutter.ActorAlign;
        this.canvas = new St.Widget({
            layout_manager: new Clutter.FixedLayout(), reactive: true, clip_to_allocation: true, x_expand: true, y_expand: true,
            x_align: FILL, y_align: FILL,
        });
        this.holder = new St.Widget({layout_manager: new Clutter.FixedLayout(), visible: false});
        this.holder.set_pivot_point(0.5, 0.5);
        this.paper = new St.Widget({style_class: 'stowage-viewer-paper'});
        this.overview = new Clutter.Actor({content: emptyContent()});
        this.part = new Clutter.Actor({content: emptyContent(), visible: false});
        [this.paper, this.overview, this.part].forEach(child => this.holder.add_child(child));
        this.canvas.add_child(this.holder);

        this.spinner = new Spinner(32, {animate: true, hideOnStop: true});
        this.spinner.x_align = CENTER;
        this.spinner.y_align = CENTER;
        this.message = new St.Label({style_class: 'stowage-viewer-message', x_align: CENTER, y_align: CENTER, visible: false});
        this.info = new St.Label({style_class: 'stowage-viewer-bar stowage-viewer-info', x_align: CENTER, y_align: START, y_expand: true});

        this.counter = new St.Label({style_class: 'stowage-viewer-number', y_align: CENTER});
        this.percent = new St.Label({style_class: 'stowage-viewer-number', y_align: CENTER});
        this.previous = iconButton('go-previous-symbolic', _('Previous picture'), () => this.go(-1));
        this.next = iconButton('go-next-symbolic', _('Next picture'), () => this.go(1));
        const use = new St.Button({
            style_class: 'stowage-viewer-use', label: this.callbacks.pastes() ? _('Paste') : _('Copy'), y_align: CENTER,
        });
        use.connect('clicked', () => this.callbacks.choose(this.item, false));
        const line = () => new St.Widget({style_class: 'stowage-viewer-line', y_align: CENTER});
        // Reactive, so that a click between two buttons does not reach the picture.
        const bar = new St.BoxLayout({style_class: 'stowage-viewer-bar', x_align: CENTER, y_align: END, y_expand: true, reactive: true});
        [
            this.previous, this.counter, this.next, line(),
            iconButton('zoom-out-symbolic', _('Zoom out'), () => this.zoom(1 / ZOOM_STEP)),
            this.percent,
            iconButton('zoom-in-symbolic', _('Zoom in'), () => this.zoom(ZOOM_STEP)),
            iconButton('zoom-fit-best-symbolic', _('Whole picture'), () => this.fit()),
            iconButton('zoom-original-symbolic', _('Original size'), () => this.actual()),
            line(),
            iconButton('object-rotate-left-symbolic', _('Rotate left'), () => this.turn(-1)),
            iconButton('object-rotate-right-symbolic', _('Rotate right'), () => this.turn(1)),
            iconButton('object-flip-horizontal-symbolic', _('Mirror'), () => this.flip('horizontal')),
            line(), use,
            iconButton('window-close-symbolic', _('Close'), () => this.close()),
        ].forEach(child => bar.add_child(child));
        [this.canvas, this.spinner, this.message, this.info, bar].forEach(child => this.add_child(child));

        const pan = new Clutter.PanGesture();
        this.scope.connect(pan, 'pan-update', () => {
            const delta = pan.get_delta();
            this.viewport.pan(delta.get_x(), delta.get_y());
            this.canvas.cursor_type = Clutter.CursorType.GRABBING;
            this.place(0);
        });
        for (const end of ['end', 'cancel'])
            this.scope.connect(pan, end, () => this.showCursor());
        this.canvas.add_action(pan);
        const click = new Clutter.ClickGesture();
        this.scope.connect(click, 'recognize', () => this.clicked(click.get_coords_abs()));
        this.canvas.add_action(click);
        this.scope.connect(this.canvas, 'scroll-event', (_a: unknown, event: Clutter.Event) => this.scrolled(event), Clutter.EVENT_STOP);
        this.scope.connect(this.canvas, 'event', (_a: unknown, event: Clutter.Event) => this.pinched(event), Clutter.EVENT_PROPAGATE);
    }

    private get margins(): typeof MARGINS {
        const {scale_factor: unit} = St.ThemeContext.get_for_stage(global.stage);
        return {top: MARGINS.top * unit, right: MARGINS.right * unit, bottom: MARGINS.bottom * unit, left: MARGINS.left * unit};
    }

    // ----- which picture ------------------------------------------------------

    private go(by: number): void {
        this.follow(this.gallery.step(by).then(item => item && this.display(item)));
    }

    private follow(done: Promise<unknown>): void {
        done.catch((e: unknown) => {
            if (!(e instanceof ServiceError && e.reason === 'cancelled'))
                reportError('pictures', e);
        });
    }

    private display(item: Item): void {
        if (this.scope.destroyed)
            return;
        const other = item.id !== this.item.id;
        this.item = item;
        this.info.text = describe(item, item.preview, formatAge(item.used, Date.now(), _));
        const {index, total} = this.gallery;
        this.counter.text = index >= 0 ? `${index + 1} / ${total}` : '';
        for (const [button, able] of [[this.previous, index > 0], [this.next, index >= 0 && index < total - 1]] as const) {
            button.reactive = able;
            button.opacity = able ? 255 : 90;
        }
        if (other)
            this.failures = 0;
        this.work();
    }

    // ----- pixels -------------------------------------------------------------

    /**
     * Load what is missing, one thing after the other: all of it goes through the same piece of memory. What was asked
     * for in the meantime and is no longer wanted is never loaded.
     */
    private work(): void {
        if (this.busy || this.scope.destroyed)
            return;
        this.busy = true;
        this.load().catch((e: unknown) => this.failed(e)).finally(() => {
            this.busy = false;
            if (!this.scope.destroyed && this.missing())
                this.work();
        });
    }

    private missing(): boolean {
        return this.failures < 2 && (this.shown?.id !== this.item.id || (this.rested && this.wantedDetail() !== null));
    }

    private async load(): Promise<void> {
        if (!this.missing())
            return;
        const {item} = this;
        const {id, pixels} = await (this.view ??= this.service.beginView());
        if (this.scope.destroyed)
            return;
        const detail = this.shown?.id === item.id ? this.wantedDetail() : null;
        if (!detail) {
            this.spinner.play();
            const {width, height} = this.viewport.area;
            const whole = {x: 0, y: 0, width: 0, height: 0};
            const {full, part} = await this.service.viewPicture(id, item.id, whole, Math.ceil(width * this.density), Math.ceil(height * this.density));
            if (this.scope.destroyed)
                return;
            this.upload(this.overview, pixels, part.width, part.height);
            this.overviewSize = part;
            this.shown = item;
            this.present(full);
        } else {
            const {region, width, height} = detail;
            const {part} = await this.service.viewPicture(id, item.id, region, width, height);
            if (this.scope.destroyed)
                return;
            this.upload(this.part, pixels, part.width, part.height);
            this.detail = detail;
            this.part.set_position(region.x, region.y);
            this.part.set_size(region.width, region.height);
            this.part.show();
            this.settle();
        }
        this.failures = 0;
    }

    private upload(actor: Clutter.Actor, pixels: GLib.Bytes, width: number, height: number): void {
        const context = global.stage.context.get_backend().get_cogl_context();
        (actor.content as St.ImageContent).set_bytes(context, pixels, Cogl.PixelFormat.RGBA_8888_PRE, width, height, width * 4);
    }

    private wantedDetail(): Detail | null {
        const {margins, viewport} = this;
        const visible = viewport.visible(margins);
        return visible && detailFor(viewport.image, visible, viewport.scale * this.density, this.overviewSize, this.detail, LIMIT);
    }

    private failed(error: unknown): void {
        if (this.scope.destroyed || (error instanceof ServiceError && error.reason === 'cancelled'))
            return;
        // The service may have been restarted: once more with a new view.
        this.view = null;
        if (++this.failures < 2)
            return;
        // Deleted while it was on show: the change of the history that comes with it leads on to the next one.
        if (!(error instanceof ServiceError && error.reason === 'gone'))
            reportError('picture', error);
        this.spinner.stop();
        this.holder.hide();
        this.shown = null;
        this.message.text = _('This picture cannot be shown');
        this.message.show();
    }

    // ----- where it stands ----------------------------------------------------

    private present(full: Size): void {
        this.spinner.stop();
        this.message.hide();
        this.detail = null;
        this.part.hide();
        this.viewport.show(full);
        const {left, top} = this.margins;
        const {width, height} = this.viewport.area;
        this.holder.set_position(left + (width - full.width) / 2, top + (height - full.height) / 2);
        for (const actor of [this.holder, this.overview])
            actor.set_size(full.width, full.height);
        this.holder.show();
        this.place(0);
        this.settle();
    }

    /** Move the picture to where the viewport says. */
    private place(duration: number): void {
        const {holder, viewport} = this;
        const {x, y} = viewport.snapped();
        const target = {
            translation_x: x,
            translation_y: y,
            scale_x: viewport.flipped ? -viewport.scale : viewport.scale,
            scale_y: viewport.scale,
            rotation_angle_z: viewport.angle,
        };
        holder.remove_all_transitions();
        // On the way there more of the picture may be on show than at the end.
        this.overview.show();
        if (duration)
            ease(holder, {...target, duration, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        else
            Object.assign(holder, target);
        this.percent.text = `${viewport.percent}%`;
        this.showCursor();
        this.rested = false;
        this.settleId ||= this.scope.timeout(duration + SETTLE_MS, 'settle', () => {
            this.settleId = 0;
            this.settle();
        });
    }

    /** Things that are not worth doing for every step of a movement. */
    private settle(): void {
        const {viewport, detail} = this;
        this.rested = true;
        const crisp = (loaded: number, of: number) => loaded >= of && viewport.scale * this.density >= 2
            ? Clutter.ScalingFilter.NEAREST : Clutter.ScalingFilter.LINEAR;
        this.overview.set_content_scaling_filters(Clutter.ScalingFilter.LINEAR, crisp(this.overviewSize.width, viewport.image.width));
        if (detail)
            this.part.set_content_scaling_filters(Clutter.ScalingFilter.LINEAR, crisp(detail.width, detail.region.width));
        // Two half transparent pictures on top of each other look different from one.
        const visible = viewport.visible(this.margins);
        this.overview.visible = !(detail && visible && covers(detail, visible));
        // The checks keep their size on the screen.
        const {width, height} = viewport.image;
        this.paper.set_size(width * viewport.scale, height * viewport.scale);
        this.paper.set_scale(1 / viewport.scale, 1 / viewport.scale);
        this.work();
    }

    private showCursor(): void {
        const {x, y} = this.viewport.overflow;
        this.canvas.cursor_type = x || y ? Clutter.CursorType.GRAB : Clutter.CursorType.DEFAULT;
    }

    // ----- actions ------------------------------------------------------------

    /** From coordinates on the stage to the area of the viewport. */
    private local(x: number, y: number): [x: number, y: number] {
        const {left, top} = this.margins;
        return [x - this.x - left, y - this.y - top];
    }

    private get middle(): [x: number, y: number] {
        const {width, height} = this.viewport.area;
        return [width / 2, height / 2];
    }

    private zoom(factor: number, at = this.middle, duration = EASE_MS): void {
        this.viewport.zoomBy(factor, ...at);
        this.place(duration);
    }

    private fit(): void {
        this.viewport.fit();
        this.place(EASE_MS);
    }

    private actual(at = this.middle): void {
        this.viewport.actual(...at);
        this.place(EASE_MS);
    }

    private turn(quarters: 1 | -1): void {
        this.viewport.turn(quarters);
        this.place(EASE_MS);
    }

    private flip(axis: 'horizontal' | 'vertical'): void {
        this.viewport.flip(axis);
        this.place(0);
    }

    private pan(x: number, y: number): void {
        const {width, height} = this.viewport.area;
        this.viewport.pan(x * width / 6, y * height / 6);
        this.place(EASE_MS);
    }

    private clicked(point: {x: number; y: number}): void {
        const at = this.local(point.x, point.y);
        if (this.shown && !this.viewport.hits(...at)) {
            this.close();
            return;
        }
        const now = GLib.get_monotonic_time() / 1000;
        const double = now - this.lastClick < Clutter.Settings.get_default().double_click_time;
        this.lastClick = double ? 0 : now;
        if (!double)
            return;
        if (this.viewport.fitted)
            this.actual(at);
        else
            this.fit();
    }

    private scrolled(event: Clutter.Event): boolean {
        // The shell sends every turn of a wheel twice: smooth, and as a click for those who only know clicks.
        if ((event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED) !== 0)
            return Clutter.EVENT_STOP;
        const {UP, DOWN, SMOOTH} = Clutter.ScrollDirection;
        const direction = event.get_scroll_direction();
        const down = direction === SMOOTH ? event.get_scroll_delta()[1] : direction === DOWN ? 1 : direction === UP ? -1 : 0;
        const finger = event.get_scroll_source() === Clutter.ScrollSource.FINGER;
        if (down)
            this.zoom(ZOOM_STEP ** -down, this.local(...event.get_coords()), finger ? 0 : EASE_MS);
        return Clutter.EVENT_STOP;
    }

    private pinched(event: Clutter.Event): boolean {
        if (event.type() !== Clutter.EventType.TOUCHPAD_PINCH)
            return Clutter.EVENT_PROPAGATE;
        if (event.get_gesture_phase() === Clutter.TouchpadGesturePhase.BEGIN)
            this.pinchScale = this.viewport.scale;
        if (event.get_gesture_phase() === Clutter.TouchpadGesturePhase.UPDATE) {
            this.viewport.zoomTo(this.pinchScale * event.get_gesture_pinch_scale(), ...this.local(...event.get_coords()));
            this.place(0);
        }
        return Clutter.EVENT_STOP;
    }

    override vfunc_key_press_event(event: Clutter.Event): boolean {
        const shift = (event.get_state() & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const {x: wide, y: tall} = this.viewport.overflow;
        // Shift and Caps Lock make other letters of them.
        const symbol = event.get_key_symbol();
        switch (symbol >= Clutter.KEY_A && symbol <= Clutter.KEY_Z ? symbol + Clutter.KEY_a - Clutter.KEY_A : symbol) {
        case Clutter.KEY_Escape:
        case Clutter.KEY_o:
            this.close();
            break;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            this.callbacks.choose(this.item, false);
            break;
        case Clutter.KEY_plus:
        case Clutter.KEY_equal:
        case Clutter.KEY_KP_Add:
            this.zoom(ZOOM_STEP);
            break;
        case Clutter.KEY_minus:
        case Clutter.KEY_KP_Subtract:
            this.zoom(1 / ZOOM_STEP);
            break;
        case Clutter.KEY_0:
        case Clutter.KEY_KP_0:
            this.fit();
            break;
        case Clutter.KEY_1:
        case Clutter.KEY_KP_1:
            this.actual();
            break;
        // The arrows move a picture that is larger than the monitor, and otherwise go through the pictures.
        case Clutter.KEY_Left:
            if (wide)
                this.pan(1, 0);
            else
                this.go(-1);
            break;
        case Clutter.KEY_Right:
            if (wide)
                this.pan(-1, 0);
            else
                this.go(1);
            break;
        case Clutter.KEY_Up:
            if (tall)
                this.pan(0, 1);
            break;
        case Clutter.KEY_Down:
            if (tall)
                this.pan(0, -1);
            break;
        case Clutter.KEY_Page_Up:
            this.go(-1);
            break;
        case Clutter.KEY_Page_Down:
            this.go(1);
            break;
        case Clutter.KEY_r:
            this.turn(shift ? -1 : 1);
            break;
        case Clutter.KEY_h:
            this.flip('horizontal');
            break;
        case Clutter.KEY_v:
            this.flip('vertical');
            break;
        case Clutter.KEY_Delete:
            this.callbacks.remove(this.item);
            break;
        case Clutter.KEY_z:
            this.callbacks.undo();
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
        return Clutter.EVENT_STOP;
    }
}
