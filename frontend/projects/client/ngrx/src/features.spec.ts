import {afterEach, describe, expect, it} from 'vitest';
import {inject, InjectionToken, signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {signalStore} from '@ngrx/signals';
import {Observable, of, Subject} from 'rxjs';
import {ConnectionError, ConnectionState, GrpcError, GrpcStatus, NG_GO_RPC_CLIENT, NgGoRpcClient, provideNgGoRpc} from 'nggorpc';
import {withRpcConnection, withRpcStream} from 'nggorpc/ngrx';

/** One Subject per issued call, recording its input and whether it is still subscribed. */
class Calls<T, I = void> {
    readonly issued: { input: I; subject: Subject<T>; active: boolean }[] = [];

    readonly call = (input: I): Observable<T> => new Observable<T>((observer) => {
        const entry = {input, subject: new Subject<T>(), active: true};
        this.issued.push(entry);
        const sub = entry.subject.subscribe(observer);
        return () => {
            entry.active = false;
            sub.unsubscribe();
        };
    });

    get last() {
        return this.issued[this.issued.length - 1];
    }
}

const CALLS = new InjectionToken<Calls<number, string>>('CALLS');

describe('withRpcConnection', () => {
    afterEach(() => TestBed.resetTestingModule());

    it('exposes the injected client connection', () => {
        TestBed.configureTestingModule({providers: [provideNgGoRpc()]});
        const Store = signalStore(withRpcConnection());
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);
        const client = TestBed.inject(NG_GO_RPC_CLIENT);

        expect(store.connectionState).toBe(client.connectionState);
        expect(store.connectionState()).toBe(ConnectionState.Disconnected);
        expect(store.isConnected()).toBe(false);
        expect(store.isAuthFailed()).toBe(false);
        expect(store.reconnectAttempt()).toBe(0);
        expect(store.connectionError()).toBeNull();
        expect(store.rpcTransport()).toBeNull();
    });

    it('reads a client given by a factory', () => {
        const client = new NgGoRpcClient();
        const state = signal(ConnectionState.Connected);
        const error: ConnectionError = {kind: 'closed', code: 1006, reason: '', timestamp: 1};
        const fake = Object.assign(Object.create(client) as NgGoRpcClient, {
            connectionState: state,
            lastError: signal(error),
        });
        const Store = signalStore(withRpcConnection({client: () => fake}));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);

        expect(store.isConnected()).toBe(true);
        expect(store.connectionError()).toBe(error);
        state.set(ConnectionState.AuthFailed);
        expect(store.isAuthFailed()).toBe(true);
        expect(store.isConnected()).toBe(false);
    });
});

