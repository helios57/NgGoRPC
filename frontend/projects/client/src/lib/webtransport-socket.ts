import {encodeFrame, FrameFlags} from './frame';

/**
 * The part of the WebSocket API the client uses. `WebSocket` itself satisfies
 * it, and so does `WebTransportSocket`, which lets one connection state machine
 * drive both transports.
 */
export type RpcSocket = Pick<WebSocket,
    'readyState' | 'protocol' | 'binaryType' | 'send' | 'close' | 'onopen' | 'onmessage' | 'onerror' | 'onclose'>;

/** WebSocket readyState values, usable where the WebSocket global is absent. */
export const WebSocketState = {CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3} as const;

/** Close code for a session the server refused at authentication. */
export const WT_CLOSE_UNAUTHORIZED = 4401;

const OFFER_KEY = 'nggorpc-subprotocols';
const SELECTION_KEY = 'nggorpc-subprotocol';
const HEADER_SIZE = 9;
/** How long a stream that ended waits for the session's close code. */
const CLOSE_CODE_GRACE_MS = 1000;

export interface WebTransportSocketOptions {
    /** Base64 SHA-256 of a self-signed server certificate (serverCertificateHashes). */
    certHash?: string;
    /** How long the session may take to open before the attempt fails (ms). */
    connectTimeout: number;
    /** Largest frame payload accepted from the server. */
    maxFrameSize: number;
}

/**
 * NgGoRPC over WebTransport, presented as a WebSocket.
 *
 * One session carries one bidirectional stream; frames travel on it back to
 * back. The first exchange stands in for the WebSocket subprotocol handshake:
 * the offer goes out in a stream-0 HEADERS frame (never in the URL), and the
 * server's selection comes back the same way before `onopen` fires. As with a
 * browser WebSocket, an offer the server answers with no selection fails the
 * attempt instead of opening.
 *
 * Every incoming frame is delivered to `onmessage` as its own ArrayBuffer, and
 * `onclose` carries the session's close code (1006 when it ended abruptly).
 */
export class WebTransportSocket implements RpcSocket {
    readyState: RpcSocket['readyState'] = WebSocketState.CONNECTING;
    protocol = '';
    binaryType: BinaryType = 'arraybuffer';
    onopen: RpcSocket['onopen'] = null;
    onmessage: RpcSocket['onmessage'] = null;
    onerror: RpcSocket['onerror'] = null;
    onclose: RpcSocket['onclose'] = null;

    private readonly transport: WebTransport;
    private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
    private finished = false;
    private readonly timer: ReturnType<typeof setTimeout>;

    constructor(url: string, private readonly offered: readonly string[] | null, private readonly options: WebTransportSocketOptions) {
        const init: WebTransportOptions = {};
        if (options.certHash) {
            init.serverCertificateHashes = [{algorithm: 'sha-256', value: base64ToBytes(options.certHash)}];
        }
        this.transport = new WebTransport(url, init);
        this.timer = setTimeout(() => this.fail(1006, 'WebTransport connect timeout'), options.connectTimeout);
        this.transport.closed.then(
            (info) => this.finish(info.closeCode ?? 1005, info.reason ?? ''),
            () => this.finish(1006, ''),
        );
        void this.run();
    }

    send(data: Uint8Array<ArrayBuffer> | ArrayBufferLike | Blob | ArrayBufferView<ArrayBuffer> | string): void {
        if (this.readyState !== WebSocketState.OPEN || !this.writer) {
            throw new DOMException('WebTransport session is not open', 'InvalidStateError');
        }
        // Writes are queued by the stream in order; a failure surfaces as the
        // session closing, exactly like a WebSocket send.
        this.writer.write(data as Uint8Array).catch(() => undefined);
    }

    close(code = 1000, reason = ''): void {
        if (this.finished) {
            return;
        }
        this.readyState = WebSocketState.CLOSING;
        try {
            this.transport.close({closeCode: code, reason});
        } catch {
            // already closed
        }
        this.finish(code, reason);
    }

