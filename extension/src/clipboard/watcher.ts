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

    constructor(parent: Scope, service: ServiceClient, enabled: () => boolean) {
        this.scope = parent.child('watcher');
        this.service = service;
        this.enabled = enabled;
        this.scope.connect(this.selection, 'owner-changed',
            (_s: Meta.Selection, type: Meta.SelectionType, source: Meta.SelectionSource | null) => {
                if (type !== CLIPBOARD)
                    return;
                this.generation++;
                if (!source || source === this.own)
                    return;
                this.own = null;
                this.changed();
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
        this.selection.set_owner(CLIPBOARD, source);
    }

    /** Record what the clipboard holds already (after login, unlock, a restart of the service). */
    resync(): void {
        if (!this.own)
            this.capture(true);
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
        const offered = this.enabled() ? this.selection.get_mimetypes(CLIPBOARD) : [];
        if (!offered.length)
            return;
        const app = Shell.WindowTracker.get_default().focus_app?.get_id() ?? '';
        this.record(offered, resync ? '' : app, resync).then(outcome => {
            log.debug('recorded', outcome);
        }).catch((e: unknown) => {
            // The service comes back on its own and then asks for a resync.
            if (!(e instanceof ServiceError) || e.reason === 'failed')
                log.error('record', e);
        });
    }

    private async record(offered: string[], resync_app: string, resync: boolean): Promise<string> {
        const {generation} = this;
        const {capture, formats} = await this.service.beginCapture(offered, resync_app, resync);
        if (!formats.length)
            return 'skipped';
        if (generation !== this.generation || this.scope.destroyed) {
            // Replaced in the meantime: the newer content has its own capture.
            formats.forEach(f => quietly(() => f.pipe.close(null)));
            return this.scope.destroyed ? 'stopped' : this.service.finishCapture(capture, []);
        }
        const cancellable = new Gio.Cancellable();
        this.transfers.add(cancellable);
        const timer = this.scope.timeout(TRANSFER_TIMEOUT_MS, 'transfer', () => cancellable.cancel());
        try {
            const complete = await Promise.all(formats.map(f => this.transfer(f.mime, f.pipe, cancellable)));
            return this.scope.destroyed ? 'stopped' : await this.service.finishCapture(capture, complete);
        } finally {
            this.transfers.delete(cancellable);
            this.scope.clear(timer);
        }
    }

    private transfer(mime: string, pipe: Gio.OutputStream, cancellable: Gio.Cancellable): Promise<boolean> {
        return new Promise(resolve => {
            this.selection.transfer_async(CLIPBOARD, mime, -1, pipe, cancellable, (_s, result) => {
                let done = false;
                // Fails when the app misbehaves or the service has enough: both are normal.
                quietly(() => {
                    done = this.selection.transfer_finish(result);
                });
                // The service waits for the end of the stream.
                pipe.close_async(0, null, (_p, closed) => {
                    quietly(() => pipe.close_finish(closed));
                    resolve(done);
                });
            });
        });
    }
}
