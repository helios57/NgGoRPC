import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {from, Observable, of, Subject, throwError} from 'rxjs';
import {NgGoRpcClient, NgGoRpcConfig} from './client';
import {decodeFrame, encodeFrame, Frame, FrameFlags} from './frame';
import {GrpcError, GrpcStatus} from './errors';

/** A WebSocket double the test opens and feeds frames into. */
class FakeSocket {
    static instances: FakeSocket[] = [];
    readyState = 0;
    protocol = '';
    binaryType = 'blob';
    sent: Frame[] = [];
    failSend = false;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;

    constructor(public url: string) {
        FakeSocket.instances.push(this);
    }

    send(data: Uint8Array): void {
        if (this.failSend) {
            throw new DOMException('not open', 'InvalidStateError');
        }
        this.sent.push(decodeFrame(new Uint8Array(data).buffer));
    }

    close(): void {
        this.readyState = 3;
    }

    /** Opens the socket; a protocol 1.2 server answers the hello with settings. */
    open(settings = true): void {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        if (settings) {
            this.receive(0, FrameFlags.HEADERS);
        }
    }

    drop(code = 1006): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', {code}));
    }

    receive(streamId: number, flags: number, payload: Uint8Array | string = new Uint8Array(0)): void {
        const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
        this.onmessage?.(new MessageEvent('message', {data: encodeFrame(streamId, flags, bytes).buffer}));
    }

    /** RPC frames (stream 0 excluded) as `flags:streamId:payload-bytes`. */
    wire(): string[] {
        return this.sent
            .filter((f) => f.streamId !== 0)
            .map((f) => `${f.flags}:${f.streamId}:${f.flags & FrameFlags.HEADERS ? new TextDecoder().decode(f.payload) : [...f.payload].join(',')}`);
    }
}

function u32(n: number): Uint8Array {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, false);
    return b;
}

const H = FrameFlags.HEADERS;
const D = FrameFlags.DATA;
const EOS = FrameFlags.EOS;
const RST = FrameFlags.RST_STREAM;
const bytes = (...b: number[]) => new Uint8Array(b);

