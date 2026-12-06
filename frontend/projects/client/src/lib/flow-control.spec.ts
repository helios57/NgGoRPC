import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {NgGoRpcClient} from './client';
import {decodeFrame, encodeFrame, Frame, FrameFlags} from './frame';

/** A WebSocket double the test opens and feeds frames into. */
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
        const copy = new Uint8Array(data);
        this.sent.push(decodeFrame(copy.buffer));
    }

    close(): void {
        this.readyState = 3;
    }

    open(): void {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
    }

    receive(streamId: number, flags: number, payload: Uint8Array | string): void {
        const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
        this.onmessage?.(new MessageEvent('message', {data: encodeFrame(streamId, flags, bytes).buffer}));
    }

    frames(flags: number, streamId?: number): Frame[] {
        return this.sent.filter((f) => (f.flags & flags) !== 0 && (streamId === undefined || f.streamId === streamId));
    }
}

function u32(n: number): Uint8Array {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, false);
    return b;
}

function credit(f: Frame): number {
    return new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0, false);
}

const text = (f: Frame) => new TextDecoder().decode(f.payload);

describe('per-stream flow control', () => {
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
    });

    function connect(config = {}): void {
        client = new NgGoRpcClient({streamWindowSize: 1000, ...config});
        client.connect('ws://test/ws', false);
        socket = FakeSocket.instances[0];
        socket.open();
    }

    it('announces its window in a stream-0 hello before any request', () => {
        client = new NgGoRpcClient({streamWindowSize: 1000});
        client.connect('ws://test/ws', false);
        client.request('svc', 'M', new Uint8Array([1])).subscribe();
        socket = FakeSocket.instances[0];
        socket.open();
        expect(socket.sent[0].streamId).toBe(0);
        expect(socket.sent[0].flags).toBe(FrameFlags.HEADERS);
        expect(text(socket.sent[0])).toBe('nggorpc-window: 1000');
        expect(socket.sent[1].streamId).toBe(1);
    });

    it('sends an empty hello when flow control is off, and grants no credit', () => {
        connect({streamWindowSize: 0});
        // Still sent: the settings answering it allow the bare EOS and carry
        // the WebTransport endpoint (PROTOCOL.md 7.1).
        expect(socket.sent).toEqual([{flags: FrameFlags.HEADERS, streamId: 0, payload: new Uint8Array(0)}]);
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 500');
        client.request('svc', 'Watch', new Uint8Array([1])).subscribe();
        socket.receive(1, FrameFlags.DATA, new Uint8Array(400));
        vi.advanceTimersByTime(10);
        expect(socket.frames(FrameFlags.WINDOW_UPDATE)).toEqual([]);
    });

    it('answers only the first settings frame, and ignores a hello that could not be sent', () => {
        connect();
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 250');
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 100000');
        client.requestClientStream('svc', 'Upload', [new Uint8Array(200), new Uint8Array(200)]).subscribe();
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(1); // paced by the first window

        client.disconnect();
        client = new NgGoRpcClient({streamWindowSize: 1000});
        client.connect('ws://test/ws', false);
        const failing = FakeSocket.instances[1];
        failing.send = () => {
            throw new DOMException('not open', 'InvalidStateError');
        };
        expect(() => failing.open()).not.toThrow();
        expect(client.isConnected()).toBe(true);
    });

    it('holds DATA beyond the server window until WINDOW_UPDATE', () => {
        connect();
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 250');
        const msgs = [new Uint8Array(100), new Uint8Array(100), new Uint8Array(100), new Uint8Array(10)];
        client.requestClientStream('svc', 'Upload', msgs).subscribe();

        // A frame costs payload + 9: two 109-byte frames fit in 250, leaving 32.
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(2);
        socket.receive(1, FrameFlags.WINDOW_UPDATE, u32(105));
        const data = socket.frames(FrameFlags.DATA, 1);
        expect(data.length).toBe(4); // 109 + 19 fit in 137, in order
        expect(data[3].flags & FrameFlags.EOS).toBeTruthy();
    });

    it('sends an oversized message alone once the whole window is free', () => {
        connect();
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 100');
        client.requestClientStream('svc', 'Upload', [new Uint8Array(10), new Uint8Array(500)]).subscribe();
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(1);
        socket.receive(1, FrameFlags.WINDOW_UPDATE, u32(18));
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(1); // 99 of 100: not yet
        socket.receive(1, FrameFlags.WINDOW_UPDATE, u32(1));
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(2);
    });

    it('leaves streams dispatched before the settings unpaced', () => {
        connect();
        client.requestClientStream('svc', 'Upload', [new Uint8Array(400), new Uint8Array(400)]).subscribe();
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 100');
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(2);
    });

    it('ignores malformed and over-granting updates', () => {
        connect();
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 100');
        client.requestClientStream('svc', 'Upload', [new Uint8Array(100), new Uint8Array(100), new Uint8Array(100)]).subscribe();
        socket.receive(1, FrameFlags.WINDOW_UPDATE, new Uint8Array([1]));
        socket.receive(1, FrameFlags.WINDOW_UPDATE, u32(0));
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(1);
        socket.receive(1, FrameFlags.WINDOW_UPDATE, u32(10_000)); // clamped to 100
        expect(socket.frames(FrameFlags.DATA, 1).length).toBe(2);
    });

    it('grants received bytes back at the end of the task, batched', () => {
        connect();
        client.request('svc', 'Stream', new Uint8Array(0)).subscribe();
        socket.receive(1, FrameFlags.DATA, new Uint8Array(100));
        socket.receive(1, FrameFlags.DATA, new Uint8Array(50));
        expect(socket.frames(FrameFlags.WINDOW_UPDATE)).toEqual([]);
        vi.advanceTimersByTime(0);
        const updates = socket.frames(FrameFlags.WINDOW_UPDATE, 1);
        expect(updates.map(credit)).toEqual([150 + 2 * 9]); // payloads plus frame headers
    });

    it('grants at once when half the window is consumed', () => {
        connect();
        client.request('svc', 'Stream', new Uint8Array(0)).subscribe();
        socket.receive(1, FrameFlags.DATA, new Uint8Array(600));
        expect(socket.frames(FrameFlags.WINDOW_UPDATE, 1).map(credit)).toEqual([609]);
    });

    it('stops granting once the stream ended', () => {
        connect();
        client.request('svc', 'Unary', new Uint8Array(0)).subscribe();
        socket.receive(1, FrameFlags.DATA, new Uint8Array(10));
        socket.receive(1, FrameFlags.TRAILERS | FrameFlags.EOS, 'grpc-status: 0');
        vi.advanceTimersByTime(0);
        expect(socket.frames(FrameFlags.WINDOW_UPDATE)).toEqual([]);
    });

    it('starts every socket afresh', () => {
        connect();
        socket.receive(0, FrameFlags.HEADERS, 'nggorpc-window: 100');
        client.reconnect();
        const second = FakeSocket.instances[1];
        second.open();
        client.requestClientStream('svc', 'Upload', [new Uint8Array(400), new Uint8Array(400)]).subscribe();
        // No settings on the new socket yet: unpaced.
        expect(second.frames(FrameFlags.DATA).length).toBe(2);
    });

    it('cancels a live stream with RST_STREAM, but not a finished one', () => {
        connect();
        const live = client.request('svc', 'Stream', new Uint8Array(0)).subscribe();
        const done = client.request('svc', 'Unary', new Uint8Array(0)).subscribe();
        socket.receive(3, FrameFlags.TRAILERS | FrameFlags.EOS, 'grpc-status: 0');
        done.unsubscribe();
        live.unsubscribe();
        expect(socket.frames(FrameFlags.RST_STREAM).map((f) => f.streamId)).toEqual([1]);
    });
});
