import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Observable, Subject, Subscription} from 'rxjs';
import {
    CloseInfo,
    ConnectionError,
    ConnectionState,
    decodeFrame,
    encodeFrame,
    Frame,
    FrameFlags,
    GrpcError,
    GrpcStatus,
    NgGoRpcConfig,
    ResilientStreamContext,
    RpcInterceptor,
    WebTransportFallback,
} from 'nggorpc';
import {MultiTabRpcClient, multiTabSupported} from 'nggorpc/multi-tab';
import {isTabMessage, toWireError} from './protocol';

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

    /** Opens the socket; the server answers the hello with (empty) settings. */
    open(): void {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.receive(0, FrameFlags.HEADERS);
    }

    drop(code = 1006, reason = ''): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', {code, reason}));
    }

    receive(streamId: number, flags: number, payload: Uint8Array | string = new Uint8Array(0)): void {
        const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
        this.onmessage?.(new MessageEvent('message', {data: encodeFrame(streamId, flags, bytes).buffer}));
    }

    /** DATA frames of the calls (stream id ≠ 0). */
    data(): Frame[] {
        return this.sent.filter((f) => f.streamId !== 0 && f.flags & FrameFlags.DATA);
    }

    rpcs(): Frame[] {
        return this.sent.filter((f) => f.flags === FrameFlags.HEADERS && f.streamId !== 0);
    }

    headers(): string[] {
        return this.rpcs().map((f) => new TextDecoder().decode(f.payload));
    }

    resets(): Frame[] {
        return this.sent.filter((f) => f.flags & FrameFlags.RST_STREAM);
    }
}

const URL = 'ws://t/ws';
const TRAILERS = FrameFlags.TRAILERS | FrameFlags.EOS;
const OK = 'grpc-status: 0';
const latest = () => FakeSocket.instances[FakeSocket.instances.length - 1];
const bytes = (...values: number[]) => new Uint8Array(values);

let channelSeq = 0;

async function until(condition: () => boolean, what = 'condition'): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
}

/** Lets in-flight channel messages arrive. */
async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

/** Collects what a call does. */
class Probe {
    readonly values: number[][] = [];
    readonly errors: unknown[] = [];
    completed = false;
    readonly sub: Subscription;

    constructor(source: Observable<Uint8Array>) {
        this.sub = source.subscribe({
            next: (v) => this.values.push([...v]),
            error: (e) => this.errors.push(e),
            complete: () => (this.completed = true),
        });
    }
}

