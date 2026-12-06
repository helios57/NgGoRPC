import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Observable, of, Subject, throwError} from 'rxjs';
import {map} from 'rxjs/operators';
import {NgGoRpcClient, NgGoRpcConfig} from './client';
import {decodeFrame, encodeFrame, Frame, FrameFlags} from './frame';
import {GrpcError, GrpcStatus} from './errors';
import {RpcCallInfo, RpcInterceptor} from './rpc-client';
import {debugInterceptor} from './debug-interceptor';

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

    drop(): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', {code: 1006}));
    }

    receive(streamId: number, flags: number, payload: Uint8Array | string = new Uint8Array(0)): void {
        const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
        this.onmessage?.(new MessageEvent('message', {data: encodeFrame(streamId, flags, bytes).buffer}));
    }

    headers(): string[] {
        return this.sent.filter((f) => f.flags === FrameFlags.HEADERS && f.streamId !== 0).map((f) => new TextDecoder().decode(f.payload));
    }
}

const OK = 'grpc-status: 0';
const TRAILERS = FrameFlags.TRAILERS | FrameFlags.EOS;

describe('interceptors', () => {
    let client: NgGoRpcClient;
    let socket: FakeSocket;

    beforeEach(() => {
        FakeSocket.instances = [];
        vi.stubGlobal('WebSocket', Object.assign(FakeSocket, {OPEN: 1}));
    });

    afterEach(() => {
        client?.disconnect();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function connect(config: NgGoRpcConfig): void {
        client = new NgGoRpcClient({streamWindowSize: 0, ...config});
        client.connect('ws://t/ws', true);
        socket = FakeSocket.instances[0];
        socket.open();
    }

    it('see every call kind, with service, method, path, kind, attempt and a copy of the metadata', () => {
        const seen: Omit<RpcCallInfo, 'requests'>[] = [];
        connect({
            interceptors: [(info, next) => {
                const {service, method, path, kind, attempt, metadata} = info;
                seen.push({service, method, path, kind, attempt, metadata: {...metadata}});
                return next(info);
            }],
        });
        const metadata = {'x-a': '1'};
        client.request('s.S', 'Unary', new Uint8Array([1]), metadata).subscribe({error: () => undefined});
        client.request('s.S', 'Server', new Uint8Array([1]), undefined, {kind: 'server_streaming'}).subscribe({error: () => undefined});
        client.requestClientStream('s.S', 'Client', [new Uint8Array([1])]).subscribe({error: () => undefined});
        client.requestStream('s.S', 'Bidi', new Subject<Uint8Array>()).subscribe({error: () => undefined});
        client.requestStream('s.S', 'Client2', new Subject<Uint8Array>(), undefined, {kind: 'client_streaming'}).subscribe({error: () => undefined});

        expect(seen).toEqual([
            {service: 's.S', method: 'Unary', path: '/s.S/Unary', kind: 'unary', attempt: 0, metadata: {'x-a': '1'}},
            {service: 's.S', method: 'Server', path: '/s.S/Server', kind: 'server_streaming', attempt: 0, metadata: {}},
            {service: 's.S', method: 'Client', path: '/s.S/Client', kind: 'client_streaming', attempt: 0, metadata: {}},
            {service: 's.S', method: 'Bidi', path: '/s.S/Bidi', kind: 'bidi_streaming', attempt: 0, metadata: {}},
            {service: 's.S', method: 'Client2', path: '/s.S/Client2', kind: 'client_streaming', attempt: 0, metadata: {}},
        ]);
    });

    it('run outermost first and may change metadata, in place or by passing a new info', () => {
        const order: string[] = [];
        const caller = {'x-keep': 'yes'};
        connect({
            interceptors: [
                (info, next) => {
                    order.push('outer');
                    info.metadata['x-outer'] = '1';
                    return next(info);
                },
                (info, next) => {
                    order.push('inner');
                    return next({...info, metadata: {...info.metadata, 'x-inner': '2'}});
                },
            ],
        });
        client.request('s.S', 'M', new Uint8Array([1]), caller).subscribe({error: () => undefined});
        expect(order).toEqual(['outer', 'inner']);
        expect(socket.headers()).toEqual(['path: /s.S/M\nx-keep: yes\nx-outer: 1\nx-inner: 2']);
        expect(caller).toEqual({'x-keep': 'yes'}); // the caller's object is untouched
    });

    it('run per subscription: a retry operator re-issues the call', () => {
        let runs = 0;
        connect({
            interceptors: [(info, next) => {
                runs++;
                return next(info);
            }],
        });
        const call = client.request('s.S', 'M', new Uint8Array([1]));
        call.subscribe({error: () => undefined});
        call.subscribe({error: () => undefined});
        expect(runs).toBe(2);
        expect(socket.headers().length).toBe(2);
    });

    it('may transform responses and requests, and short-circuit', () => {
        connect({
            interceptors: [
                (info, next) => info.method === 'Cached' ? of(new Uint8Array([42])) : next(info),
                (info, next) => next({...info, requests: info.requests.pipe(map((m) => m.map((b) => b + 1)))})
                    .pipe(map((r) => r.map((b) => b * 2))),
            ],
        });
        const cached: number[][] = [];
        client.request('s.S', 'Cached', new Uint8Array([1])).subscribe((r) => cached.push([...r]));
        expect(cached).toEqual([[42]]);
        expect(socket.headers().length).toBe(0);

        const got: number[][] = [];
        client.request('s.S', 'M', new Uint8Array([1])).subscribe({next: (r) => got.push([...r]), error: () => undefined});
        const data = socket.sent.find((f) => f.flags & FrameFlags.DATA)!;
        expect([...data.payload]).toEqual([2]);
        // A tapped synchronous source still goes out as one DATA|EOS frame.
        expect(data.flags).toBe(FrameFlags.DATA | FrameFlags.EOS);
        socket.receive(1, FrameFlags.DATA, new Uint8Array([5]));
        expect(got).toEqual([[10]]);
    });

    it('errors thrown by an interceptor fail the call', () => {
        connect({
            interceptors: [() => {
                throw new GrpcError(GrpcStatus.PERMISSION_DENIED, 'no');
            }],
        });
        const errors: unknown[] = [];
        client.request('s.S', 'M', new Uint8Array([1])).subscribe({error: (e) => errors.push(e)});
        expect(errors).toEqual([new GrpcError(GrpcStatus.PERMISSION_DENIED, 'no')]);
    });

    it('wrap each re-issue of a resilient stream, with its attempt number', () => {
        vi.useFakeTimers();
        const attempts: number[] = [];
        connect({
            interceptors: [(info, next) => {
                attempts.push(info.attempt);
                expect(info.kind).toBe('server_streaming');
                return next(info);
            }],
        });
        client.resilientStream('s.S', 'Watch', () => new Uint8Array([1])).subscribe({error: () => undefined});
        socket.drop();
        expect(attempts).toEqual([0, 1]);
        vi.useRealTimers();
    });
});

describe('debugInterceptor', () => {
    let lines: string[];
    const log = (line: string) => lines.push(line);
    const call = (over: Partial<RpcCallInfo> = {}): RpcCallInfo => ({
        service: 's.S',
        method: 'M',
        path: '/s.S/M',
        kind: 'unary',
        attempt: 0,
        metadata: {authorization: 'Bearer SECRET-TOKEN', 'x-user': 'alice@example.com'},
        requests: of(new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
        ...over,
    });
    /** A terminal that consumes the requests and answers with `responses`. */
    const echo = (responses: Observable<Uint8Array>) => (info: RpcCallInfo) => new Observable<Uint8Array>((o) => {
        info.requests.subscribe({error: () => undefined});
        return responses.subscribe(o);
    });

    beforeEach(() => {
        lines = [];
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('logs start, kind, metadata keys, final status, duration and sizes in both directions', () => {
        const results: number[] = [];
        debugInterceptor({log})(call(), echo(of(new Uint8Array([1, 2]), new Uint8Array([3]))))
            .subscribe((r) => results.push(r.length));
        expect(results).toEqual([2, 1]);
        expect(lines.length).toBe(2);
        expect(lines[0]).toBe('[nggorpc] -> /s.S/M (unary) metadata keys: [authorization, x-user]');
        expect(lines[1]).toMatch(/^\[nggorpc\] <- \/s\.S\/M \(unary\) OK \(0\) in \d+ ms; sent 1 msg \/ 4 B, received 2 msg \/ 3 B$/);
    });

    it('never logs metadata values or payload contents', () => {
        debugInterceptor({log})(call(), echo(of(new Uint8Array([0xca, 0xfe])))).subscribe({error: () => undefined});
        const text = lines.join('\n');
        expect(text).not.toContain('SECRET-TOKEN');
        expect(text).not.toContain('alice');
        expect(text).not.toMatch(/222|173|190|239|202|254|dead|cafe/i);
    });

    it('logs the gRPC status of a failed call, and the error name of other failures', () => {
        debugInterceptor({log})(call({kind: 'server_streaming', attempt: 2}), echo(throwError(() => new GrpcError(GrpcStatus.UNAVAILABLE, 'down for user alice'))))
            .subscribe({error: () => undefined});
        expect(lines[0]).toContain('(server_streaming, re-issue 2)');
        expect(lines[1]).toContain('UNAVAILABLE (14)');
        expect(lines[1]).not.toContain('alice');

        debugInterceptor({log})(call(), echo(throwError(() => new TypeError('secret')))).subscribe({error: () => undefined});
        expect(lines[3]).toContain('failed (TypeError)');
        debugInterceptor({log})(call(), echo(throwError(() => 'x'))).subscribe({error: () => undefined});
        expect(lines[5]).toContain('failed (string)');
        debugInterceptor({log})(call(), echo(throwError(() => new GrpcError(99 as GrpcStatus)))).subscribe({error: () => undefined});
        expect(lines[7]).toContain('status (99)');
    });

    it('logs a cancellation by the caller once', () => {
        const sub = debugInterceptor({log})(call(), echo(new Subject<Uint8Array>())).subscribe({error: () => undefined});
        sub.unsubscribe();
        sub.unsubscribe();
        expect(lines.length).toBe(2);
        expect(lines[1]).toContain('cancelled by the caller');
    });

    it('counts requests of a streaming call as they are sent', () => {
        const requests = new Subject<Uint8Array>();
        const sub = debugInterceptor({log})(call({kind: 'bidi_streaming', requests}), echo(new Subject<Uint8Array>())).subscribe({error: () => undefined});
        requests.next(new Uint8Array(10));
        requests.next(new Uint8Array(5));
        sub.unsubscribe();
        expect(lines[1]).toContain('sent 2 msg / 15 B, received 0 msg / 0 B');
    });

    it('logs to console.debug by default', () => {
        const debug = vi.spyOn(console, 'debug').mockReturnValue(undefined);
        debugInterceptor()(call(), echo(of())).subscribe({error: () => undefined});
        expect(debug).toHaveBeenCalledTimes(2);
    });

    it('is a pass-through when ngDevMode is off (production builds)', () => {
        vi.stubGlobal('ngDevMode', false);
        const debug = vi.spyOn(console, 'debug').mockReturnValue(undefined);
        const info = call();
        const next = vi.fn((i: RpcCallInfo) => echo(of(new Uint8Array([1])))(i));
        const interceptor: RpcInterceptor = debugInterceptor({log});
        interceptor(info, next).subscribe({error: () => undefined});
        expect(next).toHaveBeenCalledWith(info); // the same info, requests not wrapped
        expect(lines).toEqual([]);
        expect(debug).not.toHaveBeenCalled();
    });

    it('works as a client interceptor end to end', () => {
        FakeSocket.instances = [];
        vi.stubGlobal('WebSocket', Object.assign(FakeSocket, {OPEN: 1}));
        const client = new NgGoRpcClient({streamWindowSize: 0, interceptors: [debugInterceptor({log})]});
        client.connect('ws://t/ws', false);
        const socket = FakeSocket.instances[0];
        socket.open();
        client.request('s.S', 'M', new Uint8Array([1, 2, 3]), {'x-a': 'v'}).subscribe({error: () => undefined});
        socket.receive(1, FrameFlags.DATA, new Uint8Array([9]));
        socket.receive(1, TRAILERS, OK);
        expect(lines[1]).toMatch(/OK \(0\) in \d+ ms; sent 1 msg \/ 3 B, received 1 msg \/ 1 B$/);
        client.disconnect();
    });
});
