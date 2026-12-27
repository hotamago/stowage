import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';

import {quietly} from '../core/guard.ts';
import {log} from '../core/log.ts';
import type {Scope} from '../core/scope.ts';
import {Backoff} from '../lib/resilience.ts';
import type {Filter, Item, Kind} from '../lib/item.ts';
import type {ServiceValue} from '../lib/settingsSpec.ts';
import type {Rect, Size} from '../lib/viewport.ts';

const NAME = 'io.github.hotamago.Stowage';
const PATH = '/io/github/hotamago/Stowage';
const IFACE = 'io.github.hotamago.Stowage1';

/** `missing`: not installed. `stalled`: it runs but does not answer. */
export type Link = 'connecting' | 'ready' | 'missing' | 'stalled';
export type Health = 'ok' | 'memory' | 'recovered';

export class ServiceError extends Error {
    readonly reason: 'missing' | 'stalled' | 'gone' | 'cancelled' | 'failed';

    constructor(reason: ServiceError['reason'], message: string) {
        super(message);
        this.name = 'ServiceError';
        this.reason = reason;
    }
}

interface Reply {
    value: GLib.Variant;
    fds: Gio.UnixFDList | null;
}

type Row = [number, string, string, string, boolean, number, number, number, number, boolean, boolean];

/** Shared memory that the service writes one picture after the other into. */
export interface PictureView {
    id: number;
    pixels: GLib.Bytes;
}

export interface Handlers {
    /** The service (re)started and has its configuration: record what the clipboard holds. */
    ready(): void;
    changed(): void;
    link(state: Link, health: Health): void;
}

/**
 * The only place that talks to the service. Every call is asynchronous and has
 * a timeout, so a dead or stuck service never blocks the shell. D-Bus starts
 * the service on the first call; systemd restarts it when it crashes or hangs.
 */
export class ServiceClient {
    link: Link = 'connecting';
    health: Health = 'ok';
    private readonly scope: Scope;
    private readonly handlers: Handlers;
    private readonly config: () => Record<string, ServiceValue>;
    private readonly cancellable = new Gio.Cancellable();
    private readonly backoff = new Backoff();
    private retryId = 0;
    private owner = '';