describe('MultiTabRpcClient', () => {
    let clients: MultiTabRpcClient[];
    let channelName: string;

    const make = (config: NgGoRpcConfig = {}, enabled = true) => {
        const client = new MultiTabRpcClient(
            {streamWindowSize: 0, baseReconnectDelay: 5, maxReconnectDelay: 10, ...config},
            {channelName, enabled}
        );
        clients.push(client);
        return client;
    };

    /** Tab A leads with an open socket; tab B follows it. */
    async function twoTabs(configA: NgGoRpcConfig = {}, configB: NgGoRpcConfig = {}) {
        const a = make(configA);
        a.connect(URL);
        await until(() => a.role() === 'leader', 'leader');
        const socket = latest();
        socket.open();
        const b = make(configB);
        b.connect(URL);
        await until(() => b.role() === 'follower' && b.connectionState() === ConnectionState.Connected, 'follower');
        return {a, b, socket};
    }

    beforeEach(() => {
        FakeSocket.instances = [];
        vi.stubGlobal('WebSocket', Object.assign(FakeSocket, {OPEN: 1}));
        clients = [];
        channelName = `nggorpc-test-${Date.now()}-${channelSeq++}`;
    });

    afterEach(async () => {
        for (const client of clients) {
            client.destroy();
        }
        await settle();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    describe('single-tab fallback', () => {
        it('is an ordinary client when disabled', () => {
            let intercepted = 0;
            const interceptor: RpcInterceptor = (info, next) => {
                intercepted++;
                return next(info);
            };
            const client = make({interceptors: [interceptor]}, false);
            expect(client.role()).toBe('single');
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);

            client.connect(URL);
            expect(FakeSocket.instances.length).toBe(1);
            expect(client.connectionState()).toBe(ConnectionState.Connecting);
            latest().open();
            expect(client.isConnected()).toBe(true);
            expect(client.transport()).toBe('websocket');
            expect(client.negotiatedSubprotocol()).toBe('');

            const probe = new Probe(client.request('s.S', 'M', bytes(1)));
            expect(intercepted).toBe(1);
            expect(latest().rpcs().length).toBe(1);
            latest().receive(1, FrameFlags.DATA, bytes(2));
            latest().receive(1, TRAILERS, OK);
            expect(probe.values).toEqual([[2]]);
            expect(probe.completed).toBe(true);

            client.reconnect();
            expect(FakeSocket.instances.length).toBe(2);
            client.connect(URL);
            expect(FakeSocket.instances.length).toBe(3);

            client.disconnect();
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            client.destroy();
            client.destroy();
        });

        it('is an ordinary client without BroadcastChannel', () => {
            vi.stubGlobal('BroadcastChannel', undefined);
            expect(multiTabSupported()).toBe(false);
            const client = make();
            expect(client.role()).toBe('single');
        });

        it('streams requests on its own connection, and cancels on unsubscribe', () => {
            const client = make({}, false);
            client.connect(URL);
            latest().open();
            expect(client.reconnectAttempt()).toBe(0);
            expect(client.lastError()).toBeNull();
            const requests = new Subject<Uint8Array>();
            const probe = new Probe(client.requestStream('s.S', 'Chat', requests));
            requests.next(bytes(1));
            requests.next(bytes(2));
            expect(latest().data().map((f) => f.payload[0])).toEqual([1, 2]);
            probe.sub.unsubscribe();
            expect(latest().resets().length).toBe(1);
            expect(requests.observed).toBe(false);
        });

        it('fails calls that end while being issued', () => {
            const client = make({}, false);
            client.connect(URL);
            latest().open();
            const invalid = new Probe(client.request('s.S', 'M', bytes(1), {'bad key': 'x'}));
            expect((invalid.errors[0] as GrpcError).code).toBe(GrpcStatus.INVALID_ARGUMENT);
            const failing = new Probe(client.requestStream('s.S', 'M', new Observable<Uint8Array>((o) => o.error('early'))));
            expect(failing.errors).toEqual(['early']);
            expect(latest().rpcs().length).toBe(0);
        });

        it('backs off re-issues of a resilient stream the server keeps refusing', async () => {
            const client = make({}, false);
            client.connect(URL);
            latest().open();
            const contexts: ResilientStreamContext[] = [];
            new Probe(client.resilientStream('s.S', 'Watch', (ctx) => {
                contexts.push(ctx);
                return bytes(1);
            }));
            latest().receive(1, TRAILERS, 'grpc-status: 14');
            latest().receive(3, TRAILERS, 'grpc-status: 14');
            expect(contexts.length).toBe(2);
            await until(() => contexts.length === 3, 'the delayed re-issue');
        });

        it('defaults its options and its tab id', () => {
            vi.stubGlobal('crypto', {});
            const client = new MultiTabRpcClient();
            clients.push(client);
            expect(client.role()).toBe('idle');
            expect(client.tabId).toMatch(/^[0-9a-z]+-[0-9a-z]+$/);
        });

        it('is supported in this browser', () => {
            expect(multiTabSupported()).toBe(true);
        });

        it('emits its own connection events as a single tab', () => {
            const client = make({}, false);
            const closes: CloseInfo[] = [];
            const fallbacks: WebTransportFallback[] = [];
            const states: ConnectionState[] = [];
            client.closeEvents$.subscribe((c) => closes.push(c));
            client.webTransportFallback$.subscribe((f) => fallbacks.push(f));
            client.connectionState$.subscribe((s) => states.push(s));
            client.connect(URL);
            latest().open();
            latest().drop(1006);
            expect(closes).toEqual([{code: 1006, reason: '', wasClean: false}]);
            expect(states).toEqual([
                ConnectionState.Disconnected, ConnectionState.Connecting, ConnectionState.Connected, ConnectionState.Reconnecting,
            ]);
            (client as unknown as { local: { _webTransportFallback$: Subject<WebTransportFallback> } })
                .local._webTransportFallback$.next({url: 'https://t/wt', code: 1006});
            expect(fallbacks).toEqual([{url: 'https://t/wt', code: 1006}]);
        });
    });

    describe('leader election', () => {
        it('elects one leader; the follower mirrors it without a socket of its own', async () => {
            const {a, b} = await twoTabs();
            expect(a.role()).toBe('leader');
            expect(FakeSocket.instances.length).toBe(1);
            expect(b.isConnected()).toBe(true);
            expect(b.transport()).toBe('websocket');
            expect(b.reconnectAttempt()).toBe(0);
            expect(b.lastError()).toBeNull();
            expect(a.negotiatedSubprotocol()).toBe('');
            expect(b.negotiatedSubprotocol()).toBeNull();

            const states: ConnectionState[] = [];
            b.connectionState$.subscribe((s) => states.push(s));
            expect(states).toEqual([ConnectionState.Connected]);
            expect(b.createTransport()).toBeDefined();
        });

        it('does nothing on a second connect() while the election is under way', async () => {
            const a = make();
            a.connect(URL);
            a.connect(URL);
            await until(() => a.role() === 'leader');
            expect(FakeSocket.instances.length).toBe(1);
        });

        it('reconnects when a leader connect()s again', async () => {
            const {a} = await twoTabs();
            a.connect(URL);
            expect(FakeSocket.instances.length).toBe(2);
            expect(a.connectionState()).toBe(ConnectionState.Connecting);
        });

        it('hands over when the leader leaves, failing proxied calls with UNAVAILABLE', async () => {
            const {a, b, socket} = await twoTabs();
            const c = make();
            c.connect(URL);
            await until(() => c.role() === 'follower' && c.isConnected());

            const plain = new Probe(b.request('s.S', 'Watch', bytes(1), undefined, {kind: 'server_streaming'}));
            const onC = new Probe(c.request('s.S', 'Watch', bytes(2), undefined, {kind: 'server_streaming'}));
            const contexts: ResilientStreamContext[] = [];
            const resilient = new Probe(b.resilientStream('s.S', 'Watch', (ctx) => {
                contexts.push(ctx);
                return bytes(3);
            }));
            await until(() => socket.rpcs().length === 3, 'three calls on the leader');

            a.destroy();
            await until(() => b.role() === 'leader' || c.role() === 'leader', 'a new leader');
            const [leader, follower, leaderProbe, followerProbe] = b.role() === 'leader' ? [b, c, plain, onC] : [c, b, onC, plain];
            await until(() => leaderProbe.errors.length === 1 && followerProbe.errors.length === 1, 'failed calls');
            expect(leaderProbe.errors[0]).toEqual(new GrpcError(GrpcStatus.UNAVAILABLE, 'The leader tab went away'));
            expect(followerProbe.errors[0]).toBeInstanceOf(GrpcError);
            expect((followerProbe.errors[0] as GrpcError).code).toBe(GrpcStatus.UNAVAILABLE);

            expect(FakeSocket.instances.length).toBe(2);
            const next = latest();
            next.open();
            await until(() => follower.isConnected(), 'the follower to see the new leader');
            // The resilient stream was re-issued through the new leader.
            await until(() => next.rpcs().length === 1, 'the resilient stream re-issued');
            expect(contexts).toEqual([{attempt: 0}, {attempt: 1}]);
            expect(resilient.errors).toEqual([]);
            expect(leader.role()).toBe('leader');
        });

        it('hands over when the leader dies without a goodbye', async () => {
            const {a, b, socket} = await twoTabs();
            const probe = new Probe(b.request('s.S', 'Watch', bytes(1)));
            await until(() => socket.rpcs().length === 1);

            // A crashed tab: its lock is released, but it sends nothing.
            const crashed = a as unknown as { destroyed: boolean; releaseLeadership: () => void; channel: BroadcastChannel };
            crashed.destroyed = true;
            crashed.channel.close();
            crashed.releaseLeadership();

            await until(() => b.role() === 'leader', 'takeover');
            expect(probe.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'The leader tab went away')]);
            expect(b.connectionState()).toBe(ConnectionState.Connecting);
        });

        it('announces each finished transition once', async () => {
            const {a, b} = await twoTabs();
            const seen: { t: string; from: string }[] = [];
            const spy = new BroadcastChannel(channelName);
            spy.onmessage = (e) => seen.push(e.data);
            a.connect(URL);
            a.connect(URL); // the same transition twice in one task: one announcement
            await until(() => b.connectionState() === ConnectionState.Connecting);
            a.connect(URL); // an unchanged state in a later task: no announcement
            await settle();
            expect(seen.filter((m) => m.t === 'state' && m.from === a.tabId).length).toBe(1);

            a.connect(URL);
            a.disconnect(); // no longer leader when the announcement would go out
            await settle();
            spy.close();
            expect(seen.filter((m) => m.t === 'state' && m.from === a.tabId).length).toBe(1);
            expect(seen.some((m) => m.t === 'bye')).toBe(true);
        });

        it('releases a lock granted after it left', async () => {
            const {a, b} = await twoTabs();
            // As if b left between the grant and the callback.
            (b as unknown as { generation: number }).generation++;
            a.destroy();
            await settle();
            expect(b.role()).toBe('follower');
            const c = make();
            c.connect(URL);
            await until(() => c.role() === 'leader', 'the lock to be free again');
        });

        it('hands over when the leader disconnects', async () => {
            const {a, b} = await twoTabs();
            a.disconnect();
            expect(a.role()).toBe('idle');
            expect(a.connectionState()).toBe(ConnectionState.Disconnected);
            await until(() => b.role() === 'leader', 'takeover');
            a.connect(URL);
            await until(() => a.role() === 'follower', 'the old leader follows');
        });

        it('mirrors Reconnecting between a goodbye and the next leader, never Disconnected', async () => {
            const {a, b} = await twoTabs();
            const c = make();
            c.connect(URL);
            await until(() => c.role() === 'follower' && c.isConnected());
            const statesB: ConnectionState[] = [];
            const statesC: ConnectionState[] = [];
            b.connectionState$.subscribe((s) => statesB.push(s));
            c.connectionState$.subscribe((s) => statesC.push(s));
            a.disconnect();
            // b queued for the lock first and takes over; c follows it.
            await until(() => b.role() === 'leader');
            latest().open();
            await until(() => c.isConnected() && statesC.length > 1, 'c to follow b');
            expect(statesC).toEqual([ConnectionState.Connected, ConnectionState.Reconnecting,
                ConnectionState.Connecting, ConnectionState.Connected]);
            expect(statesB).not.toContain(ConnectionState.Disconnected);
        });

        it('a follower that disconnects cancels its calls and stops mirroring', async () => {
            const {a, b, socket} = await twoTabs();
            const probe = new Probe(b.request('s.S', 'Watch', bytes(1)));
            await until(() => socket.rpcs().length === 1);
            b.disconnect();
            expect(b.role()).toBe('idle');
            expect(b.connectionState()).toBe(ConnectionState.Disconnected);
            expect(probe.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection closed')]);
            await until(() => socket.resets().length === 1, 'the call cancelled on the leader');
            b.reconnect(); // not joined: nothing happens
            await settle();
            expect(FakeSocket.instances.length).toBe(1);
            expect(a.isConnected()).toBe(true);
        });

        it('a follower can leave while the election is under way', async () => {
            const {a} = await twoTabs();
            const c = make();
            c.connect(URL);
            c.disconnect();
            await settle();
            expect(c.role()).toBe('idle');
            expect(a.role()).toBe('leader');
        });
    });

    describe('proxied calls', () => {
        it('proxies a unary call, its metadata and its response', async () => {
            const {b, socket} = await twoTabs();
            const probe = new Probe(b.request('s.S', 'Get', bytes(1, 2), {'x-request-id': 'r1'}));
            await until(() => socket.rpcs().length === 1);
            expect(socket.headers()[0]).toContain('path: /s.S/Get');
            expect(socket.headers()[0]).toContain('x-request-id: r1');
            const [data] = socket.data();
            expect(data.flags).toBe(FrameFlags.DATA | FrameFlags.EOS);
            expect([...data.payload]).toEqual([1, 2]);

            socket.receive(1, FrameFlags.DATA, bytes(9));
            socket.receive(1, TRAILERS, OK);
            await until(() => probe.completed);
            expect(probe.values).toEqual([[9]]);
        });

        it('proxies a server stream and cancels it on unsubscribe', async () => {
            const {b, socket} = await twoTabs();
            const probe = new Probe(b.request('s.S', 'Watch', bytes(1), undefined, {kind: 'server_streaming'}));
            await until(() => socket.rpcs().length === 1);
            for (let i = 0; i < 10; i++) {
                socket.receive(1, FrameFlags.DATA, bytes(i));
            }
            await until(() => probe.values.length === 10);
            expect(probe.values).toEqual([[0], [1], [2], [3], [4], [5], [6], [7], [8], [9]]);
            probe.sub.unsubscribe();
            await until(() => socket.resets().length === 1, 'RST_STREAM');
            expect(socket.resets()[0].streamId).toBe(1);
        });

        it('proxies a client stream with EOS on its last message', async () => {
            const {b, socket} = await twoTabs();
            const probe = new Probe(b.requestClientStream('s.S', 'Upload', [bytes(1), bytes(2), bytes(3)]));
            await until(() => socket.data().length === 3);
            expect(socket.data().map((f) => [f.flags, ...f.payload])).toEqual([
                [FrameFlags.DATA, 1], [FrameFlags.DATA, 2], [FrameFlags.DATA | FrameFlags.EOS, 3],
            ]);
            socket.receive(1, FrameFlags.DATA, bytes(6));
            socket.receive(1, TRAILERS, OK);
            await until(() => probe.completed);
            expect(probe.values).toEqual([[6]]);
        });

        it('forwards bidi requests in order, including those sent before a leader was known, then the half-close', async () => {
            const {socket} = await twoTabs();
            const c = make();
            const requests = new Subject<Uint8Array>();
            const probe = new Probe(c.requestStream('s.S', 'Chat', requests));
            requests.next(bytes(100)); // before connect(): buffered
            c.connect(URL);
            requests.next(bytes(101)); // during the election
            await until(() => c.role() === 'follower');
            await until(() => socket.rpcs().length === 1);
            for (let i = 0; i < 20; i++) {
                requests.next(bytes(i));
            }
            requests.complete();
            await until(() => socket.sent.some((f) => f.flags === FrameFlags.EOS), 'the half-close');
            expect(socket.data().map((f) => f.payload[0])).toEqual([100, 101, ...Array.from({length: 20}, (_, i) => i)]);
            const eos = socket.sent.find((f) => f.flags === FrameFlags.EOS)!;
            expect(eos.payload.length).toBe(0);

            socket.receive(1, FrameFlags.DATA, bytes(1));
            socket.receive(1, FrameFlags.DATA, bytes(2));
            socket.receive(1, TRAILERS, OK);
            await until(() => probe.completed);
            expect(probe.values).toEqual([[1], [2]]);
        });

        it('cancels the call when its requests fail', async () => {
            const {b, socket} = await twoTabs();
            const requests = new Subject<Uint8Array>();
            const probe = new Probe(b.requestStream('s.S', 'Chat', requests));
            await until(() => socket.rpcs().length === 1);
            const error = new Error('source failed');
            requests.error(error);
            expect(probe.errors).toEqual([error]);
            await until(() => socket.resets().length === 1, 'RST_STREAM');
        });

        it('fails a call whose requests fail before it was sent', () => {
            const c = make();
            const requests = new Subject<Uint8Array>();
            const probe = new Probe(c.requestStream('s.S', 'Chat', requests));
            requests.error(new Error('early'));
            expect(probe.errors).toEqual([new Error('early')]);
            probe.sub.unsubscribe();
            c.connect(URL);
        });

        it('passes a call failure back as a GrpcError', async () => {
            const {b, socket} = await twoTabs();
            const probe = new Probe(b.request('s.S', 'Get', bytes(1)));
            await until(() => socket.rpcs().length === 1);
            socket.receive(1, TRAILERS, 'grpc-status: 5\ngrpc-message: gone');
            await until(() => probe.errors.length === 1);
            expect(probe.errors[0]).toEqual(new GrpcError(GrpcStatus.NOT_FOUND, 'gone'));
            expect(probe.errors[0]).toBeInstanceOf(GrpcError);

            const invalid = new Probe(b.request('s.S', 'Get', bytes(1), {'bad key': 'x'}));
            await until(() => invalid.errors.length === 1);
            expect((invalid.errors[0] as GrpcError).code).toBe(GrpcStatus.INVALID_ARGUMENT);
        });

        it('runs interceptors in the calling tab only', async () => {
            const counts = {a: 0, b: 0};
            const tag = (tab: 'a' | 'b'): RpcInterceptor => (info, next) => {
                counts[tab]++;
                info.metadata['x-tab'] = tab;
                return next(info);
            };
            const {b, socket} = await twoTabs({interceptors: [tag('a')]}, {interceptors: [tag('b')]});
            new Probe(b.request('s.S', 'Get', bytes(1)));
            await until(() => socket.rpcs().length === 1);
            expect(counts).toEqual({a: 0, b: 1});
            expect(socket.headers()[0]).toContain('x-tab: b');
        });

        it('authenticates proxied calls with the leader token and never sends the follower token', async () => {
            const {a, b, socket} = await twoTabs();
            const seen: unknown[] = [];
            const spy = new BroadcastChannel(channelName);
            spy.onmessage = (e) => seen.push(e.data);
            a.setAuthToken('leader-token');
            b.setAuthToken('follower-token');
            new Probe(b.request('s.S', 'Get', bytes(1)));
            await until(() => socket.rpcs().length === 1);
            await settle();
            spy.close();
            expect(socket.headers()[0]).toContain('authorization: Bearer leader-token');
            expect(socket.headers()[0]).not.toContain('follower-token');
            expect(JSON.stringify(seen)).not.toContain('token');
        });

        it('cancels the calls it serves for a tab that closed', async () => {
            const {b, socket} = await twoTabs();
            new Probe(b.request('s.S', 'Watch', bytes(1)));
            await until(() => socket.rpcs().length === 1);

            // A crashed follower: its tab lock is released, but it sends nothing.
            const c = make();
            c.connect(URL);
            await until(() => c.role() === 'follower' && c.isConnected());
            const other = new Probe(c.request('s.S', 'Watch', bytes(2)));
            await until(() => socket.rpcs().length === 2);

            const crashed = b as unknown as { destroyed: boolean; releaseTabLock: () => void; channel: BroadcastChannel };
            crashed.destroyed = true;
            crashed.channel.close();
            crashed.releaseTabLock();
            await until(() => socket.resets().length === 1, 'RST_STREAM for the closed tab');
            expect(socket.resets()[0].streamId).toBe(1);
            socket.receive(3, FrameFlags.DATA, bytes(5));
            await until(() => other.values.length === 1, 'the other tab still served');
        });

        it('waits for connect(), and fails waiting calls on disconnect()', async () => {
            const c = make();
            const probe = new Probe(c.request('s.S', 'Get', bytes(1)));
            await settle();
            expect(probe.values).toEqual([]);
            c.disconnect();
            expect(probe.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection closed before request was sent')]);
        });

        it('sends calls made before connect() once it leads', async () => {
            const c = make();
            const probe = new Probe(c.request('s.S', 'Get', bytes(7)));
            c.connect(URL);
            await until(() => c.role() === 'leader');
            latest().open();
            expect(latest().rpcs().length).toBe(1);
            latest().receive(1, TRAILERS, OK);
            expect(probe.completed).toBe(true);
        });

        it('a call cancelled while waiting is not sent', async () => {
            const {socket} = await twoTabs();
            const c = make();
            const probe = new Probe(c.request('s.S', 'Get', bytes(1)));
            probe.sub.unsubscribe();
            c.connect(URL);
            await until(() => c.role() === 'follower');
            await settle();
            expect(socket.rpcs().length).toBe(0);
        });

        it('ignores replies for calls it does not know and messages that are not for it', async () => {
            const {a, b, socket} = await twoTabs();
            const raw = new BroadcastChannel(channelName);
            const envelope = {v: 1, from: 'ghost'};
            raw.postMessage(null);
            raw.postMessage('text');
            raw.postMessage({v: 2, from: 'ghost', t: 'hello'});
            raw.postMessage({v: 1, t: 'hello'});
            raw.postMessage({...envelope, t: 'cancel', to: a.tabId, id: 999});
            raw.postMessage({...envelope, t: 'data', to: a.tabId, id: 999, payload: bytes(1)});
            raw.postMessage({...envelope, t: 'end', to: a.tabId, id: 999});
            raw.postMessage({...envelope, t: 'call', to: 'someone-else', id: 1, service: 's.S', method: 'M',
                metadata: {}, kind: 'unary', attempt: 0, initial: [bytes(1)], ended: true});
            raw.postMessage({...envelope, t: 'data', to: 'someone-else', id: 1, payload: bytes(1)});
            raw.postMessage({...envelope, t: 'reconnect', to: 'someone-else'});
            raw.postMessage({...envelope, t: 'next', to: b.tabId, id: 999, payload: bytes(1)});
            raw.postMessage({...envelope, t: 'next', to: 'someone-else', id: 1, payload: bytes(1)});
            raw.postMessage({...envelope, t: 'auth', error: {kind: 'auth', code: 4401, reason: '', timestamp: 0}});
            raw.postMessage({...envelope, t: 'close', info: {code: 1000, reason: '', wasClean: true}});
            raw.postMessage({...envelope, t: 'fallback', fallback: {url: 'x', code: 1}});
            raw.postMessage({...envelope, t: 'bye'});
            raw.postMessage({...envelope, t: 'complete', to: a.tabId, id: 1});
            // A late announcement from a leader older than the current one.
            raw.postMessage({...envelope, t: 'state', since: 0, state: ConnectionState.Disconnected, reconnectAttempt: 0,
                lastError: null, transport: null});
            await settle();
            raw.close();

            expect(socket.rpcs().length).toBe(0);
            expect(FakeSocket.instances.length).toBe(1);
            expect(b.isConnected()).toBe(true);
            expect(b.role()).toBe('follower');

            // A duplicate call message is served once.
            const call = {...envelope, t: 'call', to: a.tabId, id: 5, service: 's.S', method: 'M',
                metadata: {}, kind: 'unary', attempt: 0, initial: [bytes(1)], ended: true};
            const raw2 = new BroadcastChannel(channelName);
            raw2.postMessage(call);
            raw2.postMessage(call);
            await until(() => socket.rpcs().length === 1);
            await settle();
            raw2.close();
            expect(socket.rpcs().length).toBe(1);
        });
    });

    describe('hardening', () => {
        it('drops malformed messages without throwing and without reaching the connection', async () => {
            const {a, b, socket} = await twoTabs();
            const errors: unknown[] = [];
            const onError = (e: ErrorEvent) => errors.push(e.error);
            window.addEventListener('error', onError);
            const raw = new BroadcastChannel(channelName);
            const envelope = {v: 1, from: 'ghost'};
            const call = {...envelope, t: 'call', to: a.tabId, id: 1, service: 's.S', method: 'M',
                metadata: {}, kind: 'unary', attempt: 0, initial: [bytes(1)], ended: true};
            raw.postMessage({...call, metadata: {'x-a': 1}});
            raw.postMessage({...call, initial: ['text']});
            raw.postMessage({...call, initial: 'text'});
            raw.postMessage({...call, service: 42});
            raw.postMessage({...call, kind: 'other'});
            raw.postMessage({...call, id: -1});
            raw.postMessage({...envelope, t: 'state', since: 'x'});
            raw.postMessage({...envelope, t: 'unknown'});
            await settle();
            raw.close();
            window.removeEventListener('error', onError);
            expect(errors).toEqual([]);
            expect(socket.rpcs().length).toBe(0);
            expect(b.isConnected()).toBe(true);
        });

        it('falls back to a connection of its own when Web Locks refuse the election', async () => {
            const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const c = make();
            const waiting = new Probe(c.request('s.S', 'Get', bytes(1)));
            vi.spyOn(navigator.locks, 'request').mockImplementation(() => Promise.reject(new DOMException('opaque origin', 'SecurityError')));
            c.connect(URL);
            await until(() => c.role() === 'single', 'the single-tab fallback');
            expect(warn).toHaveBeenCalledWith('[MultiTabRpcClient] Web Locks unavailable (SecurityError); this tab uses its own connection');
            expect(c.connectionState()).toBe(ConnectionState.Connecting);
            latest().open();
            expect(latest().rpcs().length).toBe(1); // the waiting call went out
            latest().receive(1, TRAILERS, OK);
            expect(waiting.completed).toBe(true);
            c.disconnect();
            expect(c.connectionState()).toBe(ConnectionState.Disconnected);
        });

        it('falls back when queueing for leadership fails, failing calls sent to the leader', async () => {
            const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const {socket} = await twoTabs();
            const real = navigator.locks.request.bind(navigator.locks);
            let rejectQueue!: (err: unknown) => void;
            vi.spyOn(navigator.locks, 'request').mockImplementation(((name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) => {
                if (options.ifAvailable || name.includes(':tab:')) {
                    return real(name, options, callback);
                }
                return new Promise((_resolve, reject) => (rejectQueue = reject));
            }) as typeof navigator.locks.request);
            const c = make();
            c.connect(URL);
            await until(() => c.role() === 'follower' && c.isConnected(), 'c to follow');
            const proxied = new Probe(c.request('s.S', 'Watch', bytes(1)));
            await until(() => socket.rpcs().length === 1);
            rejectQueue('not supported');
            await until(() => c.role() === 'single');
            expect(warn).toHaveBeenCalledWith('[MultiTabRpcClient] Web Locks unavailable (string); this tab uses its own connection');
            expect(proxied.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'The leader tab went away')]);
            expect(FakeSocket.instances.length).toBe(2); // its own connection
        });

        it('ignores a lock failure of an election it already left', async () => {
            const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            let reject!: (err: unknown) => void;
            vi.spyOn(navigator.locks, 'request').mockImplementation(() => new Promise((_resolve, r) => (reject = r)));
            const c = make();
            c.connect(URL);
            c.disconnect();
            reject(new DOMException('denied', 'SecurityError'));
            await settle();
            expect(c.role()).toBe('idle');
            expect(warn).not.toHaveBeenCalled();
        });

        it('followers show Reconnecting as soon as the leader tab is gone, before a new leader', async () => {
            const {a, b, socket} = await twoTabs();
            const c = make();
            c.connect(URL);
            await until(() => c.role() === 'follower' && c.isConnected());
            const proxied = new Probe(b.request('s.S', 'Watch', bytes(1)));
            await until(() => socket.rpcs().length === 1);
            // c no longer watches (as if its leader changed between grant and callback).
            (c as unknown as { leaderWatch: AbortController | null }).leaderWatch = null;

            // A crashed tab: its tab lock is free, it sends nothing, and (for
            // now) still holds the leader lock.
            const crashed = a as unknown as { destroyed: boolean; releaseTabLock: () => void; channel: BroadcastChannel };
            crashed.destroyed = true;
            crashed.channel.close();
            crashed.releaseTabLock();
            await until(() => b.connectionState() === ConnectionState.Reconnecting, 'b to notice');
            expect(b.transport()).toBeNull();
            expect(proxied.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'The leader tab went away')]);
            await settle();
            expect(c.connectionState()).toBe(ConnectionState.Connected);
            expect(b.role()).toBe('follower');
        });

        it('fails a call at once after disconnect(), but waits before the first connect()', async () => {
            const {b} = await twoTabs();
            b.disconnect();
            const call = new Probe(b.request('s.S', 'Get', bytes(1)));
            expect(call.errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Not connected')]);
            const fresh = make();
            const waiting = new Probe(fresh.request('s.S', 'Get', bytes(1)));
            expect(waiting.errors).toEqual([]);
        });

        it('releases the tab lock when destroyed before it was granted', async () => {
            const c = make();
            c.destroy();
            await settle();
            const name = `${channelName}:leader:tab:${c.tabId}`;
            const free = await navigator.locks.request(name, {ifAvailable: true}, (lock) => lock !== null);
            expect(free).toBe(true);
        });

        it('is a single-tab client that never connects in a server render', () => {
            const c = make({server: true});
            expect(c.role()).toBe('single');
            c.connect(URL);
            expect(FakeSocket.instances.length).toBe(0);
            expect(new Probe(c.request('s.S', 'Get', bytes(1))).errors)
                .toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Not available during server rendering')]);
        });
    });

    describe('mirrored state', () => {
        it('mirrors a lost connection, its close event and the reconnect', async () => {
            const {b, socket} = await twoTabs();
            const closes: CloseInfo[] = [];
            b.closeEvents$.subscribe((c) => closes.push(c));
            socket.drop(1006, 'gone');
            await until(() => b.connectionState() === ConnectionState.Reconnecting, 'Reconnecting');
            await until(() => b.reconnectAttempt() === 1);
            expect(b.lastError()?.kind).toBe('closed');
            expect(b.transport()).toBeNull();
            await until(() => closes.length === 1);
            expect(closes[0]).toEqual({code: 1006, reason: 'gone', wasClean: false});

            await until(() => FakeSocket.instances.length === 2, 'the leader to retry');
            latest().open();
            await until(() => b.isConnected());
            expect(b.reconnectAttempt()).toBe(0);
        });

        it('mirrors an auth failure; connect() in the follower asks the leader to reconnect', async () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const failures: ConnectionError[] = [];
            const {a, b, socket} = await twoTabs({}, {onAuthFailure: (e) => failures.push(e)});
            const emitted: ConnectionError[] = [];
            b.authFailure$.subscribe((e) => emitted.push(e));
            socket.drop(4401, 'refused');
            await until(() => b.connectionState() === ConnectionState.AuthFailed, 'AuthFailed');
            await until(() => failures.length === 1);
            expect(emitted).toEqual(failures);
            expect(failures[0].kind).toBe('auth');

            b.connect(URL);
            await until(() => FakeSocket.instances.length === 2, 'the leader to reconnect');
            expect(a.connectionState()).toBe(ConnectionState.Reconnecting);
        });

        it('connect() in a connected follower changes nothing', async () => {
            const {b} = await twoTabs();
            b.connect(URL);
            await settle();
            expect(FakeSocket.instances.length).toBe(1);
        });

        it('reconnect() in a follower reconnects the leader', async () => {
            const {b} = await twoTabs();
            b.reconnect();
            await until(() => FakeSocket.instances.length === 2, 'reconnect');
        });

        it('mirrors WebTransport fallbacks', async () => {
            const {a, b} = await twoTabs();
            const own: WebTransportFallback[] = [];
            const mirrored: WebTransportFallback[] = [];
            a.webTransportFallback$.subscribe((f) => own.push(f));
            b.webTransportFallback$.subscribe((f) => mirrored.push(f));
            (a as unknown as { local: { _webTransportFallback$: Subject<WebTransportFallback> } })
                .local._webTransportFallback$.next({url: 'https://t/wt', code: 1006});
            await until(() => mirrored.length === 1);
            expect(own).toEqual(mirrored);
        });

        it('reports an onAuthFailure callback that throws', async () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const errorLog = vi.spyOn(console, 'error').mockReturnValue(undefined);
            const client = make({
                onAuthFailure: () => {
                    throw new Error('callback bug');
                },
            }, false);
            client.connect(URL);
            latest().open();
            latest().drop(4401);
            expect(errorLog).toHaveBeenCalledWith('[MultiTabRpcClient] onAuthFailure callback threw', expect.any(Error));
        });
    });
});