describe('withRpcStream', () => {
    afterEach(() => TestBed.resetTestingModule());

    function setup() {
        const calls = new Calls<number, string>();
        TestBed.configureTestingModule({providers: [{provide: CALLS, useValue: calls}]});
        return calls;
    }

    it('drives value, status and error from the latest message', () => {
        const calls = setup();
        const Store = signalStore(withRpcStream('ticks', () => {
            const c = inject(CALLS);
            return {stream: (topic: string) => c.call(topic)};
        }));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);

        expect(store.ticks()).toBeUndefined();
        expect(store.ticksStatus()).toBe('idle');
        expect(store.ticksError()).toBeUndefined();

        store.startTicks('prices');
        expect(calls.last.input).toBe('prices');
        expect(store.ticksStatus()).toBe('loading');

        calls.last.subject.next(1);
        calls.last.subject.next(2);
        expect(store.ticks()).toBe(2);
        expect(store.ticksStatus()).toBe('streaming');

        calls.last.subject.complete();
        expect(store.ticksStatus()).toBe('complete');
        expect(store.ticks()).toBe(2);
    });

    it('stores decoded messages with a non-empty bytes field (typed arrays cannot be frozen)', () => {
        const calls = new Calls<{ id: string; blob: Uint8Array }, string>();
        const BLOBS = new InjectionToken<typeof calls>('BLOBS');
        const Store = signalStore(withRpcStream('file', () => {
            const c = inject(BLOBS);
            return {stream: (id: string) => c.call(id)};
        }));
        TestBed.configureTestingModule({providers: [{provide: BLOBS, useValue: calls}, Store]});
        const store = TestBed.inject(Store);

        store.startFile('a');
        const message = {id: 'a', blob: new Uint8Array([1, 2, 3])};
        expect(() => calls.last.subject.next(message)).not.toThrow();
        expect(store.fileStatus()).toBe('streaming');
        expect(store.file()).toBe(message);
        expect([...store.file()!.blob]).toEqual([1, 2, 3]);
    });

    it('folds messages with reduce, starting from initialValue per call', () => {
        const calls = setup();
        const Store = signalStore(withRpcStream('count', () => {
            const c = inject(CALLS);
            return {stream: (topic: string) => c.call(topic), reduce: (n: number, m: number) => n + m, initialValue: 100};
        }));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);

        expect(store.count()).toBe(100);
        store.startCount('a');
        calls.last.subject.next(1);
        calls.last.subject.next(2);
        expect(store.count()).toBe(103);

        store.startCount('b');
        expect(calls.issued[0].active).toBe(false);
        expect(store.count()).toBe(100);
    });

    it('records a failure and keeps the method usable', () => {
        const calls = setup();
        const Store = signalStore(withRpcStream('feed', () => {
            const c = inject(CALLS);
            return {stream: (topic: string) => c.call(topic)};
        }));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);

        store.startFeed('x');
        calls.last.subject.next(5);
        const error = new GrpcError(GrpcStatus.NOT_FOUND, 'gone');
        calls.last.subject.error(error);
        expect(store.feedStatus()).toBe('error');
        expect(store.feedError()).toBe(error);
        expect(store.feed()).toBe(5);

        store.startFeed('y');
        expect(store.feedStatus()).toBe('loading');
        expect(store.feedError()).toBeUndefined();
        expect(store.feed()).toBeUndefined();
    });

    it('reports a stream factory that throws as an error', () => {
        const Store = signalStore(withRpcStream('bad', () => ({
            stream: (): Observable<number> => {
                throw new Error('wrong method kind');
            },
        })));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);
        store.startBad();
        expect(store.badStatus()).toBe('error');
        expect(store.badError()).toEqual(new Error('wrong method kind'));
        // Still subscribed: the next input issues again.
        store.startBad();
        expect(store.badStatus()).toBe('error');
    });

    it('follows a signal input, cancelling the running call on each change', () => {
        const calls = setup();
        const Store = signalStore(withRpcStream('quotes', () => {
            const c = inject(CALLS);
            return {stream: (topic: string) => c.call(topic)};
        }));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);
        const topic = signal('a');

        store.startQuotes(topic);
        TestBed.tick();
        expect(calls.last.input).toBe('a');
        topic.set('b');
        TestBed.tick();
        expect(calls.issued.length).toBe(2);
        expect(calls.issued[0].active).toBe(false);
        expect(calls.last.input).toBe('b');
    });

    it('stop cancels the running call and goes idle', () => {
        const calls = setup();
        const Store = signalStore(withRpcStream('ticks', () => {
            const c = inject(CALLS);
            return {stream: (topic: string) => c.call(topic)};
        }));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);

        store.stopTicks(); // nothing running
        expect(store.ticksStatus()).toBe('idle');

        store.startTicks('t');
        calls.last.subject.next(9);
        store.stopTicks();
        expect(calls.last.active).toBe(false);
        expect(store.ticksStatus()).toBe('idle');
        expect(store.ticks()).toBe(9);

        store.startTicks('t');
        expect(calls.issued.length).toBe(2);
        expect(calls.last.active).toBe(true);
    });

    it('keeps a completed status on stop', () => {
        const Store = signalStore(withRpcStream('once', () => ({stream: () => of(1)})));
        TestBed.configureTestingModule({providers: [Store]});
        const store = TestBed.inject(Store);
        store.startOnce();
        expect(store.onceStatus()).toBe('complete');
        store.stopOnce();
        expect(store.onceStatus()).toBe('complete');
    });

    it('cancels the running call when the store is destroyed', () => {
        const calls = setup();
        const Store = signalStore(withRpcStream('ticks', () => {
            const c = inject(CALLS);
            return {stream: (topic: string) => c.call(topic)};
        }));
        TestBed.configureTestingModule({providers: [Store]});
        TestBed.inject(Store).startTicks('t');
        expect(calls.last.active).toBe(true);
        TestBed.resetTestingModule();
        expect(calls.last.active).toBe(false);
    });
});
