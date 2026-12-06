import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Observable, of, Subject} from 'rxjs';
import {CloseInfo, NgGoRpcClient, NgGoRpcConfig} from './client';
import {ConnectionState, RpcInterceptor} from './rpc-client';
import {AuthenticationError, GrpcError, GrpcStatus} from './errors';
import {decodeFrame, encodeFrame, Frame, FrameFlags} from './frame';

/** A WebSocket double whose close() delivers the close event, as a browser does. */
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

    close(code = 1005, reason = ''): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', {code, reason, wasClean: true}));
    }

    open(protocol = '', settings = true): void {
        this.protocol = protocol;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        if (settings) {
            this.receive(0, FrameFlags.HEADERS);
        }
    }

    drop(code = 1006, reason = ''): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', {code, reason, wasClean: code !== 1006}));
    }

    receive(streamId: number, flags: number, payload: Uint8Array | string = new Uint8Array(0)): void {
        const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
        this.onmessage?.(new MessageEvent('message', {data: encodeFrame(streamId, flags, bytes).buffer}));
    }

    /** Frames of calls (stream 0 excluded) as `flags:streamId:payload`. */
    wire(): string[] {
        return this.sent
            .filter((f) => f.streamId !== 0)
            .map((f) => `${f.flags}:${f.streamId}:${f.flags & FrameFlags.HEADERS ? new TextDecoder().decode(f.payload) : [...f.payload].join(',')}`);
    }
}

const latest = () => FakeSocket.instances[FakeSocket.instances.length - 1];
const bytes = (...b: number[]) => new Uint8Array(b);
const D = FrameFlags.DATA;
const EOS = FrameFlags.EOS;
const RST = FrameFlags.RST_STREAM;

/** Collects what a call does. */
function probe(source: Observable<Uint8Array>) {
    const result = {values: [] as number[][], errors: [] as unknown[], completed: false};
    const sub = source.subscribe({
        next: (v) => result.values.push([...v]),
        error: (e) => result.errors.push(e),
        complete: () => (result.completed = true),
    });
    return Object.assign(result, {sub});
}