describe('multi-tab protocol', () => {
    it('recognises its own messages only', () => {
        expect(isTabMessage({v: 1, from: 'a', t: 'hello'})).toBe(true);
        expect(isTabMessage(undefined)).toBe(false);
        expect(isTabMessage({v: 1, from: 2, t: 'hello'})).toBe(false);
        expect(isTabMessage({v: 1, from: 'a'})).toBe(false);
        expect(isTabMessage({v: 1, from: 'a', t: 'toString'})).toBe(false);
        expect(isTabMessage({v: 1, from: 'a', t: 'nope'})).toBe(false);
    });

    const env = {v: 1, from: 'a'};
    const error = {kind: 'auth', code: 4401, reason: 'refused', status: GrpcStatus.UNAUTHENTICATED, timestamp: 1};
    const call = {t: 'call', to: 'b', id: 1, service: 's.S', method: 'M', metadata: {'x-a': 'v'}, kind: 'bidi_streaming',
        attempt: 0, initial: [bytes(1)], ended: false};
    const state = {t: 'state', since: 1, state: ConnectionState.Connected, reconnectAttempt: 0, lastError: null, transport: 'websocket'};

    it.each([
        {t: 'hello'},
        {t: 'bye'},
        state,
        {...state, lastError: {kind: 'closed', code: null, reason: '', timestamp: 2}, transport: null},
        {t: 'auth', error},
        {t: 'close', info: {code: 1000, reason: '', wasClean: true}},
        {t: 'fallback', fallback: {url: 'https://x', code: 1006}},
        {t: 'reconnect', to: 'b'},
        call,
        {t: 'data', to: 'b', id: 1, payload: bytes(1)},
        {t: 'end', to: 'b', id: 1},
        {t: 'cancel', to: 'b', id: 1},
        {t: 'next', to: 'b', id: 1, payload: bytes()},
        {t: 'complete', to: 'b', id: 1},
        {t: 'error', to: 'b', id: 1, code: GrpcStatus.UNAVAILABLE, message: 'gone'},
    ])('accepts a well-formed $t message', (message) => {
        expect(isTabMessage({...env, ...message})).toBe(true);
    });

    it.each([
        ['state without a valid state', {...state, state: 'sleeping'}],
        ['state with a bad lastError', {...state, lastError: {kind: 'auth'}}],
        ['state with a bad transport', {...state, transport: 'pigeon'}],
        ['auth with an unknown status', {t: 'auth', error: {...error, status: 99}}],
        ['auth with a bad code', {t: 'auth', error: {...error, code: '4401'}}],
        ['close without info', {t: 'close'}],
        ['close with a string wasClean', {t: 'close', info: {code: 1000, reason: '', wasClean: 'yes'}}],
        ['fallback without a url', {t: 'fallback', fallback: {code: 1}}],
        ['reconnect without a recipient', {t: 'reconnect'}],
        ['call with array metadata', {...call, metadata: ['x']}],
        ['call with a non-string metadata value', {...call, metadata: {'x-a': 1}}],
        ['call with a non-byte initial message', {...call, initial: [[1]]}],
        ['call with a fractional id', {...call, id: 1.5}],
        ['call with a string ended', {...call, ended: 'no'}],
        ['data with a plain-array payload', {t: 'data', to: 'b', id: 1, payload: [1]}],
        ['end without an id', {t: 'end', to: 'b'}],
        ['next without a recipient', {t: 'next', id: 1, payload: bytes()}],
        ['error with a non-numeric code', {t: 'error', to: 'b', id: 1, code: 'x', message: ''}],
        ['error without a message', {t: 'error', to: 'b', id: 1, code: 2}],
    ])('drops %s', (_what, message) => {
        expect(isTabMessage({...env, ...message})).toBe(false);
    });

    it('sends a GrpcError as its status, anything else as UNKNOWN without its message', () => {
        expect(toWireError(new GrpcError(GrpcStatus.NOT_FOUND, 'gone'))).toEqual({code: GrpcStatus.NOT_FOUND, message: 'gone'});
        expect(toWireError(new Error('secret detail'))).toEqual({code: GrpcStatus.UNKNOWN, message: 'The call failed in the leader tab'});
    });
});
