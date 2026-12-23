import Gio from 'gi://Gio';
import type GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {quietly} from '../core/guard.ts';
import {log, nowMs} from '../core/log.ts';
import type {Scope} from '../core/scope.ts';
import {CaptureGate} from '../lib/resilience.ts';
import {ServiceError, type ServiceClient} from '../service/client.ts';

const CLIPBOARD = Meta.SelectionType.SELECTION_CLIPBOARD;
/** An app that offers content but never delivers it. */
const TRANSFER_TIMEOUT_MS = 30_000;

/** mutter puts the content of an app that went away back within the same moment. */
const RESTORE_MS = 100;

/**
 * What the last app offered. Outlives disable() on purpose: when that app
 * quits, mutter offers its content again, but without the mark that says
 * "this is a password", and the screen may have been locked in between.
 */
interface Seen {
    offered: string[];
    app: string;
    state: 'open' | 'recorded' | 'unwanted';
}
let seen: Seen | null = null;

function focusedApp(): string {
    const id = Shell.WindowTracker.get_default().focus_app?.get_id() ?? '';
    // Windows without a desktop file get a made-up id.
    return id && !id.startsWith('window:') ? id : global.display.focus_window?.get_wm_class() ?? '';
}

/**
 * Reports every clipboard change to the service and streams the formats it
 * asks for into its pipes. The bytes never pass through JavaScript.
 *
 * Apps that quit right after a copy are covered by mutter: its clipboard
 * manager keeps their content and announces itself as the new owner.
 */
export class ClipboardWatcher {
    private readonly scope: Scope;
    private readonly service: ServiceClient;
    private readonly enabled: () => boolean;
    private readonly selection = global.display.get_selection();
    private readonly gate = new CaptureGate();
    private readonly transfers = new Set<Gio.Cancellable>();
    /** What this extension put into the clipboard itself. */
    private own: Meta.SelectionSource | null = null;
    private generation = 0;
    private waitId = 0;
    private emptiedAt = -RESTORE_MS;

    constructor(parent: Scope, service: ServiceClient, enabled: () => boolean) {
        this.scope = parent.child('watcher');
        this.service = service;
        this.enabled = enabled;
        this.scope.connect(this.selection, 'owner-changed',
            (_s: Meta.Selection, type: Meta.SelectionType, source: Meta.SelectionSource | null) => {
                if (type === CLIPBOARD)
                    this.ownerChanged(source);
            });
        this.scope.add(() => {
            this.transfers.forEach(c => c.cancel());
            this.own = null;
        });
    }

    /** Put `bytes` into the clipboard without recording them again. */
    put(mime: string, bytes: GLib.Bytes): void {
        const source = Meta.SelectionSourceMemory.new(mime, bytes);
        this.own = source;
        seen = null;
        this.selection.set_owner(CLIPBOARD, source);
    }

    /** Record what the clipboard holds already (after login, unlock, a restart of the service). */
    resync(): void {
        if (!this.own && seen?.state !== 'unwanted')
            this.capture(true);
    }

    private ownerChanged(source: Meta.SelectionSource | null): void {
        if (!source) {
            this.emptiedAt = nowMs();
            return;
        }
        if (source === this.own)
            return;
        this.own = null;
        const restored = source instanceof Meta.SelectionSourceMemory && nowMs() - this.emptiedAt < RESTORE_MS;
        if (restored && seen && seen.state !== 'open')
            return;
        if (!restored)
            seen = {offered: this.selection.get_mimetypes(CLIPBOARD), app: focusedApp(), state: 'open'};
        this.generation++;
        this.changed();
    }

    private changed(): void {
        const wait = this.gate.request(nowMs());
        this.waitId = this.scope.clear(this.waitId);
        if (wait) {
            this.waitId = this.scope.timeout(wait, 'burst', () => {
                this.waitId = 0;
                this.changed();
            });
        } else {
            this.capture(false);
        }
    }

    private capture(resync: boolean): void {
        const now = seen;
        if (!this.enabled()) {
            if (now)
                now.state = 'unwanted';
            return;
        }
        const offered = this.selection.get_mimetypes(CLIPBOARD);
        if (!offered.length)
            return;
        this.record(offered, now, resync).then(outcome => {
            log.debug('recorded', outcome);
        }).catch((e: unknown) => {
            // The service comes back on its own and then asks for a resync.
            if (!(e instanceof ServiceError) || e.reason === 'failed')
                log.error('record', e);
        });
    }

    private async record(offered: string[], from: Seen | null, resync: boolean): Promise<string> {
        const {generation} = this;
        const app = from?.app ?? '';
        // Offered by mutter for an app that is gone: that app's own offer decides whether it may be read.
        if (from && from.offered.join() !== offered.join()) {
            const allowed = await this.service.beginCapture(from.offered, app, resync);
            if (!allowed.formats.length) {
                from.state = 'unwanted';
                return 'skipped';
            }
            await this.drop(allowed.capture, allowed.formats);
        }
        const {capture, formats} = await this.service.beginCapture(offered, app, resync);
        if (!formats.length) {
            if (from)
                from.state = 'unwanted';
            return 'skipped';
        }
        // Replaced in the meantime: the newer content has its own capture.
        if (generation !== this.generation || this.scope.destroyed)
            return this.drop(capture, formats);
        const cancellable = new Gio.Cancellable();
        this.transfers.add(cancellable);
        const timer = this.scope.timeout(TRANSFER_TIMEOUT_MS, 'transfer', () => cancellable.cancel());
        try {
            const complete = await Promise.all(formats.map(f => this.transfer(f.mime, f.pipe, cancellable)));
            if (this.scope.destroyed)
                return 'stopped';
            const outcome = await this.service.finishCapture(capture, complete);
            if (from && outcome !== 'incomplete')
                from.state = 'recorded';
            return outcome;
        } finally {
            this.transfers.delete(cancellable);
            this.scope.clear(timer);
        }
    }

    private async drop(capture: number, formats: {pipe: Gio.OutputStream}[]): Promise<string> {
        formats.forEach(f => quietly(() => f.pipe.close(null)));
        return this.scope.destroyed ? 'stopped' : this.service.finishCapture(capture, []);
    }

    private transfer(mime: string, pipe: Gio.OutputStream, cancellable: Gio.Cancellable): Promise<boolean> {
        return new Promise(resolve => {
            this.selection.transfer_async(CLIPBOARD, mime, -1, pipe, cancellable, (_s, result) => {
                let done = false;
                try {
                    done = this.selection.transfer_finish(result);
                } catch (e) {
                    // The app misbehaves, or the service has enough: both are normal.
                    log.debug('transfer', mime, e);
                }
                // The service waits for the end of the stream.
                pipe.close_async(0, null, (_p, closed) => {
                    quietly(() => pipe.close_finish(closed));
                    resolve(done);
                });
            });
        });
    }
}