describe('requestStream (incremental client and bidi streaming)', () => {
    let client: NgGoRpcClient;
    let socket: FakeSocket;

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

    function connect(config: NgGoRpcConfig = {}, open = true): void {
        client = new NgGoRpcClient({streamWindowSize: 0, ...config});
        client.connect('ws://t/ws', true);
        socket = FakeSocket.instances[0];
        if (open) {
            socket.open();
        }
    }

    it('sends nothing until subscribed (calls are cold)', () => {
        connect();
        const call = client.requestStream('s.S', 'Chat', of(bytes(1)));
        client.request('s.S', 'Unary', bytes(1));
        expect(socket.wire()).toEqual([]);
        call.subscribe({error: () => undefined});
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Chat', `${D | EOS}:1:1`]);
    });

    it('sends HEADERS on subscribe, a DATA frame per emission and a bare EOS on completion', () => {
        connect();
        const requests = new Subject<Uint8Array>();
        const responses: number[][] = [];
        let completed = false;
        client.requestStream('s.S', 'Chat', requests, {'x-id': '7'}).subscribe({
            next: (r) => responses.push([...r]),
            complete: () => (completed = true),
        });
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Chat\nx-id: 7']);

        requests.next(bytes(1));
        socket.receive(1, D, bytes(9));
        requests.next(bytes(2, 2));
        requests.complete();
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Chat\nx-id: 7', '2:1:1', '2:1:2,2', `${EOS}:1:`]);
        const eos = socket.sent[socket.sent.length - 1];
        expect(eos.flags).toBe(FrameFlags.EOS); // exactly EOS: no DATA bit
        expect(eos.payload.length).toBe(0);

        socket.receive(1, D, bytes(8));
        socket.receive(1, FrameFlags.TRAILERS | EOS, 'grpc-status: 0');
        expect(responses).toEqual([[9], [8]]);
        expect(completed).toBe(true);
    });

    it('puts EOS on the last DATA frame when the requests complete synchronously', () => {
        connect();
        client.requestStream('s.S', 'Upload', from([bytes(1), bytes(2)])).subscribe({error: () => undefined});
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Upload', '2:1:1', `${D | EOS}:1:2`]);
    });

    it('sends a bare EOS for requests that complete without a message', () => {
        connect();
        client.requestStream('s.S', 'Upload', new Observable<Uint8Array>((o) => o.complete())).subscribe({error: () => undefined});
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Upload', `${EOS}:1:`]);
    });

    it('buffers emissions in order until the queued call is dispatched', () => {
        connect({}, false);
        const requests = new Subject<Uint8Array>();
        client.requestStream('s.S', 'Chat', requests).subscribe({error: () => undefined});
        requests.next(bytes(1));
        requests.next(bytes(2));
        expect(socket.sent).toEqual([]);

        socket.open();
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Chat', '2:1:1', '2:1:2']);
        requests.next(bytes(3));
        requests.complete();
        expect(socket.wire().slice(3)).toEqual(['2:1:3', `${EOS}:1:`]);
    });

    it('carries the half-close of a queued call on its last buffered message', () => {
        connect({}, false);
        const requests = new Subject<Uint8Array>();
        client.requestStream('s.S', 'Upload', requests).subscribe({error: () => undefined});
        requests.next(bytes(1));
        requests.complete();
        socket.open();
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Upload', `${D | EOS}:1:1`]);
    });

    it('keeps stream IDs in subscription order while queued, interleaved with other calls', () => {
        connect({}, false);
        const a = new Subject<Uint8Array>();
        client.requestStream('s.S', 'A', a).subscribe({error: () => undefined});
        client.request('s.S', 'B', bytes(2)).subscribe({error: () => undefined});
        a.next(bytes(1));
        socket.open();
        // A's message waits for the settings (it may still need EOS on it); B is complete.
        expect(socket.wire()).toEqual(['1:1:path: /s.S/A', '1:3:path: /s.S/B', `${D | EOS}:3:2`, '2:1:1']);
    });

    it('cancels with RST_STREAM CANCEL and errors the result when the requests error', () => {
        connect();
        const requests = new Subject<Uint8Array>();
        const errors: unknown[] = [];
        client.requestStream('s.S', 'Chat', requests).subscribe({error: (e) => errors.push(e)});
        requests.next(bytes(1));
        const boom = new Error('producer failed');
        requests.error(boom);
        expect(errors).toEqual([boom]);
        expect(socket.wire().slice(-1)).toEqual([`${RST}:1:0,0,0,7`]);
        // Late server frames for the cancelled stream are ignored.
        socket.receive(1, D, bytes(5));
    });

    it('errors without sending anything when the requests error synchronously', () => {
        connect();
        const errors: unknown[] = [];
        client.requestStream('s.S', 'Chat', throwError(() => new Error('nope'))).subscribe({error: (e) => errors.push(e)});
        expect(errors).toEqual([new Error('nope')]);
        expect(socket.wire()).toEqual([]);
    });

    it('drops a queued call whose requests error before it was sent', () => {
        connect({}, false);
        const requests = new Subject<Uint8Array>();
        const errors: unknown[] = [];
        client.requestStream('s.S', 'Chat', requests).subscribe({error: (e) => errors.push(e)});
        requests.error(new Error('gone'));
        socket.open();
        expect(errors).toEqual([new Error('gone')]);
        expect(socket.wire()).toEqual([]);
    });

    it('unsubscribing the result cancels the call and unsubscribes the requests', () => {
        connect();
        let unsubscribed = false;
        const requests = new Observable<Uint8Array>(() => () => (unsubscribed = true));
        const sub = client.requestStream("s.S", "Chat", requests).subscribe({error: () => undefined});
        sub.unsubscribe();
        expect(unsubscribed).toBe(true);
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Chat', `${RST}:1:0,0,0,7`]);
    });

    it('unsubscribing a queued call unsubscribes the requests and never sends it', () => {
        connect({}, false);
        let unsubscribed = false;
        const requests = new Observable<Uint8Array>(() => () => (unsubscribed = true));
        client.requestStream('s.S', 'Chat', requests).subscribe().unsubscribe();
        expect(unsubscribed).toBe(true);
        socket.open();
        expect(socket.wire()).toEqual([]);
    });

    it('the end of the call by the server unsubscribes the requests, without RST', () => {
        connect();
        let unsubscribed = false;
        const requests = new Observable<Uint8Array>(() => () => (unsubscribed = true));
        const errors: GrpcError[] = [];
        client.requestStream('s.S', 'Chat', requests).subscribe({error: (e) => errors.push(e)});
        socket.receive(1, FrameFlags.TRAILERS | EOS, 'grpc-status: 3\ngrpc-message: bad');
        expect(errors[0].code).toBe(GrpcStatus.INVALID_ARGUMENT);
        expect(unsubscribed).toBe(true);
        expect(socket.wire().some((w) => w.startsWith(`${RST}:`))).toBe(false);
    });

    it('a lost connection errors the call UNAVAILABLE and unsubscribes the requests', () => {
        connect();
        let unsubscribed = false;
        const requests = new Observable<Uint8Array>(() => () => (unsubscribed = true));
        const errors: GrpcError[] = [];
        client.requestStream('s.S', 'Chat', requests).subscribe({error: (e) => errors.push(e)});
        socket.drop();
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost')]);
        expect(unsubscribed).toBe(true);
    });

    it('ignores emissions after the call ended and while the socket is going down', () => {
        connect();
        const requests = new Subject<Uint8Array>();
        client.requestStream('s.S', 'Chat', requests).subscribe({error: () => undefined});
        socket.readyState = 2; // CLOSING; onclose not yet delivered
        requests.next(bytes(1));
        requests.complete();
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Chat']);
    });

    it('never writes into a newer call that reuses the stream ID on a new connection', () => {
        connect();
        // A producer that ignores unsubscription and keeps emitting.
        let emit!: (b: Uint8Array) => void;
        const stubborn = new Observable<Uint8Array>((o) => {
            emit = (b) => o.next(b);
        });
        client.requestStream('s.S', 'Old', stubborn).subscribe({error: () => undefined});
        socket.drop();
        vi.advanceTimersByTime(1000);
        const second = FakeSocket.instances[1];
        second.open();
        client.requestStream('s.S', 'New', new Subject<Uint8Array>()).subscribe({error: () => undefined});
        emit(bytes(42));
        expect(second.wire()).toEqual(['1:1:path: /s.S/New']);
    });

    it('fails a live call whose frame cannot be sent', () => {
        connect();
        vi.spyOn(console, 'warn').mockReturnValue(undefined);
        const requests = new Subject<Uint8Array>();
        const errors: GrpcError[] = [];
        client.requestStream('s.S', 'Chat', requests).subscribe({error: (e) => errors.push(e)});
        socket.failSend = true;
        requests.next(bytes(1));
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'connection closed mid-request')]);
    });

    it('fails a call whose buffered DATA cannot be sent after its HEADERS went out', () => {
        connect({}, false);
        vi.spyOn(console, 'warn').mockReturnValue(undefined);
        const errors: GrpcError[] = [];
        client.requestClientStream('s.S', 'Up', [bytes(1)]).subscribe({error: (e) => errors.push(e)});
        let n = 0;
        const send = socket.send.bind(socket);
        socket.send = (d: Uint8Array) => {
            if (++n === 3) { // the hello, the HEADERS, then the DATA frame
                throw new DOMException('closed', 'InvalidStateError');
            }
            send(d);
        };
        socket.open();
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'connection closed mid-request')]);
    });

    it('re-queues a call whose HEADERS could not be sent, with its buffered messages', () => {
        connect({}, false);
        vi.spyOn(console, 'warn').mockReturnValue(undefined);
        client.requestClientStream('s.S', 'Up', [bytes(1), bytes(2)]).subscribe({error: () => undefined});
        socket.failSend = true;
        socket.open();
        socket.failSend = false;
        socket.drop();
        vi.advanceTimersByTime(1000);
        const second = FakeSocket.instances[1];
        second.open();
        expect(second.wire()).toEqual(['1:1:path: /s.S/Up', '2:1:1', `${D | EOS}:1:2`]);
    });

    it('sends the auth token current at dispatch, not at subscription', () => {
        connect({}, false);
        client.setAuthToken('old');
        client.request('s.S', 'M', bytes(1)).subscribe({error: () => undefined});
        client.setAuthToken('new');
        socket.open();
        expect(socket.wire()[0]).toBe('1:1:path: /s.S/M\nauthorization: Bearer new');
    });

    it('logs the queue and dispatch with logging enabled (no payload)', () => {
        const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
        connect({enableLogging: true}, false);
        client.requestClientStream('s.S', 'Up', [bytes(7, 7)]).subscribe({error: () => undefined});
        socket.open();
        const text = log.mock.calls.flat().map(String).join('\n');
        expect(text).toContain('queued a call (1 pending)');
        expect(text).toContain('Sending 1 DATA frame(s) for stream 1, total size: 2 bytes');
    });

    it('logs a cancellation and the reconnect it schedules with logging enabled', () => {
        const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
        connect({enableLogging: true});
        client.requestStream('s.S', 'Chat', new Subject<Uint8Array>()).subscribe({error: () => undefined}).unsubscribe();
        socket.drop();
        const text = log.mock.calls.flat().map(String).join('\n');
        expect(text).toContain('Sent RST_STREAM (CANCEL) for stream 1');
        expect(text).toContain('Scheduling reconnection attempt 1 in');
    });

    it('cancels a live call without RST when the socket is already closing', () => {
        connect();
        const sub = client.requestStream('s.S', 'Chat', new Subject<Uint8Array>()).subscribe({error: () => undefined});
        socket.readyState = 2;
        sub.unsubscribe();
        expect(socket.wire()).toEqual(['1:1:path: /s.S/Chat']);
    });

    describe('with per-stream flow control', () => {
        function connectFlow(): void {
            connect({streamWindowSize: 1000}, false);
            socket.open(false);
            socket.receive(0, H, 'nggorpc-window: 30');
        }

        it('paces DATA by the server window, keeps the bare EOS behind queued DATA, and drains on credit', () => {
            connectFlow();
            const requests = new Subject<Uint8Array>();
            client.requestStream('s.S', 'Up', requests).subscribe({error: () => undefined});
            requests.next(new Uint8Array(10)); // 19 bytes charged
            requests.next(new Uint8Array(10)); // would exceed 30: queued
            requests.complete(); // EOS waits behind it
            expect(socket.wire()).toEqual(['1:1:path: /s.S/Up', `2:1:${new Array(10).fill(0).join(',')}`]);

            socket.receive(1, FrameFlags.WINDOW_UPDATE, u32(19));
            expect(socket.wire().slice(2)).toEqual([`2:1:${new Array(10).fill(0).join(',')}`, `${EOS}:1:`]);
        });

        it('sends a bare EOS at once when nothing waits for credit', () => {
            connectFlow();
            const requests = new Subject<Uint8Array>();
            client.requestStream('s.S', 'Up', requests).subscribe({error: () => undefined});
            requests.next(new Uint8Array(1));
            requests.complete();
            expect(socket.wire().slice(-1)).toEqual([`${EOS}:1:`]);
        });

        it('grants credit for bidi responses', () => {
            connectFlow();
            client.requestStream('s.S', 'Chat', new Subject<Uint8Array>()).subscribe({error: () => undefined});
            socket.receive(1, D, new Uint8Array(600));
            const grant = socket.sent.find((f) => f.flags === FrameFlags.WINDOW_UPDATE && f.streamId === 1);
            expect(grant).toBeDefined();
        });
    });
});

describe('a bare EOS from the server', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('is ignored: it neither ends nor fails the call', () => {
        FakeSocket.instances = [];
        vi.stubGlobal('WebSocket', Object.assign(FakeSocket, {OPEN: 1}));
        const client = new NgGoRpcClient({streamWindowSize: 0});
        client.connect('ws://t/ws', false);
        const socket = FakeSocket.instances[0];
        socket.open();
        const events: string[] = [];
        client.requestStream('s.S', 'Chat', new Subject<Uint8Array>()).subscribe({
            next: () => events.push('next'),
            error: () => events.push('error'),
            complete: () => events.push('complete'),
        });
        socket.receive(1, FrameFlags.EOS);
        socket.receive(1, FrameFlags.DATA, bytes(1));
        expect(events).toEqual(['next']);
        client.disconnect();
    });
});
