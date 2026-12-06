import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ConnectionState, NgGoRpcClient, WebTransportFallback} from './client';
import {decodeFrame, encodeFrame, FrameFlags} from './frame';
import {WebTransportSocket} from './webtransport-socket';

/**
 * A WebTransport double. The test is the server: it reads what the client
 * wrote with `written()`, answers with `push()` and ends with `end()`.
 */
class FakeWebTransport {
    static instances: FakeWebTransport[] = [];
    readonly ready: Promise<void>;
    readonly closed: Promise<{ closeCode?: number; reason?: string }>;
    closedWith: { closeCode?: number; reason?: string } | null = null;
    chunks: Uint8Array[] = [];
    private resolveReady!: () => void;
    private rejectReady!: (e: Error) => void;
    private resolveClosed!: (v: { closeCode?: number; reason?: string }) => void;
    private rejectClosed!: (e: Error) => void;
    private controller!: ReadableStreamDefaultController<Uint8Array>;

    constructor(public url: string, public options: WebTransportOptions) {
        FakeWebTransport.instances.push(this);
        this.ready = new Promise((res, rej) => {
            this.resolveReady = res;
            this.rejectReady = rej;
        });
        this.closed = new Promise((res, rej) => {
            this.resolveClosed = res;
            this.rejectClosed = rej;
        });
    }

    async createBidirectionalStream() {
        const readable = new ReadableStream<Uint8Array>({start: (c) => void (this.controller = c)});
        const writable = new WritableStream<Uint8Array>({write: (chunk) => void this.chunks.push(new Uint8Array(chunk))});
        return {readable, writable};
    }

    close(info: { closeCode?: number; reason?: string }): void {
        this.closedWith = info;
        this.resolveClosed(info);
    }

    // --- test side ---
    accept(): void {
        this.resolveReady();
    }

    refuse(): void {
        const err = new Error('net::ERR_QUIC_PROTOCOL_ERROR');
        this.rejectReady(err);
        this.rejectClosed(err);
    }

    push(...frames: Uint8Array[]): void {
        for (const f of frames) {
            this.controller.enqueue(f);
        }
    }

    /** Errors the stream, as a browser does just before `closed` settles. */
    breakStream(): void {
        this.controller.error(new Error('stream reset'));
    }

    end(closeCode: number, reason = ''): void {
        this.resolveClosed({closeCode, reason});
    }

    written(): string[] {
        return this.chunks.map((c) => {
            const f = decodeFrame(new Uint8Array(c).buffer);
            return `${f.streamId}:${f.flags}:${new TextDecoder().decode(f.payload)}`;
        });
    }
}

