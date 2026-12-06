import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {throwError} from 'rxjs';
import {NgGoRpcClient, NgGoRpcConfig} from './client';
import {decodeFrame, encodeFrame, Frame, FrameFlags} from './frame';
import {GrpcError, GrpcStatus} from './errors';
import {ConnectionState, ResilientStreamContext} from './rpc-client';
import {resilientStream as createResilientStream} from './resilient';
import {signal} from '@angular/core';

class FakeSocket {
    static instances: FakeSocket[] = [];
    readyState = 0;
    protocol = '';
    binaryType = 'blob';
    sent: Frame[] = [];
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;

    constructor(public url: string) {
        FakeSocket.instances.push(this);
    }

    send(data: Uint8Array): void {
        this.sent.push(decodeFrame(new Uint8Array(data).buffer));
    }

    close(): void {
        this.readyState = 3;
    }

    open(): void {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
    }

    drop(code = 1006, reason = ''): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', {code, reason}));
    }

    receive(streamId: number, flags: number, payload: Uint8Array | string = new Uint8Array(0)): void {
        const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
        this.onmessage?.(new MessageEvent('message', {data: encodeFrame(streamId, flags, bytes).buffer}));
    }

    /** Request payloads of the DATA frames this socket carried, in order. */
    requests(): number[][] {
        return this.sent.filter((f) => f.flags & FrameFlags.DATA).map((f) => [...f.payload]);
    }

    rpcs(): Frame[] {
        return this.sent.filter((f) => f.flags === FrameFlags.HEADERS && f.streamId !== 0);
    }
}

const TRAILERS = FrameFlags.TRAILERS | FrameFlags.EOS;
const latest = () => FakeSocket.instances[FakeSocket.instances.length - 1];