    private async run(): Promise<void> {
        try {
            await this.transport.ready;
            const stream = await this.transport.createBidirectionalStream();
            this.writer = stream.writable.getWriter();
            const offer = `${OFFER_KEY}: ${(this.offered ?? []).join(', ')}`;
            await this.writer.write(encodeFrame(0, FrameFlags.HEADERS, new TextEncoder().encode(offer)));

            const reader = stream.readable.getReader();
            const queue = new ChunkQueue();
            let handshaken = false;
            for (;;) {
                const {value, done} = await reader.read();
                if (done) {
                    break;
                }
                queue.push(value);
                while (queue.length >= HEADER_SIZE) {
                    const length = new DataView(queue.peek(HEADER_SIZE).buffer).getUint32(5, false);
                    if (length > this.options.maxFrameSize) {
                        this.fail(1009, 'frame too large');
                        return;
                    }
                    if (queue.length < HEADER_SIZE + length) {
                        break;
                    }
                    const frame = queue.take(HEADER_SIZE + length);
                    if (this.finished) {
                        return;
                    }
                    if (!handshaken) {
                        handshaken = true;
                        if (!this.accept(frame)) {
                            return;
                        }
                        continue;
                    }
                    this.onmessage?.call(this as unknown as WebSocket, new MessageEvent('message', {data: frame.buffer}));
                }
            }
            this.streamEnded();
        } catch {
            this.streamEnded();
        }
    }

    /**
     * The stream ends (or errors) a moment before `closed` settles with the
     * session's close code — 1008 on revocation, 4401 on a refused ticket.
     * Wait briefly for that code; 1006 only if none arrives.
     */
    private streamEnded(): void {
        if (this.finished) {
            return;
        }
        const grace = setTimeout(() => this.fail(1006, ''), CLOSE_CODE_GRACE_MS);
        this.transport.closed.then(() => clearTimeout(grace), () => clearTimeout(grace));
    }

    /** Checks the server's handshake reply and opens the socket. */
    private accept(frame: Uint8Array): boolean {
        const streamId = new DataView(frame.buffer).getUint32(1, false);
        const text = new TextDecoder().decode(frame.subarray(HEADER_SIZE));
        const line = text.split('\n').find((l) => l.split(':')[0].trim() === SELECTION_KEY);
        if (frame[0] !== FrameFlags.HEADERS || streamId !== 0 || line === undefined) {
            this.fail(1002, 'bad handshake');
            return false;
        }
        const selected = line.slice(line.indexOf(':') + 1).trim();
        // The rule a browser applies to a WebSocket handshake: an offer must be
        // answered with one of its values.
        if (this.offered && this.offered.length > 0 && !this.offered.includes(selected)) {
            this.fail(1006, '');
            return false;
        }
        clearTimeout(this.timer);
        this.protocol = selected;
        this.readyState = WebSocketState.OPEN;
        this.onopen?.call(this as unknown as WebSocket, new Event('open'));
        return true;
    }

    private fail(code: number, reason: string): void {
        if (this.finished) {
            return;
        }
        try {
            this.transport.close({closeCode: code < 4000 ? 0 : code, reason});
        } catch {
            // already closed
        }
        this.finish(code, reason);
    }

    private finish(code: number, reason: string): void {
        if (this.finished) {
            return;
        }
        this.finished = true;
        clearTimeout(this.timer);
        const wasOpen = this.readyState === WebSocketState.OPEN || this.readyState === WebSocketState.CLOSING;
        this.readyState = WebSocketState.CLOSED;
        if (!wasOpen && code === 1006) {
            this.onerror?.call(this as unknown as WebSocket, new Event('error'));
        }
        this.onclose?.call(this as unknown as WebSocket,
            new CloseEvent('close', {code, reason, wasClean: code !== 1006}));
    }
}


/**
 * The bytes read from a stream but not yet framed. Chunks are kept as they
 * arrive and copied once, when a whole frame is there, so a large frame that
 * arrives in many chunks costs one copy instead of one per chunk.
 */
class ChunkQueue {
    private readonly chunks: Uint8Array[] = [];
    length = 0;

    push(chunk: Uint8Array): void {
        if (chunk.length > 0) {
            this.chunks.push(chunk);
            this.length += chunk.length;
        }
    }

    /** A copy of the first n bytes (n <= length), left in the queue. */
    peek(n: number): Uint8Array {
        return this.copy(n);
    }

    /** Removes the first n bytes (n <= length) and returns them as a fresh array. */
    take(n: number): Uint8Array {
        const out = this.copy(n);
        this.length -= n;
        while (n > 0) {
            const first = this.chunks[0];
            if (first.length <= n) {
                n -= first.length;
                this.chunks.shift();
            } else {
                this.chunks[0] = first.subarray(n);
                n = 0;
            }
        }
        return out;
    }

    private copy(n: number): Uint8Array {
        const out = new Uint8Array(n);
        let offset = 0;
        for (const chunk of this.chunks) {
            const k = Math.min(chunk.length, n - offset);
            out.set(chunk.subarray(0, k), offset);
            offset += k;
            if (offset === n) {
                break;
            }
        }
        return out;
    }
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}