    constructor(parent: Scope, config: () => Record<string, ServiceValue>, handlers: Handlers) {
        this.scope = parent.child('service');
        this.config = config;
        this.handlers = handlers;
        const bus = Gio.DBus.session;
        const signalId = bus.signal_subscribe(NAME, IFACE, 'Changed', PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                this.health = params.get_child_value(1).get_string()[0] as Health;
                this.handlers.link(this.link, this.health);
                this.handlers.changed();
            });
        this.scope.add(() => bus.signal_unsubscribe(signalId));
        const watchId = Gio.bus_watch_name(Gio.BusType.SESSION, NAME, Gio.BusNameWatcherFlags.NONE,
            (_c, _n, owner) => this.appeared(owner), () => this.vanished());
        this.scope.add(() => Gio.bus_unwatch_name(watchId));
        this.scope.add(() => this.cancellable.cancel());
        this.connect();
    }

    // ----- connection ---------------------------------------------------------

    /** Send the configuration. This starts the service if it does not run. */
    connect(): void {
        this.retryId = this.scope.clear(this.retryId);
        const config: Record<string, GLib.Variant> = {};
        for (const [key, [type, value]] of Object.entries(this.config()))
            config[key] = new GLib.Variant(type, value as never);
        this.call('Configure', new GLib.Variant('(a{sv})', [config]), null, 10_000).then(() => {
            const again = this.link !== 'ready';
            this.backoff.reset();
            this.setLink('ready');
            if (again)
                this.handlers.ready();
        }).catch((e: unknown) => {
            if (e instanceof ServiceError && e.reason === 'cancelled')
                return;
            log.error('service', e);
            this.setLink(e instanceof ServiceError && e.reason === 'missing' ? 'missing' : 'stalled');
            this.retryId = this.scope.timeout(this.backoff.next(), 'reconnect', () => {
                this.retryId = 0;
                this.connect();
            });
        });
    }

    private setLink(link: Link): void {
        this.link = link;
        this.handlers.link(link, this.health);
    }

    private appeared(owner: string): void {
        if (this.owner === owner)
            return;
        const restarted = this.owner !== '';
        this.owner = owner;
        if (restarted || this.link !== 'connecting') {
            this.link = 'connecting';
            this.connect();
        }
    }

    private vanished(): void {
        if (!this.owner)
            return;
        this.owner = '-';
        this.setLink('connecting');
        // Give systemd the chance to restart it first.
        this.retryId ||= this.scope.timeout(1500, 'restart', () => {
            this.retryId = 0;
            this.connect();
        });
    }

    private async call(method: string, args: GLib.Variant | null, reply: string | null, timeout = 4000): Promise<Reply> {
        const bus = Gio.DBus.session;
        return new Promise((resolve, reject) => {
            bus.call_with_unix_fd_list(NAME, PATH, IFACE, method, args, reply ? new GLib.VariantType(reply) : null,
                Gio.DBusCallFlags.NONE, timeout, null, this.cancellable, (_bus, result) => {
                    try {
                        const [value, fds] = bus.call_with_unix_fd_list_finish(result);
                        resolve({value, fds: fds ?? null});
                    } catch (e) {
                        reject(this.explain(method, e));
                    }
                });
        });
    }

    private explain(method: string, error: unknown): ServiceError {
        const e = error as GLib.Error;
        // "GDBus.Error:org.freedesktop.DBus.Error.Failed: the disk is full" → "the disk is full"
        const message = `${method}: ${e.message.replace(/^GDBus\.Error:[\w.]+: /, '')}`;
        const is = (code: number) => e.matches?.(Gio.dbus_error_quark(), code) ?? false;
        if (e.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED))
            return new ServiceError('cancelled', message);
        if (is(Gio.DBusError.SERVICE_UNKNOWN) || is(Gio.DBusError.SPAWN_EXEC_FAILED) || is(Gio.DBusError.SPAWN_SERVICE_NOT_FOUND))
            return new ServiceError('missing', message);
        if (is(Gio.DBusError.FILE_NOT_FOUND))
            return new ServiceError('gone', message);
        if (e.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.TIMED_OUT) || is(Gio.DBusError.NO_REPLY) || is(Gio.DBusError.TIMEOUT)) {
            if (this.link === 'ready') {
                this.setLink('stalled');
                this.retryId ||= this.scope.timeout(this.backoff.next(), 'reconnect', () => {
                    this.retryId = 0;
                    this.connect();
                });
            }
            return new ServiceError('stalled', message);
        }
        return new ServiceError('failed', message);
    }

    // ----- recording ----------------------------------------------------------

    /** Formats to read, each with the pipe to write it to. Empty when nothing is to be recorded. */
    async beginCapture(mimetypes: string[], appId: string, resync: boolean):
        Promise<{capture: number; formats: {mime: string; pipe: GioUnix.OutputStream}[]}> {
        const {value, fds} = await this.call('BeginCapture',
            new GLib.Variant('(assb)', [mimetypes, appId, resync]), '(tsasah)');
        const [capture, , wanted, handles] = value.deepUnpack() as [number, string, string[], number[]];
        // Taken out of the list: a copy left in there would keep the pipe open
        // until the garbage collector runs, and the service waiting for its end.
        const pipes = fds?.steal_fds() ?? [];
        const formats = wanted.map((mime, i) => ({mime, pipe: GioUnix.OutputStream.new(pipes[handles[i]], true)}));
        return {capture, formats};
    }

    async finishCapture(capture: number, complete: boolean[]): Promise<string> {
        const {value} = await this.call('FinishCapture', new GLib.Variant('(tab)', [capture, complete]), '(ts)', 30_000);
        return (value.deepUnpack() as [number, string])[1];
    }

    // ----- reading ------------------------------------------------------------

    async list(query: string, filter: Filter, offset: number, limit: number): Promise<{total: number; rows: Item[]}> {
        const {value} = await this.call('List', new GLib.Variant('(ssuu)', [query, filter, offset, limit]),
            '(uta(tsssbxtuubb))');
        const [total, , rows] = value.deepUnpack() as [number, number, Row[]];
        return {
            total,
            rows: rows.map(([id, kind, preview, app, pinned, used, size, width, height, rich, current]) =>
                ({id, kind: kind as Kind, preview, app, pinned, used, size, width, height, rich, current})),
        };
    }

    /** RGBA pixels; they never become JS arrays. */
    async tiles(ids: number[], width: number, height: number): Promise<Map<number, GLib.Bytes>> {
        const {value} = await this.call('Tiles', new GLib.Variant('(atuu)', [ids, width, height]), '(a(tay))', 10_000);
        const rows = value.get_child_value(0);
        const out = new Map<number, GLib.Bytes>();
        for (let i = 0; i < rows.n_children(); i++) {
            const row = rows.get_child_value(i);
            out.set(row.get_child_value(0).get_uint64(), row.get_child_value(1).get_data_as_bytes());
        }
        return out;
    }

    async picture(id: number, maxWidth: number, maxHeight: number): Promise<{width: number; height: number; rgba: GLib.Bytes}> {
        const {value} = await this.call('Picture', new GLib.Variant('(tuu)', [id, maxWidth, maxHeight]), '(uuay)', 15_000);
        return {
            width: value.get_child_value(0).get_uint32(),
            height: value.get_child_value(1).get_uint32(),
            rgba: value.get_child_value(2).get_data_as_bytes(),
        };
    }

    async beginView(): Promise<PictureView> {
        const {value, fds} = await this.call('BeginView', null, '(tth)', 15_000);
        const [id, , handle] = value.deepUnpack() as [number, number, number];
        const fd = fds!.steal_fds()[handle];
        try {
            return {id, pixels: GLib.MappedFile.new_from_fd(fd, false).get_bytes()};
        } finally {
            quietly(() => GLib.close(fd));
        }
    }

    /** Fills the memory of the view, so the answer has to be used before the next question. An empty `region` is all of it. */
    async viewPicture(view: number, id: number, region: Rect, maxWidth: number, maxHeight: number): Promise<{full: Size; part: Size}> {
        const {x, y, width, height} = region;
        const {value} = await this.call('ViewPicture',
            new GLib.Variant('(tt(uuuu)(uu))', [view, id, [x, y, width, height], [maxWidth, maxHeight]]), '(uuuu)', 15_000);
        const [fullWidth, fullHeight, partWidth, partHeight] = value.deepUnpack() as [number, number, number, number];
        return {full: {width: fullWidth, height: fullHeight}, part: {width: partWidth, height: partHeight}};
    }

    /** Goes out even while the extension is being turned off, and nobody waits for the answer. */
    endView(view: number): void {
        Gio.DBus.session.call(NAME, PATH, IFACE, 'EndView', new GLib.Variant('(t)', [view]), null,
            Gio.DBusCallFlags.NO_AUTO_START, -1, null, null);
    }

    async text(id: number, maxChars: number): Promise<{text: string; complete: boolean}> {
        const {value} = await this.call('Text', new GLib.Variant('(tu)', [id, maxChars]), '(sb)');
        const [text, complete] = value.deepUnpack() as [string, boolean];
        return {text, complete};
    }

    /** Content of an entry, mapped from the service's sealed memory file: nothing is copied. */
    async open(id: number, rich: boolean): Promise<{mime: string; bytes: GLib.Bytes}> {
        const {value, fds} = await this.call('Open', new GLib.Variant('(tbb)', [id, rich, true]), '(sth)', 15_000);
        const [mime, , handle] = value.deepUnpack() as [string, number, number];
        const fd = fds!.steal_fds()[handle];
        try {
            return {mime, bytes: GLib.MappedFile.new_from_fd(fd, false).get_bytes()};
        } finally {
            quietly(() => GLib.close(fd));
        }
    }

    // ----- changing -----------------------------------------------------------

    async setPinned(id: number, pinned: boolean): Promise<void> {
        await this.call('SetPinned', new GLib.Variant('(atb)', [[id], pinned]), null);
    }

    /** `current`: the clipboard still holds something that was deleted. */
    async remove(id: number): Promise<{count: number; current: boolean}> {
        return this.removed(await this.call('Delete', new GLib.Variant('(at)', [[id]]), '(ub)'));
    }

    async clear(): Promise<{count: number; current: boolean}> {
        return this.removed(await this.call('Clear', new GLib.Variant('(b)', [false]), '(ub)', 15_000));
    }

    async undo(): Promise<void> {
        await this.call('Undo', null, '(u)');
    }

    private removed({value}: Reply): {count: number; current: boolean} {
        const [count, current] = value.deepUnpack() as [number, boolean];
        return {count, current};
    }
}