describe('resilientStream', () => {
    let client: NgGoRpcClient;
    let lastSeenSeq: number;
    let contexts: ResilientStreamContext[];
    let received: number[];
    let errors: unknown[];
    let completed: boolean;

    beforeEach(() => {
        vi.useFakeTimers();
        FakeSocket.instances = [];
        vi.stubGlobal('WebSocket', Object.assign(FakeSocket, {OPEN: 1}));
        lastSeenSeq = 0;
        contexts = [];
        received = [];
        errors = [];
        completed = false;
    });

    afterEach(() => {
        client?.disconnect();
        vi.unstubAllGlobals();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    function connect(config: NgGoRpcConfig = {}): void {
        client = new NgGoRpcClient({streamWindowSize: 0, baseReconnectDelay: 1000, maxReconnectDelay: 8000, ...config});
        client.connect('ws://t/ws', true);
        latest().open();
    }

    /** The last_seen_seq pattern: each request carries the last sequence seen. */
    function watch(options?: Parameters<NgGoRpcClient['resilientStream']>[3]) {
        return client.resilientStream('feed.Feed', 'Watch', (ctx) => {
            contexts.push(ctx);
            return new Uint8Array([lastSeenSeq]);
        }, options).subscribe({
            next: (message) => {
                lastSeenSeq = message[0];
                received.push(message[0]);
            },
            error: (e) => errors.push(e),
            complete: () => (completed = true),
        });
    }

    it('re-issues after a reconnect with a fresh request, on the same subscription', () => {
        connect();
        watch();
        latest().receive(1, FrameFlags.DATA, new Uint8Array([5]));
        latest().receive(1, FrameFlags.DATA, new Uint8Array([6]));
        latest().drop();

        // Re-issued at once, and queued while the connection is down.
        expect(contexts).toEqual([{attempt: 0}, {attempt: 1}]);
        vi.advanceTimersByTime(1000);
        latest().open();
        expect(latest().requests()).toEqual([[6]]);
        latest().receive(1, FrameFlags.DATA, new Uint8Array([7]));
        expect(received).toEqual([5, 6, 7]);
        expect(errors).toEqual([]);
    });

    it('is re-issued once per outage however many attempts the reconnect takes', () => {
        connect();
        watch();
        latest().drop();
        for (let i = 0; i < 4; i++) {
            vi.advanceTimersByTime(10_000);
            latest().drop();
        }
        vi.advanceTimersByTime(10_000);
        latest().open();
        expect(contexts.length).toBe(2);
        expect(latest().rpcs().length).toBe(1);
    });

    it('re-issues after reconnect() too', () => {
        connect();
        watch();
        client.reconnect();
        latest().open();
        expect(latest().rpcs().length).toBe(1);
        expect(contexts).toEqual([{attempt: 0}, {attempt: 1}]);
    });

    it('stops with the error after disconnect()', () => {
        connect();
        watch();
        client.disconnect();
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost')]);
        expect(contexts.length).toBe(1);
    });

    it('stops when the connection is lost with reconnection disabled', () => {
        client = new NgGoRpcClient({streamWindowSize: 0});
        client.connect('ws://t/ws', false);
        latest().open();
        watch();
        latest().drop();
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost')]);
        expect(contexts.length).toBe(1);
    });

    it('stops with UNAUTHENTICATED when the session is revoked', () => {
        vi.spyOn(console, 'warn').mockReturnValue(undefined);
        connect();
        watch();
        latest().drop(1008, 'revoked');
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAUTHENTICATED, 'Authentication failed (close code 1008)')]);
        expect(contexts.length).toBe(1);
    });

    it('propagates a status not in retryOn, and re-issues one that is', () => {
        connect();
        watch({retryOn: [GrpcStatus.UNAVAILABLE, GrpcStatus.INTERNAL]});
        latest().receive(1, TRAILERS, 'grpc-status: 13\ngrpc-message: oops');
        expect(contexts.length).toBe(2);
        latest().receive(3, TRAILERS, 'grpc-status: 5\ngrpc-message: gone');
        expect(errors).toEqual([new GrpcError(GrpcStatus.NOT_FOUND, 'gone')]);
    });

    it('propagates errors that are not gRPC statuses', () => {
        client = new NgGoRpcClient({streamWindowSize: 0, interceptors: [() => throwError(() => new TypeError('bug'))]});
        client.connect('ws://t/ws', true);
        latest().open();
        watch();
        expect(errors).toEqual([new TypeError('bug')]);
    });

    it('completes when the server completes the stream', () => {
        connect();
        watch();
        latest().receive(1, TRAILERS, 'grpc-status: 0');
        expect(completed).toBe(true);
        expect(contexts.length).toBe(1);
    });

    it('fails when the request factory throws', () => {
        connect();
        let n = 0;
        client.resilientStream('feed.Feed', 'Watch', () => {
            if (n++ > 0) {
                throw new Error('cannot build');
            }
            return new Uint8Array([0]);
        }).subscribe({error: (e) => errors.push(e)});
        latest().drop();
        expect(errors).toEqual([new Error('cannot build')]);
    });

    it('backs off when the server keeps answering UNAVAILABLE, and resets after a message', () => {
        connect();
        watch({metadata: {'x-feed': 'a'}});
        const unavailable = (id: number) => latest().receive(id, TRAILERS, 'grpc-status: 14');

        unavailable(1);
        expect(latest().rpcs().length).toBe(2); // first re-issue immediate
        unavailable(3);
        expect(latest().rpcs().length).toBe(2);
        vi.advanceTimersByTime(999);
        expect(latest().rpcs().length).toBe(2);
        vi.advanceTimersByTime(1);
        expect(latest().rpcs().length).toBe(3); // after base delay
        unavailable(5);
        vi.advanceTimersByTime(1999);
        expect(latest().rpcs().length).toBe(3);
        vi.advanceTimersByTime(1);
        expect(latest().rpcs().length).toBe(4); // doubled

        latest().receive(7, FrameFlags.DATA, new Uint8Array([9]));
        unavailable(7);
        expect(latest().rpcs().length).toBe(5); // immediate again
        expect(new TextDecoder().decode(latest().rpcs()[4].payload)).toBe('path: /feed.Feed/Watch\nx-feed: a');
        expect(errors).toEqual([]);
    });

    it('stops instead of re-issuing when disconnect() happens during the backoff', () => {
        connect();
        watch();
        latest().receive(1, TRAILERS, 'grpc-status: 14');
        latest().receive(3, TRAILERS, 'grpc-status: 14\ngrpc-message: busy');
        client.disconnect();
        vi.advanceTimersByTime(60_000);
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'busy')]);
        expect(contexts.length).toBe(2);
    });

    it('unsubscribing cancels the live call and any pending re-issue', () => {
        connect();
        const sub = client.resilientStream('feed.Feed', 'Watch', () => new Uint8Array([0])).subscribe({error: () => undefined});
        sub.unsubscribe();
        expect(latest().sent.filter((f) => f.flags === FrameFlags.RST_STREAM).map((f) => f.streamId)).toEqual([1]);

        const sub2 = client.resilientStream('feed.Feed', 'Watch', () => new Uint8Array([0])).subscribe({error: () => undefined});
        latest().receive(3, TRAILERS, 'grpc-status: 14');
        latest().receive(5, TRAILERS, 'grpc-status: 14'); // re-issue now waits for its backoff
        sub2.unsubscribe();
        vi.advanceTimersByTime(60_000);
        expect(latest().rpcs().length).toBe(3);
    });

    it('unsubscribing while the re-issue is queued drops it', () => {
        connect();
        const sub = client.resilientStream('feed.Feed', 'Watch', () => new Uint8Array([0])).subscribe({error: () => undefined});
        latest().drop();
        sub.unsubscribe();
        vi.advanceTimersByTime(1000);
        latest().open();
        expect(latest().rpcs().length).toBe(0);
    });

    it('does not recurse when a re-issue fails synchronously', () => {
        let calls = 0;
        client = new NgGoRpcClient({
            streamWindowSize: 0,
            baseReconnectDelay: 1000,
            interceptors: [() => {
                calls++;
                return throwError(() => new GrpcError(GrpcStatus.UNAVAILABLE, 'sync'));
            }],
        });
        client.connect('ws://t/ws', true);
        latest().open();
        watch();
        expect(calls).toBe(2); // the call, its immediate re-issue; then backoff
        vi.advanceTimersByTime(1000);
        expect(calls).toBe(3);
        vi.advanceTimersByTime(2000);
        expect(calls).toBe(4);
        expect(errors).toEqual([]);
    });

    it('never re-issues faster than 1 ms even with a zero backoff', () => {
        let calls = 0;
        client = new NgGoRpcClient({
            streamWindowSize: 0,
            baseReconnectDelay: 0,
            interceptors: [() => {
                calls++;
                return throwError(() => new GrpcError(GrpcStatus.UNAVAILABLE, 'sync'));
            }],
        });
        client.connect('ws://t/ws', true);
        latest().open();
        watch();
        expect(calls).toBe(2);
        vi.advanceTimersByTime(1);
        expect(calls).toBe(3);
    });

    it('backs off with the default delay when used on another RpcClient', () => {
        let calls = 0;
        const other = {
            connectionState: signal(ConnectionState.Connected),
            request: () => {
                calls++;
                return throwError(() => new GrpcError(GrpcStatus.UNAVAILABLE, 'sync'));
            },
        };
        const sub = createResilientStream(other, 's.S', 'Watch', () => new Uint8Array([1]), undefined).subscribe({
            error: (e) => errors.push(e),
        });
        expect(calls).toBe(2);
        vi.advanceTimersByTime(999);
        expect(calls).toBe(2);
        vi.advanceTimersByTime(1);
        expect(calls).toBe(3);
        vi.advanceTimersByTime(2000);
        expect(calls).toBe(4);
        sub.unsubscribe();
        expect(errors).toEqual([]);
    });
});