const headers = (streamId: number, s: string) => encodeFrame(streamId, FrameFlags.HEADERS, new TextEncoder().encode(s));
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe('WebTransportSocket', () => {
    beforeEach(() => {
        FakeWebTransport.instances = [];
        vi.stubGlobal('WebTransport', FakeWebTransport);
    });
    afterEach(() => vi.unstubAllGlobals());

    function make(offer: string[] | null = ['nggorpc.v1', 'nggorpc.ticket.t1'], certHash?: string) {
        const sock = new WebTransportSocket('https://rpc.test/wt', offer, {connectTimeout: 1000, maxFrameSize: 1 << 20, certHash});
        const events: string[] = [];
        sock.onopen = () => void events.push('open');
        sock.onmessage = (e) => void events.push(`msg:${decodeFrame(e.data as ArrayBuffer).streamId}`);
        sock.onclose = (e) => void events.push(`close:${e.code}`);
        return {sock, events, wt: FakeWebTransport.instances[0]};
    }

    it('sends the offer in the first frame and opens on the selection', async () => {
        const {sock, events, wt} = make();
        wt.accept();
        await flush();
        expect(wt.written()).toEqual([`0:${FrameFlags.HEADERS}:nggorpc-subprotocols: nggorpc.v1, nggorpc.ticket.t1`]);
        expect(wt.url).toBe('https://rpc.test/wt'); // the ticket is not in the URL

        // Reply and a DATA frame, split awkwardly across chunks.
        const bytes = new Uint8Array([...headers(0, 'nggorpc-subprotocol: nggorpc.v1'), ...encodeFrame(3, FrameFlags.DATA, new Uint8Array([7]))]);
        wt.push(bytes.subarray(0, 5), bytes.subarray(5, 40), bytes.subarray(40));
        await flush();
        expect(events).toEqual(['open', 'msg:3']);
        expect(sock.protocol).toBe('nggorpc.v1');
        expect(sock.readyState).toBe(1);
    });

    it('reassembles frames from coalesced and byte-sized chunks with their payloads intact', async () => {
        const {sock, wt} = make();
        const payloads: number[][] = [];
        sock.onmessage = (e) => void payloads.push([...decodeFrame(e.data as ArrayBuffer).payload]);
        wt.accept();
        await flush();
        const big = Uint8Array.from({length: 5000}, (_, i) => i % 251);
        const a = encodeFrame(1, FrameFlags.DATA, new Uint8Array([1, 2]));
        const b = encodeFrame(3, FrameFlags.DATA, new Uint8Array([3]));
        const c = encodeFrame(5, FrameFlags.DATA, big);
        // Handshake reply and two frames in one chunk, then the big frame one byte at a time.
        wt.push(new Uint8Array([...headers(0, 'nggorpc-subprotocol: nggorpc.v1'), ...a, ...b]));
        wt.push(...Array.from(c, (byte) => new Uint8Array([byte])));
        await flush();
        expect(payloads.slice(0, 2)).toEqual([[1, 2], [3]]);
        expect(payloads[2]).toEqual([...big]);
    });

    it('closes with 1009 on a frame larger than maxFrameSize', async () => {
        const {events, wt} = make();
        wt.accept();
        await flush();
        wt.push(headers(0, 'nggorpc-subprotocol: nggorpc.v1'));
        const header = encodeFrame(3, FrameFlags.DATA, new Uint8Array(0));
        new DataView(header.buffer).setUint32(5, (1 << 20) + 1, false);
        wt.push(header);
        await flush();
        expect(events).toEqual(['open', 'close:1009']);
    });

    it('reports the session close code even when the stream ends first', async () => {
        const {events, wt} = make();
        wt.accept();
        await flush();
        wt.push(headers(0, 'nggorpc-subprotocol: nggorpc.v1'));
        await flush();
        wt.breakStream();
        await flush();
        wt.end(1008, 'session revoked');
        await flush();
        expect(events).toEqual(['open', 'close:1008']);
    });

    it('closes with 1006 when the stream ends and no close code follows', async () => {
        vi.useFakeTimers();
        try {
            const {events, wt} = make();
            wt.accept();
            await vi.advanceTimersByTimeAsync(0);
            wt.push(headers(0, 'nggorpc-subprotocol: nggorpc.v1'));
            await vi.advanceTimersByTimeAsync(0);
            wt.breakStream();
            await vi.advanceTimersByTimeAsync(1000);
            expect(events).toEqual(['open', 'close:1006']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('fails like a browser WebSocket when an offer gets no selection', async () => {
        const {events, wt} = make();
        wt.accept();
        await flush();
        wt.push(headers(0, 'nggorpc-subprotocol: '));
        await flush();
        expect(events).toEqual(['close:1006']);
    });

    it('passes a certificate hash to the browser', () => {
        const {wt} = make(null, 'AQID');
        expect(wt.options.serverCertificateHashes?.[0].algorithm).toBe('sha-256');
        expect([...new Uint8Array(wt.options.serverCertificateHashes![0].value as Uint8Array)]).toEqual([1, 2, 3]);
    });

    it('reports a refused credential with the server code', async () => {
        const {events, wt} = make();
        wt.accept();
        await flush();
        wt.end(4401, 'unauthorized');
        await flush();
        expect(events).toEqual(['close:4401']);
    });

    it('times out a session that does not open', async () => {
        vi.useFakeTimers();
        try {
            const {events} = make();
            vi.advanceTimersByTime(1000);
            expect(events).toEqual(['close:1006']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('refuses to send before it is open', () => {
        const {sock} = make();
        expect(() => sock.send(new Uint8Array(1))).toThrow();
    });
});

describe('NgGoRpcClient transport selection', () => {
    const KEY = 'nggorpc.webtransport:ws://app.test/ws';
    let sockets: { readyState: number; onopen: (() => void) | null; onmessage: ((e: MessageEvent) => void) | null; onclose: ((e: CloseEvent) => void) | null; send: (d: Uint8Array) => void; close: () => void; protocol: string }[];
    let client: NgGoRpcClient;

    beforeEach(() => {
        localStorage.clear();
        sockets = [];
        FakeWebTransport.instances = [];
        vi.stubGlobal('WebTransport', FakeWebTransport);
        vi.stubGlobal('WebSocket', Object.assign(function (this: unknown) {
            const s = {readyState: 0, protocol: '', onopen: null, onmessage: null, onclose: null, send: vi.fn(), close: vi.fn()};
            sockets.push(s);
            return s;
        }, {OPEN: 1}));
    });

    afterEach(() => {
        client?.disconnect();
        vi.unstubAllGlobals();
    });

    function openWs(i: number, settings: string): void {
        sockets[i].readyState = 1;
        sockets[i].onopen!();
        sockets[i].onmessage!(new MessageEvent('message', {data: headers(0, settings).buffer}));
    }

    it('learns the endpoint with per-stream flow control off too: the hello is still sent', () => {
        client = new NgGoRpcClient({webTransport: true, streamWindowSize: 0});
        client.connect('ws://app.test/ws', true);
        openWs(0, 'nggorpc-webtransport: https://app.test:4433/wt');
        expect(sockets[0].send).toHaveBeenCalledWith(headers(0, ''));
        expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({url: 'https://app.test:4433/wt'});
    });

    it('learns the endpoint over WebSocket and uses it on the next connection', async () => {
        client = new NgGoRpcClient({webTransport: true});
        client.connect('ws://app.test/ws', true);
        openWs(0, 'nggorpc-window: 262144\nnggorpc-webtransport: https://app.test:4433/wt\nnggorpc-webtransport-cert-hash: AQID');
        expect(client.transport()).toBe('websocket');
        expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({url: 'https://app.test:4433/wt', certHash: 'AQID'});

        client.reconnect();
        const wt = FakeWebTransport.instances[0];
        expect(wt.url).toBe('https://app.test:4433/wt');
        wt.accept();
        await flush();
        wt.push(headers(0, 'nggorpc-subprotocol: '));
        await flush();
        expect(client.transport()).toBe('webtransport');
        // The hello goes over WebTransport too.
        expect(wt.written()[1]).toBe(`0:${FrameFlags.HEADERS}:nggorpc-window: 262144`);
    });

    it('falls back to WebSocket at once and skips the endpoint afterwards', async () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt'}));
        client = new NgGoRpcClient({webTransport: true});
        const fallbacks: WebTransportFallback[] = [];
        client.webTransportFallback$.subscribe((f) => fallbacks.push(f));
        const closes: number[] = [];
        client.closeEvents$.subscribe((c) => closes.push(c.code));
        client.connect('ws://app.test/ws', true);
        client.request('svc', 'M', new Uint8Array([1])).subscribe({error: () => undefined});

        FakeWebTransport.instances[0].refuse();
        await flush();
        expect(fallbacks).toEqual([{url: 'https://app.test:4433/wt', code: 1006}]);
        expect(closes).toEqual([1006]); // reported, but not a connection loss:
        expect(sockets.length).toBe(1); // WebSocket opened without backoff
        expect(JSON.parse(localStorage.getItem(KEY)!).failedUntil).toBeGreaterThan(Date.now());

        openWs(0, 'nggorpc-window: 262144\nnggorpc-webtransport: https://app.test:4433/wt');
        expect(sockets[0].send).toHaveBeenCalledTimes(3); // hello + the queued request
        client.reconnect();
        expect(FakeWebTransport.instances.length).toBe(1); // in cooldown
        expect(sockets.length).toBe(2);
    });

    it('falls back to WebSocket once and keeps the cooldown when localStorage refuses writes', async () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt'}));
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('quota', 'QuotaExceededError');
        });
        vi.spyOn(console, 'warn').mockReturnValue(undefined);
        try {
            client = new NgGoRpcClient({webTransport: true});
            client.connect('ws://app.test/ws', true);
            FakeWebTransport.instances[0].refuse();
            await flush();
            expect(FakeWebTransport.instances.length).toBe(1);
            expect(sockets.length).toBe(1);
            client.reconnect();
            expect(FakeWebTransport.instances.length).toBe(1); // still in cooldown
            expect(sockets.length).toBe(2);
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('does not fall back to WebSocket when disconnect() ends a pending session', async () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt'}));
        client = new NgGoRpcClient({webTransport: true});
        const fallbacks: WebTransportFallback[] = [];
        client.webTransportFallback$.subscribe((f) => fallbacks.push(f));
        client.connect('ws://app.test/ws', true);
        expect(FakeWebTransport.instances.length).toBe(1);

        client.disconnect();
        await flush();
        expect(fallbacks).toEqual([]);
        expect(sockets.length).toBe(0);
        expect(JSON.parse(localStorage.getItem(KEY)!).failedUntil).toBeUndefined();
    });

    it('uses WebSocket when the advertised endpoint cannot be used at all', () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt', certHash: '%%not base64%%'}));
        client = new NgGoRpcClient({webTransport: true});
        const fallbacks: WebTransportFallback[] = [];
        client.webTransportFallback$.subscribe((f) => fallbacks.push(f));
        expect(() => client.connect('ws://app.test/ws', true)).not.toThrow();
        expect(sockets.length).toBe(1);
        expect(fallbacks).toEqual([{url: 'https://app.test:4433/wt', code: 1006}]);
        expect(JSON.parse(localStorage.getItem(KEY)!).failedUntil).toBeGreaterThan(Date.now());
    });

    it('falls back to WebSocket with reconnection disabled too', async () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt'}));
        client = new NgGoRpcClient({webTransport: true});
        client.connect('ws://app.test/ws', false);
        FakeWebTransport.instances[0].refuse();
        await flush();
        expect(sockets.length).toBe(1);
        expect(JSON.parse(localStorage.getItem(KEY)!).failedUntil).toBeGreaterThan(Date.now());
    });

    it('ends in-flight calls with UNAVAILABLE on disconnect()', () => {
        client = new NgGoRpcClient({});
        client.connect('ws://app.test/ws', true);
        openWs(0, 'nggorpc-window: 262144');
        const errors: unknown[] = [];
        client.request('svc', 'M', new Uint8Array([1])).subscribe({error: (e) => errors.push(e)});
        client.disconnect();
        expect(errors).toHaveLength(1);
        expect((errors[0] as {code: number}).code).toBe(14); // UNAVAILABLE
        // A late frame from the released socket is ignored.
        sockets[0].onmessage!(new MessageEvent('message', {data: headers(1, 'x: y').buffer}));
    });

    it('ignores a late close event from a socket it already let go of', () => {
        client = new NgGoRpcClient({});
        client.connect('ws://app.test/ws', true);
        openWs(0, 'nggorpc-window: 262144');
        client.disconnect();
        client.connect('ws://app.test/ws', true);
        openWs(1, 'nggorpc-window: 262144');
        const states: ConnectionState[] = [];
        client.connectionState$.subscribe((st) => states.push(st));

        sockets[0].readyState = 3;
        sockets[0].onclose!(new CloseEvent('close', {code: 1000}));
        expect(states).toEqual([ConnectionState.Connected]);
        expect(client.transport()).toBe('websocket');
        client.request('svc', 'M', new Uint8Array([1])).subscribe({error: () => undefined});
        expect(sockets[1].send).toHaveBeenCalledTimes(3); // hello + HEADERS + DATA
        expect(sockets.length).toBe(2); // no second reconnect scheduled
    });

    it('sends queued requests before those issued by Connected subscribers', () => {
        client = new NgGoRpcClient({});
        client.connect('ws://app.test/ws', true);
        client.request('svc', 'A', new Uint8Array([1])).subscribe({error: () => undefined});
        client.request('svc', 'B', new Uint8Array([2])).subscribe({error: () => undefined});
        let issued = false;
        client.connectionState$.subscribe((state) => {
            if (state === ConnectionState.Connected && !issued) {
                issued = true;
                client.request('svc', 'C', new Uint8Array([3])).subscribe({error: () => undefined});
            }
        });
        sockets[0].readyState = 1;
        sockets[0].onopen!();
        const ids = (sockets[0].send as ReturnType<typeof vi.fn>).mock.calls
            .map(([d]) => new Uint8Array(d as Uint8Array))
            .filter((f) => f[0] === FrameFlags.HEADERS)
            .map((f) => new DataView(f.buffer, f.byteOffset).getUint32(1))
            .filter((id) => id !== 0);
        expect(ids).toEqual([1, 3, 5]);
    });

    it('does not fall back when the server refused the credential', async () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt'}));
        client = new NgGoRpcClient({webTransport: true, baseReconnectDelay: 60_000});
        const closes: number[] = [];
        client.closeEvents$.subscribe((c) => closes.push(c.code));
        client.connect('ws://app.test/ws', true);
        const wt = FakeWebTransport.instances[0];
        wt.accept();
        await flush();
        wt.end(4401, 'unauthorized');
        await flush();
        expect(closes).toEqual([4401]);
        expect(sockets.length).toBe(0);
        expect(JSON.parse(localStorage.getItem(KEY)!).failedUntil).toBeUndefined();
    });

    it('forgets the endpoint when the server stops advertising it', () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt', failedUntil: Date.now() + 1e6}));
        client = new NgGoRpcClient({webTransport: true});
        client.connect('ws://app.test/ws', true);
        openWs(0, 'nggorpc-window: 262144');
        expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('stays on WebSocket unless enabled or supported', () => {
        localStorage.setItem(KEY, JSON.stringify({url: 'https://app.test:4433/wt'}));
        client = new NgGoRpcClient();
        client.connect('ws://app.test/ws', true);
        expect(FakeWebTransport.instances.length).toBe(0);
        client.disconnect();

        vi.stubGlobal('WebTransport', undefined);
        client = new NgGoRpcClient({webTransport: true});
        client.connect('ws://app.test/ws', true);
        expect(sockets.length).toBe(2);
    });
});