describe('call lifecycle', () => {
    let client: NgGoRpcClient;

    beforeEach(() => {
        vi.useFakeTimers();
        FakeSocket.instances = [];
        vi.stubGlobal('WebSocket', Object.assign(FakeSocket, {OPEN: 1}));
    });

    afterEach(() => {
        client?.disconnect();
        vi.unstubAllGlobals();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    function make(config: NgGoRpcConfig = {}): NgGoRpcClient {
        client = new NgGoRpcClient({streamWindowSize: 0, ...config});
        return client;
    }

    describe('calls when no connection is coming', () => {
        it('fails calls queued for a socket that closed before opening, with reconnection disabled', () => {
            make();
            client.connect('ws://t/ws', false);
            const call = probe(client.request('a.B', 'C', bytes(1)));
            const stream = probe(client.requestStream('a.B', 'Chat', new Subject<Uint8Array>()));
            latest().drop(1006);
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            const lost = new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost before request was sent');
            expect(call.errors).toEqual([lost]);
            expect(stream.errors).toEqual([lost]);
        });

        it('fails calls queued behind an open socket that is closing, with reconnection disabled', () => {
            make();
            client.connect('ws://t/ws', false);
            latest().open();
            latest().readyState = 2; // CLOSING: the close event has not arrived yet
            const call = probe(client.request('a.B', 'C', bytes(1)));
            expect(call.errors).toEqual([]);
            latest().drop(1001);
            expect(call.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost before request was sent')]);
        });

        it('fails a call at once in Disconnected after a connection was given up', () => {
            make();
            client.connect('ws://t/ws', false);
            latest().open();
            latest().drop(1006);
            expect(probe(client.request('a.B', 'C', bytes(1))).errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Not connected')]);

            client.connect('ws://t/ws');
            latest().open();
            client.disconnect();
            expect(probe(client.request('a.B', 'C', bytes(1))).errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Not connected')]);
            expect(latest().wire()).toEqual([]);
        });

        it('queues a call made before the first connect() and sends it once connected', () => {
            make();
            const call = probe(client.request('a.B', 'C', bytes(1)));
            expect(call.errors).toEqual([]);
            client.connect('ws://t/ws');
            latest().open();
            expect(latest().wire()).toEqual(['1:1:path: /a.B/C', `${D | EOS}:1:1`]);
        });

        it('fails a call at once in AuthFailed, with the status of the auth failure', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make({nonRetryableCloseCodes: [1008, 4403]});
            client.connect('ws://t/ws');
            latest().open();
            latest().drop(1008);
            expect(probe(client.request('a.B', 'C', bytes(1))).errors)
                .toEqual([new GrpcError(GrpcStatus.UNAUTHENTICATED, 'Authentication failed')]);
            client.disconnect(); // stays AuthFailed
            expect(probe(client.request('a.B', 'C', bytes(1))).errors)
                .toEqual([new GrpcError(GrpcStatus.UNAUTHENTICATED, 'Authentication failed')]);

            client.connect('ws://t/ws');
            latest().open();
            latest().drop(4403);
            expect(probe(client.request('a.B', 'C', bytes(1))).errors)
                .toEqual([new GrpcError(GrpcStatus.PERMISSION_DENIED, 'Authentication failed')]);
        });
    });

    describe('server rendering', () => {
        it('never connects, and fails calls at once', () => {
            make({server: true});
            client.connect('ws://t/ws');
            client.reconnect();
            expect(FakeSocket.instances).toEqual([]);
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            expect(probe(client.request('a.B', 'C', bytes(1))).errors)
                .toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Not available during server rendering')]);
        });
    });

    describe('AuthenticationError look-alikes', () => {
        it.each([
            [GrpcStatus.PERMISSION_DENIED, GrpcStatus.PERMISSION_DENIED],
            [GrpcStatus.UNAUTHENTICATED, GrpcStatus.UNAUTHENTICATED],
            [GrpcStatus.INTERNAL, GrpcStatus.UNAUTHENTICATED],
            [undefined, GrpcStatus.UNAUTHENTICATED],
        ])('a status of %s fails calls with %s', (status, expected) => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            const foreign = Object.assign(new Error('401'), {name: 'AuthenticationError', status});
            make({
                subprotocols: () => {
                    throw foreign;
                },
            });
            const queued = probe(client.request('a.B', 'C', bytes(1)));
            client.connect('ws://t/ws');
            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);
            expect((queued.errors[0] as GrpcError).code).toBe(expected);
            expect(client.lastError()?.status).toBe(expected);
        });

        it('keeps the status of a real AuthenticationError', () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            make({
                subprotocols: () => {
                    throw new AuthenticationError('forbidden', GrpcStatus.PERMISSION_DENIED);
                },
            });
            client.connect('ws://t/ws');
            expect(client.lastError()?.status).toBe(GrpcStatus.PERMISSION_DENIED);
        });
    });

    describe('call target validation', () => {
        it.each([
            ['a.B\npath: /x.Y/Z', 'C', 'invalid service name'],
            ['', 'C', 'invalid service name'],
            ['a/B', 'C', 'invalid service name'],
            ['a.B', 'C D', 'invalid method name'],
            ['a.B', 'C\r', 'invalid method name'],
            ['a.B', '', 'invalid method name'],
        ])('refuses service %j / method %j', (service, method, message) => {
            make();
            client.connect('ws://t/ws');
            latest().open();
            const call = probe(client.request(service, method, bytes(1)));
            expect(call.errors).toEqual([new GrpcError(GrpcStatus.INVALID_ARGUMENT, message)]);
            expect(latest().wire()).toEqual([]);
        });

        it('refuses a non-string service or method', () => {
            make();
            const asAny = client as unknown as { request(s: unknown, m: unknown, d: Uint8Array): Observable<Uint8Array> };
            expect(probe(asAny.request(42, 'C', bytes(1))).errors).toEqual([new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'invalid service name')]);
            expect(probe(asAny.request('a.B', null, bytes(1))).errors).toEqual([new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'invalid method name')]);
        });

        it.each([
            ['/a.B/C\npath: /admin.Admin/Wipe'],
            ['/a.B/C/D'],
            ['a.B/C'],
            ['/a.B/C '],
            [7],
        ])('refuses a path %j set by an interceptor', (path) => {
            const reroute: RpcInterceptor = (info, next) => next({...info, path: path as string});
            make({interceptors: [reroute]});
            client.connect('ws://t/ws');
            latest().open();
            const call = probe(client.request('a.B', 'C', bytes(1)));
            expect(call.errors).toEqual([new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'invalid call path')]);
            expect(latest().wire()).toEqual([]);
        });

        it('sends a path an interceptor changed to another valid one', () => {
            make({interceptors: [(info, next) => next({...info, path: '/v2.Greeter/SayHello'})]});
            client.connect('ws://t/ws');
            latest().open();
            probe(client.request('a-b_c.D', 'E_1', bytes(1)));
            expect(latest().wire()[0]).toBe('1:1:path: /v2.Greeter/SayHello');
        });
    });

    describe('maxFrameSize', () => {
        it('fails a request message over the limit before anything is sent', () => {
            make({maxFrameSize: 4});
            client.connect('ws://t/ws');
            latest().open();
            const call = probe(client.request('a.B', 'C', bytes(1, 2, 3, 4, 5)));
            expect(call.errors).toEqual([new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, 'request message of 5 bytes exceeds maxFrameSize (4)')]);
            expect(latest().wire()).toEqual([]);

            // Exactly the limit is fine.
            probe(client.request('a.B', 'C', bytes(1, 2, 3, 4)));
            expect(latest().wire()).toEqual(['1:1:path: /a.B/C', `${D | EOS}:1:1,2,3,4`]);
        });

        it('fails a queued call whose message is over the limit, and keeps it out of the queue', () => {
            make({maxFrameSize: 2});
            const requests = new Subject<Uint8Array>();
            const call = probe(client.requestStream('a.B', 'Up', requests));
            requests.next(bytes(1, 2, 3));
            expect((call.errors[0] as GrpcError).code).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
            client.connect('ws://t/ws');
            latest().open();
            expect(latest().wire()).toEqual([]);
        });

        it('cancels a live call whose next message is over the limit', () => {
            make({maxFrameSize: 2});
            client.connect('ws://t/ws');
            latest().open();
            const requests = new Subject<Uint8Array>();
            const call = probe(client.requestStream('a.B', 'Chat', requests));
            requests.next(bytes(1));
            requests.next(bytes(1, 2, 3));
            expect((call.errors[0] as GrpcError).code).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
            expect(requests.observed).toBe(false);
            expect(latest().wire()).toEqual(['1:1:path: /a.B/Chat', `${D}:1:1`, `${RST}:1:0,0,0,7`]);
        });

        it('drops a received frame over the limit and fails its call with RESOURCE_EXHAUSTED', () => {
            const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make({maxFrameSize: 4});
            client.connect('ws://t/ws');
            latest().open();
            const call = probe(client.request('a.B', 'Watch', bytes(1)));
            const other = probe(client.request('a.B', 'Watch', bytes(2)));
            latest().receive(1, D, bytes(1, 2, 3, 4));
            latest().receive(1, D, bytes(1, 2, 3, 4, 5));
            expect(call.values).toEqual([[1, 2, 3, 4]]);
            expect(call.errors).toEqual([new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, 'response frame exceeds maxFrameSize')]);
            // FRAME_SIZE_ERROR on the wire; the connection and the other call stay up.
            expect(latest().wire().slice(-1)).toEqual([`${RST}:1:0,0,0,5`]);
            expect(client.isConnected()).toBe(true);
            latest().receive(3, D, bytes(9));
            expect(other.values).toEqual([[9]]);

            // A frame for no running call is dropped silently.
            latest().receive(9, D, bytes(1, 2, 3, 4, 5));
            expect(latest().wire().length).toBe(5);
            expect(warn).toHaveBeenCalledTimes(2);
        });
    });

    describe('closeEvents$', () => {
        function closes(): CloseInfo[] {
            const seen: CloseInfo[] = [];
            client.closeEvents$.subscribe((c) => seen.push(c));
            return seen;
        }

        it('reports the close of the socket reconnect() let go of, without a second reconnect', () => {
            make();
            const seen = closes();
            client.connect('ws://t/ws');
            latest().open();
            client.reconnect();
            expect(seen).toEqual([{code: 1000, reason: 'Reconnecting with new credentials', wasClean: true}]);
            expect(FakeSocket.instances.length).toBe(2);
            // Shorter than connectTimeout: the new attempt is still connecting.
            vi.advanceTimersByTime(9_000);
            expect(FakeSocket.instances.length).toBe(2);
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
        });

        it('reports the close of an abandoned negotiation', () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            make({subprotocols: () => ['v1', 'ticket.secret']});
            const seen = closes();
            client.connect('ws://t/ws');
            latest().open('');
            expect(seen).toEqual([{code: 4001, reason: 'subprotocol not selected', wasClean: true}]);
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            vi.advanceTimersByTime(60_000);
            expect(FakeSocket.instances.length).toBe(1);
        });

        it('reports the close of disconnect()', () => {
            make();
            const seen = closes();
            client.connect('ws://t/ws');
            latest().open();
            client.disconnect();
            expect(seen).toEqual([{code: 1005, reason: '', wasClean: true}]);
        });
    });

    describe('bare EOS gated on the settings (PROTOCOL.md 7.1)', () => {
        function open(): FakeSocket {
            make();
            client.connect('ws://t/ws');
            latest().open('', false);
            return latest();
        }

        it('holds back the latest message and ends with DATA|EOS before the settings', () => {
            const socket = open();
            const requests = new Subject<Uint8Array>();
            probe(client.requestStream('a.B', 'Chat', requests));
            requests.next(bytes(1));
            expect(socket.wire()).toEqual(['1:1:path: /a.B/Chat']);
            requests.next(bytes(2));
            expect(socket.wire()).toEqual(['1:1:path: /a.B/Chat', `${D}:1:1`]);
            requests.complete();
            expect(socket.wire()).toEqual(['1:1:path: /a.B/Chat', `${D}:1:1`, `${D | EOS}:1:2`]);
            socket.receive(0, FrameFlags.HEADERS);
            expect(socket.wire().length).toBe(3);
        });

        it('sends the held message when the settings arrive, and a bare EOS after', () => {
            const socket = open();
            const requests = new Subject<Uint8Array>();
            probe(client.requestStream('a.B', 'Chat', requests));
            requests.next(bytes(1));
            socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 1000');
            expect(socket.wire()).toEqual(['1:1:path: /a.B/Chat', `${D}:1:1`]);
            requests.next(bytes(2));
            requests.complete();
            expect(socket.wire().slice(2)).toEqual([`${D}:1:2`, `${EOS}:1:`]);
        });

        it('holds the half-close of a call without messages until the settings arrive', () => {
            const socket = open();
            const live = new Subject<Uint8Array>();
            probe(client.requestStream('a.B', 'Live', live));
            probe(client.requestClientStream('a.B', 'Empty', []));
            live.complete();
            expect(socket.wire()).toEqual(['1:1:path: /a.B/Live', '1:3:path: /a.B/Empty']);
            socket.receive(0, FrameFlags.HEADERS);
            expect(socket.wire().slice(2).sort()).toEqual([`${EOS}:1:`, `${EOS}:3:`]);
        });

        it('fails a call waiting to half-close when the connection ends first', () => {
            const socket = open();
            const call = probe(client.requestClientStream('a.B', 'Empty', []));
            socket.drop(1006);
            expect(call.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost')]);
            vi.advanceTimersByTime(1000);
            latest().open();
            expect(latest().wire()).toEqual([]);
        });

        it('sends nothing held for a call cancelled before the settings', () => {
            const socket = open();
            const requests = new Subject<Uint8Array>();
            const call = probe(client.requestStream('a.B', 'Chat', requests));
            const empty = probe(client.requestClientStream('a.B', 'Empty', []));
            requests.next(bytes(1));
            call.sub.unsubscribe();
            empty.sub.unsubscribe();
            socket.receive(0, FrameFlags.HEADERS);
            expect(socket.wire()).toEqual(['1:1:path: /a.B/Chat', '1:3:path: /a.B/Empty', `${RST}:1:0,0,0,7`, `${RST}:3:0,0,0,7`]);
        });

        it('a unary call is unaffected: its single frame carries EOS', () => {
            const socket = open();
            probe(client.request('a.B', 'C', bytes(1)));
            probe(client.requestStream('a.B', 'C', of(bytes(2))));
            expect(socket.wire()).toEqual(['1:1:path: /a.B/C', `${D | EOS}:1:1`, '1:3:path: /a.B/C', `${D | EOS}:3:2`]);
        });
    });
});
