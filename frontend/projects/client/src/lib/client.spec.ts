import type { Mock } from 'vitest';
/**
 * Unit tests for NgGoRpcClient (client.ts)
 */

import { firstValueFrom } from 'rxjs';
import { ConnectionState, NgGoRpcClient } from './client';
import { FrameFlags, decodeFrame, encodeFrame } from './frame';
import { GrpcError, GrpcStatus } from './errors';

describe('NgGoRpcClient', () => {
    let client: NgGoRpcClient;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let mockSocket: any;
    let sentMessages: Uint8Array[];

    beforeEach(() => {
        vi.useFakeTimers();
        sentMessages = [];

        // Create a mock WebSocket
        mockSocket = {
            readyState: 1, // WebSocket.OPEN
            send: vi.fn().mockName('send').mockImplementation((data: Uint8Array) => {
                const frame = new Uint8Array(data);
                // The hello (stream-0 HEADERS, sent on every open) is not
                // recorded: these tests count and index the frames of calls.
                // It has its own tests in flow-control.spec.ts.
                if (!(frame[0] === FrameFlags.HEADERS && decodeFrame(frame.buffer).streamId === 0)) {
                    sentMessages.push(frame);
                }
            }),
            close: vi.fn().mockName('close'),
            addEventListener: vi.fn().mockName('addEventListener'),
            removeEventListener: vi.fn().mockName('removeEventListener'),
        };

        // Mock WebSocket constructor
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).WebSocket = vi.fn(function () { return mockSocket; }).mockName('WebSocket');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).WebSocket.OPEN = 1;

        // Flow control off: these tests count and index the frames a request
        // sends, and the hello would be one more. It has its own tests.
        client = new NgGoRpcClient({streamWindowSize: 0});
    });

    afterEach(() => {
        vi.useRealTimers();
        if (client) {
            client.disconnect();
        }
    });

    describe('Connection', () => {
        it('should not connect if URL is not provided', () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (client as any).attemptConnection();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).not.toHaveBeenCalled();
        });

        it('should not reconnect if reconnection is disabled', () => {
            client.connect('ws://localhost:8080', false);
            mockSocket.onopen(new Event('open')); // Simulate connection
            mockSocket.onclose(new CloseEvent('close'));
            vi.advanceTimersByTime(5000);
            // The initial call is expected, but no subsequent calls for reconnection
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(1);
        });
    });

    describe('ConnectionState Observable', () => {
        it('should emit Disconnected initially', async () => {
            client.connectionState$.subscribe(state => {
                expect(state).toBe(ConnectionState.Disconnected);
                ;
            });
        });

        it('should emit Connected when connection opens', async () => {
            const states: string[] = [];
            client.connectionState$.subscribe(state => {
                states.push(state);
                if (states.length === 2) {
                    expect(states[0]).toBe(ConnectionState.Disconnected);
                    expect(states[1]).toBe(ConnectionState.Connected);
                    ;
                }
            });

            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
        });

        it('goes Connecting, Connected, then straight to Reconnecting when the connection drops', () => {
            const states: string[] = [];
            client.connectionState$.subscribe(state => {
                states.push(state);
            });

            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));
            vi.advanceTimersByTime(0);
            mockSocket.onclose(new CloseEvent('close'));
            vi.advanceTimersByTime(0);

            // No Disconnected flicker between Connected and Reconnecting.
            expect(states).toEqual(['disconnected', 'connecting', 'connected', 'reconnecting']);
        });

        it('goes Disconnected without Reconnecting when reconnection is disabled', () => {
            const states: string[] = [];
            client.connectionState$.subscribe(state => {
                states.push(state);
            });

            client.connect('ws://localhost:8080', false);
            mockSocket.onopen(new Event('open'));
            vi.advanceTimersByTime(0);
            mockSocket.onclose(new CloseEvent('close'));
            vi.advanceTimersByTime(0);

            expect(states).toEqual(['disconnected', 'connecting', 'connected', 'disconnected']);
        });

        it('reports Reconnecting (not Connecting) while a failed first attempt is retried', () => {
            client.connect('ws://localhost:8080', true);
            expect(client.connectionState()).toBe(ConnectionState.Connecting);
            mockSocket.onclose(new CloseEvent('close', { code: 1006 }));
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            vi.advanceTimersByTime(1000);
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            mockSocket.onopen(new Event('open'));
            expect(client.connectionState()).toBe(ConnectionState.Connected);
        });
    });

    describe('Auto-Reconnection', () => {
        it('should attempt reconnection with exponential backoff', () => {
            const testClient = new NgGoRpcClient({
                baseReconnectDelay: 1000,
                maxReconnectDelay: 5000
            });

            testClient.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));
            mockSocket.onclose(new CloseEvent('close'));

            // First reconnection after 1s (2^0 * 1000ms)
            vi.advanceTimersByTime(999);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(2);

            // Simulate second failure
            mockSocket.onclose(new CloseEvent('close'));

            // Second reconnection after 2s (2^1 * 1000ms)
            vi.advanceTimersByTime(1999);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(2);
            vi.advanceTimersByTime(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(3);

            testClient.disconnect();
        });

        it('should cap reconnection delay at maxReconnectDelay', () => {
            const testClient = new NgGoRpcClient({
                baseReconnectDelay: 1000,
                maxReconnectDelay: 3000
            });

            testClient.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            // Trigger multiple failures to reach cap
            for (let i = 0; i < 5; i++) {
                mockSocket.onclose(new CloseEvent('close'));
                vi.advanceTimersByTime(3000); // Wait max delay
            }

            // After 5 attempts, delay should be capped at 3000ms
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const callCount = vi.mocked((window as any).WebSocket).mock.calls.length;
            expect(callCount).toBeGreaterThan(1);

            testClient.disconnect();
        });

        it('should reset reconnection attempt counter on successful connection', () => {
            const testClient = new NgGoRpcClient({
                baseReconnectDelay: 1000
            });

            testClient.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));
            expect(testClient.reconnectAttempt()).toBe(0);

            mockSocket.onclose(new CloseEvent('close'));
            expect(testClient.reconnectAttempt()).toBe(1); // waiting for retry 1
            vi.advanceTimersByTime(1000);
            expect(testClient.reconnectAttempt()).toBe(1);
            mockSocket.onclose(new CloseEvent('close'));
            expect(testClient.reconnectAttempt()).toBe(2);
            vi.advanceTimersByTime(2000);

            mockSocket.onopen(new Event('open'));
            expect(testClient.reconnectAttempt()).toBe(0);

            testClient.disconnect();
        });

        it('should error out active streams with UNAVAILABLE when disconnected', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            let errorReceived: unknown = null;
            const obs = client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]));
            obs.subscribe({
                error: (err) => {
                    errorReceived = err;
                }
            });

            mockSocket.onclose(new CloseEvent('close'));
            vi.advanceTimersByTime(0);

            expect(errorReceived).toBeDefined();
            // Check if it's a GrpcError with UNAVAILABLE status
            expect(errorReceived).toEqual(expect.objectContaining({
                code: 14, // GrpcStatus.UNAVAILABLE
                message: 'Connection lost'
            }));
        });
    });

    describe('Message Handling', () => {
        beforeEach(() => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
        });

        it('should respond to PING with PONG', () => {
            const pingFrame = encodeFrame(0, FrameFlags.PING, new Uint8Array(0));
            mockSocket.onmessage(new MessageEvent('message', { data: pingFrame.buffer }));
            expect(sentMessages.length).toBe(1);
            const sentFrame = decodeFrame(sentMessages[0].buffer);
            expect(sentFrame.flags & FrameFlags.PONG).toBeTruthy();
        });

        it('should handle TRAILERS with non-zero status', () => {
            const trailersPayload = new TextEncoder().encode('grpc-status: 1\ngrpc-message: test error');
            const trailersFrame = encodeFrame(1, FrameFlags.TRAILERS, trailersPayload);
            const subject = { error: vi.fn().mockName('error'), complete: vi.fn().mockName('complete') };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (client as any).streamMap.set(1, subject);

            mockSocket.onmessage(new MessageEvent('message', { data: trailersFrame.buffer }));

            expect(subject.error).toHaveBeenCalledWith(new GrpcError(GrpcStatus.CANCELLED, 'test error'));
            expect(subject.complete).not.toHaveBeenCalled();
        });

        it('should handle RST_STREAM from server', () => {
            const rstFrame = encodeFrame(1, FrameFlags.RST_STREAM, new Uint8Array(0));
            const subject = { error: vi.fn().mockName('error') };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (client as any).streamMap.set(1, subject);

            mockSocket.onmessage(new MessageEvent('message', { data: rstFrame.buffer }));

            expect(subject.error).toHaveBeenCalledWith(new GrpcError(GrpcStatus.CANCELLED, 'Stream reset by server'));
        });

        it('should handle decoding errors gracefully', () => {
            const consoleErrorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            const invalidFrame = new ArrayBuffer(2); // Invalid frame that will cause decodeFrame to throw
            mockSocket.onmessage(new MessageEvent('message', { data: invalidFrame }));
            expect(consoleErrorSpy).toHaveBeenCalledWith('[NgGoRpcClient] Frame decoding error:', expect.any(Error));
        });
    });

    describe('Error and Close Handling', () => {
        beforeEach(() => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
        });

        it('should log WebSocket errors', () => {
            const consoleErrorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            mockSocket.onerror(new Event('error'));
            expect(consoleErrorSpy).toHaveBeenCalledWith('[NgGoRpcClient] WebSocket error:', expect.any(Event));
        });

        it('should error out active streams on close', () => {
            const subject = { error: vi.fn().mockName('error') };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (client as any).streamMap.set(1, subject);
            mockSocket.onclose(new CloseEvent('close'));
            expect(subject.error).toHaveBeenCalledWith(expect.objectContaining({
                code: 14, // GrpcStatus.UNAVAILABLE
                message: 'Connection lost'
            }));
        });

        it('reports the close code on closeEvents$ (1008 = session revoked)', () => {
            const closes: {
                code: number;
                reason: string;
            }[] = [];
            client.closeEvents$.subscribe((c) => closes.push(c));
            mockSocket.onclose(new CloseEvent('close', { code: 1008, reason: 'session revoked', wasClean: true }));
            expect(closes).toEqual([expect.objectContaining({ code: 1008, reason: 'session revoked', wasClean: true })]);
        });

        it('mirrors the connection state into a signal', () => {
            expect(client.connectionState()).toBe(ConnectionState.Connected);
            mockSocket.onclose(new CloseEvent('close'));
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            client.disconnect();
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
        });
    });

    describe('HEADERS injection', () => {
        beforeEach(() => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
        });

        it('fails a call whose metadata value contains CR or LF, sending nothing', async () => {
            const call = client.request('a.B', 'C', new Uint8Array(), { 'x-note': 'ok\npath: /admin.Admin/Wipe' });
            await expect(firstValueFrom(call)).rejects.toThrowError(/must not contain CR or LF/);
            await expect(firstValueFrom(call)).rejects.toEqual(expect.objectContaining({ code: GrpcStatus.INVALID_ARGUMENT }));
            expect(sentMessages.length).toBe(0);
        });

        it('refuses the reserved key "path" and keys that are not tokens', async () => {
            await expect(firstValueFrom(client.request('a.B', 'C', new Uint8Array(), { Path: '/x.Y/Z' }))).rejects.toThrowError(/invalid metadata key/);
            await expect(firstValueFrom(client.request('a.B', 'C', new Uint8Array(), { 'bad key': 'v' }))).rejects.toThrowError(/invalid metadata key/);
            expect(sentMessages.length).toBe(0);
            const errors: unknown[] = [];
            client.request('a.B', 'C', new Uint8Array(), { 'X-Request-Id': 'abc' }).subscribe({ error: (e) => errors.push(e) });
            expect(errors).toEqual([]);
            expect(new TextDecoder().decode(decodeFrame(sentMessages[0].buffer).payload)).toBe('path: /a.B/C\nX-Request-Id: abc');
        });

        it('refuses an auth token containing a newline', () => {
            expect(() => client.setAuthToken('t\r\npath: /x')).toThrowError(/must not contain CR or LF/);
        });
    });

    describe('Authentication', () => {
        it('should include auth token in headers', () => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
            const token = 'test-auth-token';
            client.setAuthToken(token);

            client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3])).subscribe({error: () => undefined});

            const headersFrame = decodeFrame(sentMessages[0].buffer);
            const headersText = new TextDecoder().decode(headersFrame.payload);
            expect(headersText).toContain(`authorization: Bearer ${token}`);
        });
    });

    describe('Client streaming (PROTOCOL.md 6.3)', () => {
        beforeEach(() => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
            sentMessages.length = 0;
        });

        it('sends one DATA frame per message, EOS on the LAST one only', () => {
            const messages = [
                new Uint8Array([1]),
                new Uint8Array([2, 2]),
                new Uint8Array([3, 3, 3]),
            ];

            client.requestClientStream('test.Service', 'Upload', messages).subscribe({error: () => undefined});

            const frames = sentMessages.map((m) => decodeFrame(m.buffer));
            expect(frames.length).toBe(4); // HEADERS + 3 DATA
            expect(frames[0].flags & FrameFlags.HEADERS).toBeTruthy();
            expect(frames[0].flags & FrameFlags.EOS).toBeFalsy();

            const dataFrames = frames.slice(1);
            dataFrames.forEach((f, i) => {
                expect(f.flags & FrameFlags.DATA, `frame ${i} is DATA`).toBeTruthy();
                expect(Array.from(f.payload)).toEqual(Array.from(messages[i]));
                expect(f.streamId).toBe(frames[0].streamId);
            });

            // The half-close is the whole point: without EOS on the last frame the
            // server's RecvMsg loop never returns io.EOF and the upload hangs; with
            // EOS on an earlier frame the remaining chunks arrive after half-close.
            expect(dataFrames[0].flags & FrameFlags.EOS).toBeFalsy();
            expect(dataFrames[1].flags & FrameFlags.EOS).toBeFalsy();
            expect(dataFrames[2].flags & FrameFlags.EOS).toBeTruthy();
        });

        it('half-closes an empty message list with a bare EOS frame once the server sent its settings', () => {
            client.requestClientStream('test.Service', 'Upload', []).subscribe({error: () => undefined});
            // Not before: a server that predates protocol 1.2 does not accept a bare EOS.
            expect(sentMessages.length).toBe(1);
            mockSocket.onmessage(new MessageEvent('message', {data: encodeFrame(0, FrameFlags.HEADERS, new Uint8Array(0)).buffer}));

            const frames = sentMessages.map((m) => decodeFrame(m.buffer));
            expect(frames.length).toBe(2);
            expect(frames[0].flags).toBe(FrameFlags.HEADERS);
            expect(frames[1].flags).toBe(FrameFlags.EOS);
            expect(frames[1].payload.length).toBe(0);
            expect(frames[1].streamId).toBe(frames[0].streamId);
        });

        it('NEGATIVE CONTROL: request() still emits exactly one DATA|EOS frame', () => {
            // If this ever reads as several frames, the unary path has been dragged
            // into the streaming one and every existing caller changed behaviour.
            client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3])).subscribe({error: () => undefined});

            const frames = sentMessages.map((m) => decodeFrame(m.buffer));
            expect(frames.length).toBe(2);
            expect(frames[0].flags & FrameFlags.HEADERS).toBeTruthy();
            expect(frames[1].flags & FrameFlags.DATA).toBeTruthy();
            expect(frames[1].flags & FrameFlags.EOS).toBeTruthy();
        });
    });

    describe('PONG Watchdog', () => {
        it('should close socket when PONG timeout occurs', () => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (client as any).sendPing();
            expect(mockSocket.close).not.toHaveBeenCalled();
            vi.advanceTimersByTime(5000);
            expect(mockSocket.close).toHaveBeenCalledWith(4000, 'PONG timeout');
        });

        it('should cancel watchdog timeout when PONG is received', () => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (client as any).sendPing();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((client as any).pongTimeoutId).not.toBeNull();

            const pongFrame = encodeFrame(0, FrameFlags.PONG, new Uint8Array(0));
            mockSocket.onmessage(new MessageEvent('message', { data: pongFrame.buffer }));

            vi.advanceTimersByTime(5000);
            expect(mockSocket.close).not.toHaveBeenCalled();
        });
    });

    describe('Teardown Trigger', () => {
        it('should send RST_STREAM frame when Observable is unsubscribed', () => {
            client.connect('ws://localhost:8080');
            mockSocket.onopen(new Event('open'));
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (client as any).nextStreamId = 1;

            const observable = client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]));
            const subscription = observable.subscribe();
            sentMessages.length = 0;
            subscription.unsubscribe();

            expect(sentMessages.length).toBeGreaterThanOrEqual(1);
            const rstFrame = sentMessages.find(msg => (decodeFrame(msg.buffer).flags & FrameFlags.RST_STREAM));
            expect(rstFrame).toBeDefined();
            if (rstFrame) {
                const frame = decodeFrame(rstFrame.buffer);
                expect(frame.streamId).toBe(1);
            }
        });
    });

    it('should not send RST_STREAM if WebSocket is already closed', () => {
        client.connect('ws://localhost:8080');
        mockSocket.onopen(new Event('open'));
        Object.defineProperty(mockSocket, 'readyState', { value: 3, writable: true });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (client as any).nextStreamId = 1;

        const observable = client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]));
        const subscription = observable.subscribe();
        sentMessages.length = 0;
        subscription.unsubscribe();

        const hasRstStream = sentMessages.some(msg => (decodeFrame(msg.buffer).flags & FrameFlags.RST_STREAM) !== 0);
        expect(hasRstStream).toBe(false);
    });

    it('should send RST_STREAM with correct stream ID for multiple streams', () => {
        client.connect('ws://localhost:8080');
        mockSocket.onopen(new Event('open'));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (client as any).nextStreamId = 1;

        const obs1 = client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]));
        const obs2 = client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]));
        const sub1 = obs1.subscribe();
        const sub2 = obs2.subscribe();
        sentMessages.length = 0;
        sub2.unsubscribe();

        const rstFrames = sentMessages.map(msg => decodeFrame(msg.buffer)).filter(frame => (frame.flags & FrameFlags.RST_STREAM) !== 0);
        expect(rstFrames.length).toBe(1);
        expect(rstFrames[0].streamId).toBe(3);
        sub1.unsubscribe();
    });

    it('should remove stream from map when unsubscribed', () => {
        client.connect('ws://localhost:8080');
        mockSocket.onopen(new Event('open'));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (client as any).nextStreamId = 1;

        const observable = client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]));
        const subscription = observable.subscribe();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any).streamMap.has(1)).toBe(true);
        subscription.unsubscribe();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any).streamMap.has(1)).toBe(false);
    });

    it('fails the call and closes the connection when its stream IDs are exhausted', () => {
        const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
        client.connect('ws://localhost:8080');
        mockSocket.onopen(new Event('open'));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (client as any).nextStreamId = 4294967295;

        const errors: unknown[] = [];
        client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3])).subscribe({ error: (e) => errors.push(e) });
        expect(errors).toEqual([]);
        client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3])).subscribe({ error: (e) => errors.push(e) });
        expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Stream ID exhaustion')]);
        expect(mockSocket.close).toHaveBeenCalledWith(4000, expect.stringMatching('Stream ID exhaustion'));
        expect(errorSpy).toHaveBeenCalled();
    });

    it('starts stream IDs over at 1 on every new connection', () => {
        client.connect('ws://localhost:8080', true);
        mockSocket.onopen(new Event('open'));
        client.request('a.B', 'C', new Uint8Array([1])).subscribe({ error: () => undefined });
        client.request('a.B', 'C', new Uint8Array([1])).subscribe({ error: () => undefined });
        mockSocket.onclose(new CloseEvent('close'));
        vi.advanceTimersByTime(1000);
        sentMessages.length = 0;
        mockSocket.onopen(new Event('open'));
        client.request('a.B', 'C', new Uint8Array([1])).subscribe({ error: () => undefined });
        expect(decodeFrame(sentMessages[0].buffer).streamId).toBe(1);
    });

    describe('SSR Safety', () => {
        it('ends in Disconnected, failing queued calls, when the runtime has no WebSocket', () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (window as any).WebSocket = undefined;
            const consoleWarnSpy = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const noWsClient = new NgGoRpcClient();
            const errors: unknown[] = [];
            noWsClient.request('a.B', 'C', new Uint8Array([1])).subscribe({ error: (e) => errors.push(e) });
            noWsClient.connect('ws://localhost:8080');
            expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringMatching('WebSocket is not available'));
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((noWsClient as any).socket).toBeNull();
            expect(noWsClient.connectionState()).toBe(ConnectionState.Disconnected);
            expect(errors).toHaveLength(1);
        });
    });

    describe('Logging', () => {
        it('should log messages and truncate long strings when logging is enabled', () => {
            const consoleLogSpy = vi.spyOn(console, 'log').mockReturnValue(undefined);
            // Re-create client with logging enabled
            const loggingClient = new NgGoRpcClient({ enableLogging: true });

            // Mock socket for loggingClient
            const mockSock = {
                readyState: 1,
                send: vi.fn().mockName('send'),
                close: vi.fn().mockName('close'),
                addEventListener: vi.fn().mockName('addEventListener'),
                removeEventListener: vi.fn().mockName('removeEventListener'),
                onopen: null as ((ev: Event) => void) | null,
                onclose: null as ((ev: CloseEvent) => void) | null,
                onerror: null as ((ev: Event) => void) | null,
                onmessage: null as ((ev: MessageEvent) => void) | null,
            };

            // Override WebSocket on window
            (window as unknown as {
                WebSocket: unknown;
            }).WebSocket = vi.fn(function () { return mockSock; }).mockName('WebSocket');
            (window as unknown as {
                WebSocket: {
                    OPEN: number;
                };
            }).WebSocket.OPEN = 1;

            loggingClient.connect('ws://localhost:8080');
            mockSock.onopen!(new Event('open'));

            const longMethodName = 'VeryLongMethodNameThatExceedsTwentyCharacters';
            loggingClient.request('test.Service', longMethodName, new Uint8Array([1])).subscribe();

            expect(consoleLogSpy).toHaveBeenCalled();
            const calls = vi.mocked(consoleLogSpy).mock.calls.flat();
            // Check if any log contains truncated string
            // The log format is: [NgGoRpcClient] Sending HEADERS for stream 1: /test.Service/VeryLongMethodName... (size: ...)
            const expectedTruncated = '... (size:';
            const found = calls.some((arg: unknown) => typeof arg === 'string' && arg.includes(expectedTruncated));
            expect(found).toBe(true);
        });
    });

    describe('Reconnect', () => {
        it('should gracefully reconnect when reconnect() is called', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));
            expect(client.isConnected()).toBe(true);

            client.reconnect();

            // Should have closed the old socket cleanly
            expect(mockSocket.close).toHaveBeenCalledWith(1000, 'Reconnecting with new credentials');

            // Should have attempted a new connection
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(2);
        });

        it('should reset reconnect attempt counter on reconnect()', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            // Simulate a few failures to bump the counter
            mockSocket.onclose(new CloseEvent('close'));
            vi.advanceTimersByTime(1000);
            mockSocket.onclose(new CloseEvent('close'));
            expect(client.reconnectAttempt()).toBe(2);

            client.reconnect();

            // Should be reset to 0 (intentional reconnect, not failure)
            expect(client.reconnectAttempt()).toBe(0);
        });

        it('should emit Reconnecting state during reconnect', () => {
            const states: string[] = [];
            client.connectionState$.subscribe(state => {
                states.push(state);
            });

            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));
            states.length = 0; // Reset to only capture reconnect states

            client.reconnect();

            expect(states).toContain(ConnectionState.Reconnecting);
        });

        it('should error out active streams on reconnect()', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            let errorReceived: unknown = null;
            const obs = client.request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]));
            obs.subscribe({
                error: (err) => {
                    errorReceived = err;
                }
            });

            client.reconnect();

            expect(errorReceived).toBeDefined();
            expect(errorReceived).toEqual(expect.objectContaining({
                code: 14, // GrpcStatus.UNAVAILABLE
                message: 'Connection lost'
            }));
        });

        it('should be a no-op when not connected (no URL)', () => {
            // Client has no URL set, reconnect should not throw
            client.reconnect();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).not.toHaveBeenCalled();
        });

        it('should preserve reconnection-enabled flag after reconnect', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            client.reconnect();

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((client as any).reconnectionEnabled).toBe(true);
        });
    });

    describe('setAuthToken with reconnect option', () => {
        it('should trigger reconnect when token changes and reconnect is true', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            client.setAuthToken('old-token');
            client.setAuthToken('new-token', { reconnect: true });

            // Should have closed and reconnected
            expect(mockSocket.close).toHaveBeenCalledWith(1000, 'Reconnecting with new credentials');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(2);
        });

        it('should NOT reconnect when token is the same even with reconnect: true', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            client.setAuthToken('same-token');
            client.setAuthToken('same-token', { reconnect: true });

            // Should NOT have closed or reconnected
            expect(mockSocket.close).not.toHaveBeenCalled();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).toHaveBeenCalledTimes(1);
        });

        it('should NOT reconnect when reconnect option is false', () => {
            client.connect('ws://localhost:8080', true);
            mockSocket.onopen(new Event('open'));

            client.setAuthToken('old-token');
            client.setAuthToken('new-token', { reconnect: false });

            // Should NOT have closed or reconnected
            expect(mockSocket.close).not.toHaveBeenCalled();
        });

        it('should NOT reconnect when not connected', () => {
            // Not connecting first
            client.setAuthToken('token1');
            client.setAuthToken('token2', { reconnect: true });

            // No reconnect because not connected
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((window as any).WebSocket).not.toHaveBeenCalled();
        });

        it('should still update the token even without reconnect', () => {
            client.setAuthToken('new-token');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((client as any).authToken).toBe('new-token');
        });
    });

    // ───────────────────────────────────────────────────────────────────────────
    // Outbound requests must be gated on the LIVE socket.readyState and
    // QUEUED (then flushed on open) instead of calling socket.send() into a socket
    // that is CONNECTING / reconnecting / stale-CLOSING. Calling send() on a
    // non-OPEN socket throws a synchronous DOMException ("request cannot be
    // completed in the current state") and would silently drop the first write on
    // a freshly-loaded / hard-refreshed page.
    // ───────────────────────────────────────────────────────────────────────────
    describe('queues outbound requests until the socket is OPEN', () => {
        let qClient: NgGoRpcClient;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let createdSockets: any[];

        function installSocketFactory(): void {
            createdSockets = [];
            // A plain constructor function (NOT a spy) so `new WebSocket(url)` yields a
            // fresh, distinct mock socket each time (the reconnect test needs two).
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            function FakeWebSocket(this: any) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const s: any = {
                    readyState: 0, // CONNECTING — like a real freshly-constructed socket
                    sentFrames: [] as Uint8Array[],
                    onopen: null as ((e: Event) => void) | null,
                    onclose: null as ((e: CloseEvent) => void) | null,
                    onerror: null as ((e: Event) => void) | null,
                    onmessage: null as ((e: MessageEvent) => void) | null,
                    close: vi.fn().mockName('close'),
                    send: vi.fn().mockName('send'),
                };
                s.send.mockImplementation((d: Uint8Array) => {
                    // Faithful to the browser contract: send() on a non-OPEN socket throws.
                    if (s.readyState !== 1) {
                        throw new DOMException('request cannot be completed in the current state', 'InvalidStateError');
                    }
                    s.sentFrames.push(new Uint8Array(d));
                });
                createdSockets.push(s);
                return s; // returning an object from a constructor makes `new` yield it
            }
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (FakeWebSocket as any).OPEN = 1;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (window as any).WebSocket = FakeWebSocket;
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        function openSocket(s: any): void {
            s.readyState = 1; // OPEN
            s.onopen(new Event('open'));
        }

        beforeEach(() => {
            installSocketFactory();
            qClient = new NgGoRpcClient();
        });

        afterEach(() => {
            qClient.disconnect();
        });

        it('queues a request issued before the socket opens and flushes it on open', () => {
            qClient.connect('ws://localhost:8080', true);
            const sock = createdSockets[0];
            expect(sock.readyState).toBe(0); // CONNECTING

            const sub = qClient
                .request('test.Service', 'TestMethod', new Uint8Array([1, 2, 3]))
                .subscribe();

            // Nothing sent yet; the request sits in the queue, NOT the active stream map.
            expect(sock.send).not.toHaveBeenCalled();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).pendingRequests.length).toBe(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).streamMap.size).toBe(0);

            // Socket opens → the hello, then the queued request (HEADERS + DATA).
            openSocket(sock);
            expect(sock.send).toHaveBeenCalledTimes(3);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).pendingRequests.length).toBe(0);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).streamMap.size).toBe(1);

            sub.unsubscribe();
        });

        it('does NOT throw when a request is issued while the socket is stale (CLOSING before onclose)', () => {
            qClient.connect('ws://localhost:8080', true);
            const sock = createdSockets[0];
            openSocket(sock);
            expect(qClient.isConnected()).toBe(true);

            // The socket silently moves to CLOSING (server close / pong timeout / drop)
            // but onclose has NOT fired yet — `connected` still reports true. A write here
            // must be queued, not sent into the non-OPEN socket.
            sock.readyState = 2; // CLOSING

            let errored: unknown = null;
            expect(() => {
                qClient
                    .request('test.Service', 'TestMethod', new Uint8Array([9]))
                    .subscribe({ error: (e) => (errored = e) });
            }).not.toThrow();

            // Buffered, not sent, not errored.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).pendingRequests.length).toBe(1);
            expect(errored).toBeNull();
        });

        it('flushes a request buffered during a reconnect once the new socket opens', () => {
            qClient.connect('ws://localhost:8080', true);
            const first = createdSockets[0];
            openSocket(first);

            // Connection drops → onclose nulls the socket and schedules a reconnect.
            first.readyState = 3; // CLOSED
            first.onclose(new CloseEvent('close'));

            // A write issued during the Reconnecting window must NOT throw — it queues.
            let errored: unknown = null;
            expect(() => {
                qClient
                    .request('test.Service', 'AfterDrop', new Uint8Array([7]))
                    .subscribe({ error: (e) => (errored = e) });
            }).not.toThrow();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).pendingRequests.length).toBe(1);

            // Reconnect timer fires → a fresh socket is created.
            vi.advanceTimersByTime(5000);
            expect(createdSockets.length).toBe(2);
            const second = createdSockets[1];

            // New socket opens → the hello, then the buffered request (HEADERS + DATA).
            openSocket(second);
            expect(second.send).toHaveBeenCalledTimes(3);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).pendingRequests.length).toBe(0);
            expect(errored).toBeNull();
        });

        it('fails still-queued requests with UNAVAILABLE on disconnect()', () => {
            qClient.connect('ws://localhost:8080', true);
            // Socket stays CONNECTING (never opens).
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let errored: any = null;
            qClient
                .request('test.Service', 'NeverOpens', new Uint8Array([1]))
                .subscribe({ error: (e) => (errored = e) });
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).pendingRequests.length).toBe(1);

            qClient.disconnect();

            expect(errored).toEqual(expect.objectContaining({ code: 14 })); // UNAVAILABLE
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((qClient as any).pendingRequests.length).toBe(0);
        });
    });

    /**
     * config.subprotocols — the WebSocket subprotocol seam.
     *
     * A typical consumer offers ['app.v1', 'app.sid.<session-id>']:
     * a constant the server selects back, plus a short-lived credential the server
     * reads out of the OFFER. So the two properties under test are (a) the offer is
     * recomputed on every attempt, because the session id rotates and a reconnect
     * must not replay a stale one, and (b) the values never reach a log.
     *
     * READ THE MOCK HONESTLY. `FakeWebSocket` does whatever these tests tell it to,
     * including things no conforming host does. In particular, `openSocket(s, '')`
     * on a socket that offered — the "server selected nothing" case — is a state a
     * real browser never produces: it fails the handshake itself instead (measured
     * 2026-09-05: Chromium 152, ws 8.21.3). The client-side guard for it is defence
     * in depth for non-conforming runtimes, and the tests that drive it prove the
     * guard, NOT that browsers reach it. The reachable behaviour — a socket that
     * closes without ever opening — is asserted here too, and end to end against a
     * real server in e2e-tests/tests/subprotocol.spec.ts.
     */
    describe('WebSocket subprotocols (config.subprotocols)', () => {
        const CONSTANT = 'app.v1';
        const sidFor = (n: number) => `app.sid.session-${n}`;

        interface FakeSocket {
            readyState: number;
            protocol: string;
            onopen: ((e: Event) => void) | null;
            onclose: ((e: CloseEvent) => void) | null;
            onerror: ((e: Event) => void) | null;
            onmessage: ((e: MessageEvent) => void) | null;
            close: Mock;
            send: Mock;
        }

        /** Every socket the client constructed, with the ARGUMENTS it was given. */
        let created: {
            socket: FakeSocket;
            args: unknown[];
        }[];
        let spClient: NgGoRpcClient | null;

        beforeEach(() => {
            created = [];
            spClient = null;
            // A plain constructor function (NOT a spy) so each `new WebSocket(...)`
            // yields a distinct mock, and so the ARGUMENT LIST is captured verbatim —
            // arity is the thing under test for the anonymous path.
            function FakeWebSocket(...args: unknown[]) {
                const s: FakeSocket = {
                    readyState: 0, // CONNECTING, like a real freshly-constructed socket
                    protocol: '', // what a socket reports until the server selects one
                    onopen: null,
                    onclose: null,
                    onerror: null,
                    onmessage: null,
                    close: vi.fn().mockName('close'),
                    send: vi.fn().mockName('send'),
                };
                // Faithful to the browser: close() DOES deliver a close event to whatever
                // handler is still attached. Without this the "no retry storm" assertion
                // below would pass on a mock that can never schedule a retry in the first
                // place — a control that evaluates nothing.
                s.close.mockImplementation(() => {
                    s.readyState = 3; // CLOSED
                    if (s.onclose) {
                        s.onclose(new CloseEvent('close'));
                    }
                });
                s.send.mockImplementation(() => {
                    if (s.readyState !== 1) {
                        throw new DOMException('request cannot be completed in the current state', 'InvalidStateError');
                    }
                });
                created.push({ socket: s, args });
                return s; // returning an object from a constructor makes `new` yield it
            }
            (FakeWebSocket as unknown as {
                OPEN: number;
            }).OPEN = 1;
            (window as unknown as {
                WebSocket: unknown;
            }).WebSocket = FakeWebSocket;
        });

        afterEach(() => {
            if (spClient) {
                spClient.disconnect();
            }
        });

        /** Completes the handshake, with `selected` as the server's chosen subprotocol. */
        function openSocket(s: FakeSocket, selected: string): void {
            s.readyState = 1; // OPEN
            s.protocol = selected;
            s.onopen!(new Event('open'));
        }

        function loggedText(...spies: Mock[]): string {
            return spies
                .flatMap((spy) => vi.mocked(spy).mock.calls.flat())
                .map((arg) => {
                if (typeof arg === 'string') {
                    return arg;
                }
                try {
                    return JSON.stringify(arg) ?? String(arg);
                }
                catch {
                    return String(arg);
                }
            })
                .join(' ');
        }

        it('accepts a callback returning a READONLY array (the consumer\'s real signature)', () => {
            // A consumer's subprotocols() may be declared
            // `(): readonly string[] | null`, and tsc 6.0.3 rejects that as
            // `() => string[] | null` with TS2322. A mutable-only field would compile
            // here and break at a consumer's call site, so
            // the type is asserted with a genuinely `readonly` value, not a `string[]`
            // that merely looks like one.
            const frozen: readonly string[] = Object.freeze([CONSTANT, sidFor(9)]);
            const consumerShaped: () => readonly string[] | null = () => frozen;

            spClient = new NgGoRpcClient({ subprotocols: consumerShaped });
            spClient.connect('ws://localhost:8080', true);

            expect(created[0].args).toEqual(['ws://localhost:8080', [CONSTANT, sidFor(9)]]);
            // The array handed to the socket is a copy, so a frozen offer is usable and
            // a later mutation by the caller cannot reach the constructed socket.
            expect(created[0].args[1]).not.toBe(frozen);
        });

        it('reports the subprotocol the server selected', () => {
            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sidFor(11)] });
            expect(spClient.negotiatedSubprotocol()).toBeNull(); // no socket yet

            spClient.connect('ws://localhost:8080', true);
            openSocket(created[0].socket, CONSTANT);

            expect(spClient.negotiatedSubprotocol()).toBe(CONSTANT);
        });

        it('reports an empty selection on the anonymous path, not null', () => {
            spClient = new NgGoRpcClient();
            spClient.connect('ws://localhost:8080', true);
            openSocket(created[0].socket, '');

            // '' distinguishes "connected, nothing negotiated" (normal) from "no socket".
            expect(spClient.negotiatedSubprotocol()).toBe('');
        });

        it('reports null while still shaking hands, so \'\' only ever means "negotiated nothing"', () => {
            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sidFor(12)] });
            spClient.connect('ws://localhost:8080', true);

            // A socket in CONNECTING also has protocol === '', and that is NOT the same
            // fact as a completed handshake that selected nothing. Returning '' here
            // would make the informative value unreadable.
            expect(created[0].socket.readyState).toBe(0);
            expect(created[0].socket.protocol).toBe('');
            expect(spClient.negotiatedSubprotocol()).toBeNull();

            openSocket(created[0].socket, CONSTANT);
            expect(spClient.negotiatedSubprotocol()).toBe(CONSTANT);

            // And null again once the socket is gone. `disconnect()` rather than a bare
            // close() so no reconnect timer outlives the test.
            spClient.disconnect();
            expect(spClient.negotiatedSubprotocol()).toBeNull();
        });

        it('names the offer as a candidate cause when the handshake dies before it opens', () => {
            const sid = sidFor(77);
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            spClient = new NgGoRpcClient({
                baseReconnectDelay: 50,
                maxReconnectDelay: 50,
                subprotocols: () => [CONSTANT, sid],
            });
            spClient.connect('ws://localhost:8080', true);

            // What a conforming host actually does when the server selects none of the
            // offered values: it fails the handshake ITSELF, so `onopen` never runs and
            // the socket closes having never been open. Measured 2026-09-05 in Chromium
            // 152 ("Sent non-empty 'Sec-WebSocket-Protocol' header but no response was
            // received") and in ws 8.21.3 ("Server sent no subprotocol").
            created[0].socket.onerror!(new Event('error'));
            created[0].socket.onclose!(new CloseEvent('close'));

            const text = loggedText(errorSpy);
            expect(text).toContain('handshake failed while offering 2 subprotocol(s)');
            // The count, never the values.
            expect(text).not.toContain(sid);

            // NOT fatal: this is indistinguishable from an unreachable server, so the
            // ordinary backed-off retry must still happen.
            vi.advanceTimersByTime(60);
            expect(created.length).toBe(2);
        });

        it('does not promise a retry when reconnection is off', () => {
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sidFor(79)] });
            spClient.connect('ws://localhost:8080', false);
            created[0].socket.onclose!(new CloseEvent('close'));

            const text = loggedText(errorSpy);
            expect(text).toContain('handshake failed while offering');
            expect(text).toContain('Not retrying.');
            expect(text).not.toContain('Retrying with backoff.');
        });

        it('says nothing about subprotocols when an ESTABLISHED connection drops', () => {
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            spClient = new NgGoRpcClient({
                baseReconnectDelay: 50,
                maxReconnectDelay: 50,
                subprotocols: () => [CONSTANT, sidFor(78)],
            });
            spClient.connect('ws://localhost:8080', true);
            openSocket(created[0].socket, CONSTANT);
            created[0].socket.onclose!(new CloseEvent('close'));

            // Negative control for the message above: a drop after a successful
            // handshake cannot have been caused by the offer, and a diagnostic that
            // fires on every disconnect would be noise that trains the eye to skip it.
            expect(loggedText(errorSpy)).not.toContain('handshake failed while offering');
            // Calibration for the negative: the drop DID go through the same close path
            // that would have logged it, so an empty haystack cannot pass this.
            vi.advanceTimersByTime(60);
            expect(created.length).toBe(2);
        });

        it('offers the callback result as the WebSocket subprotocols', () => {
            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sidFor(1)] });
            spClient.connect('ws://localhost:8080', true);

            expect(created.length).toBe(1);
            expect(created[0].args).toEqual(['ws://localhost:8080', [CONSTANT, sidFor(1)]]);
        });

        it('re-evaluates the callback on EVERY attempt, so a reconnect offers the CURRENT session id', () => {
            let calls = 0;
            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sidFor(++calls)] });
            spClient.connect('ws://localhost:8080', true);
            openSocket(created[0].socket, CONSTANT);
            expect(created[0].args[1]).toEqual([CONSTANT, sidFor(1)]);

            // The session rotates and the connection drops.
            created[0].socket.readyState = 3; // CLOSED
            created[0].socket.onclose!(new CloseEvent('close'));
            vi.advanceTimersByTime(5000);

            // The reconnect must offer sidFor(2). Hoisting the evaluation into connect()
            // — the tempting "compute it once" refactor — leaves sidFor(1) here, which is
            // a credential the server has already retired.
            expect(created.length).toBe(2);
            expect(created[1].args[1]).toEqual([CONSTANT, sidFor(2)]);
            expect(calls).toBe(2);
        });

        it('passes NO protocols argument when the option is absent (legacy call, unchanged)', () => {
            spClient = new NgGoRpcClient();
            spClient.connect('ws://localhost:8080', true);

            expect(created[0].args.length).toBe(1);
            expect(created[0].args).toEqual(['ws://localhost:8080']);
        });

        it('passes NO protocols argument when the callback returns null', () => {
            spClient = new NgGoRpcClient({ subprotocols: () => null });
            spClient.connect('ws://localhost:8080', true);

            expect(created[0].args.length).toBe(1);
        });

        it('passes NO protocols argument when the callback returns an empty array', () => {
            // `new WebSocket(url, [])` is not universally the same call as
            // `new WebSocket(url)`, so [] must be normalised away, not forwarded.
            spClient = new NgGoRpcClient({ subprotocols: () => [] });
            spClient.connect('ws://localhost:8080', true);

            expect(created[0].args.length).toBe(1);
        });

        it('never logs the offered values, even with enableLogging on', () => {
            const sid = sidFor(42);
            const logSpy = vi.spyOn(console, 'log').mockReturnValue(undefined);
            const warnSpy = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);

            spClient = new NgGoRpcClient({ enableLogging: true, subprotocols: () => [CONSTANT, sid] });
            spClient.connect('ws://localhost:8080', true);
            openSocket(created[0].socket, CONSTANT);
            spClient.request('test.Service', 'TestMethod', new Uint8Array([1])).subscribe();

            // Calibration, both halves: the credential really WAS offered on this
            // connection (so the search string is not a straw man), and logging really
            // did run (so an empty haystack cannot pass this test).
            expect(created[0].args[1]).toEqual([CONSTANT, sid]);
            const text = loggedText(logSpy, warnSpy, errorSpy);
            expect(text).toContain('[NgGoRpcClient]');
            expect(text).not.toContain(sid);
            expect(text).not.toContain('app.sid.');
        });

        it('treats a server that selected NO subprotocol as a fatal connection failure', () => {
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            const sid = sidFor(7);
            const states: string[] = [];

            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sid] });
            spClient.connectionState$.subscribe((state) => states.push(state));
            spClient.connect('ws://localhost:8080', true);

            // A request issued before the socket opened is queued; it must be failed,
            // not left waiting for a socket that will now never open.
            let errored: unknown = null;
            spClient.request('test.Service', 'Blocked', new Uint8Array([1])).subscribe({
                error: (e) => (errored = e),
            });

            // The mock opens the socket with no selection. A real browser never does
            // this — it fails the handshake instead (see the describe header) — so
            // what follows tests the guard, not a state Chromium can reach.
            openSocket(created[0].socket, '');

            expect(spClient.isConnected()).toBe(false);
            expect(states).not.toContain(ConnectionState.Connected);
            expect(states[states.length - 1]).toBe(ConnectionState.Disconnected);
            expect(states).not.toContain(ConnectionState.Reconnecting);
            expect(created[0].socket.close).toHaveBeenCalledWith(4001, 'subprotocol not selected');
            expect(errored).toEqual(expect.objectContaining({ code: 14 })); // UNAVAILABLE

            // Fatal, not a retry storm: no further socket, ever. The mock's close()
            // really does deliver the close event, so a client that still wanted to
            // reconnect would have scheduled one here.
            vi.advanceTimersByTime(300000);
            expect(created.length).toBe(1);

            // Both mechanisms that produce that, asserted directly — each alone is
            // enough, so neither is observable by outcome while the other stands.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((spClient as any).socket).toBeNull(); // let go of before close()
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expect((spClient as any).reconnectionEnabled).toBe(false);

            // The diagnosis names the condition and carries no credential.
            const text = loggedText(errorSpy);
            expect(text).toContain('server selected no subprotocol');
            expect(text).not.toContain(sid);
        });

        it('fails the connection when the server selects a subprotocol that was not offered', () => {
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sidFor(8)] });
            spClient.connect('ws://localhost:8080', true);

            // A real browser fails this handshake itself, so this can only come from a
            // non-conforming stack — it must still never look Connected.
            openSocket(created[0].socket, 'something.else');

            expect(spClient.isConnected()).toBe(false);
            expect(created[0].socket.close).toHaveBeenCalledWith(4001, 'subprotocol not selected');
            const text = loggedText(errorSpy);
            expect(text).toContain('not offered');
            expect(text).not.toContain('something.else'); // the selection is not echoed either
        });

        it('connects normally when the server selects one of the offered subprotocols', () => {
            spClient = new NgGoRpcClient({ subprotocols: () => [CONSTANT, sidFor(3)] });
            spClient.connect('ws://localhost:8080', true);
            openSocket(created[0].socket, CONSTANT);

            expect(spClient.isConnected()).toBe(true);
            expect(created[0].socket.close).not.toHaveBeenCalled();
        });

        it('does NOT check socket.protocol when nothing was offered', () => {
            // Negative control for the new check: protocol '' is exactly the value that
            // is fatal when offering, and it must be inert on the anonymous path — which
            // is what nearly every consumer of this library uses.
            spClient = new NgGoRpcClient();
            spClient.connect('ws://localhost:8080', true);
            openSocket(created[0].socket, '');

            expect(spClient.isConnected()).toBe(true);
            expect(created[0].socket.close).not.toHaveBeenCalled();
        });

        it('retries with backoff instead of wedging when the callback throws', () => {
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            const states: string[] = [];
            let calls = 0;
            spClient = new NgGoRpcClient({
                baseReconnectDelay: 1000,
                subprotocols: () => {
                    if (++calls === 1) {
                        throw new Error('session store unavailable');
                    }
                    return [CONSTANT, sidFor(5)];
                },
            });
            spClient.connectionState$.subscribe((state) => states.push(state));

            let response: Uint8Array | null = null;
            let errored: unknown = null;
            spClient.request('test.Service', 'Queued', new Uint8Array([1])).subscribe({
                next: (r) => (response = r),
                error: (e) => (errored = e),
            });
            expect(() => spClient!.connect('ws://localhost:8080', true)).not.toThrow();

            expect(created.length).toBe(0); // never an anonymous socket
            expect(states).toContain(ConnectionState.Reconnecting);
            vi.advanceTimersByTime(1000);
            expect(created.length).toBe(1);
            expect(created[0].args[1]).toEqual([CONSTANT, sidFor(5)]);

            // The request queued across the failed attempt flushes on the retry.
            openSocket(created[0].socket, CONSTANT);
            expect(created[0].socket.send).toHaveBeenCalled();
            expect(errored).toBeNull();
            expect(response).toBeNull();

            const text = loggedText(errorSpy);
            expect(text).toContain('subprotocols callback failed');
            // The thrown value is consumer data and may quote the credential.
            expect(text).not.toContain('session store unavailable');
        });

        it('awaits an async callback (ticket fetch) before opening the socket', async () => {
            let resolveTicket!: (offer: string[]) => void;
            spClient = new NgGoRpcClient({
                subprotocols: () => new Promise<string[]>((resolve) => (resolveTicket = resolve)),
            });
            spClient.connect('ws://localhost:8080', true);
            expect(created.length).toBe(0);

            resolveTicket([CONSTANT, 'nggorpc.ticket.abc']);
            await Promise.resolve();
            expect(created.length).toBe(1);
            expect(created[0].args).toEqual(['ws://localhost:8080', [CONSTANT, 'nggorpc.ticket.abc']]);
        });

        it('retries a rejected async callback with backoff', async () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            let calls = 0;
            spClient = new NgGoRpcClient({
                baseReconnectDelay: 500,
                subprotocols: () => (++calls === 1 ? Promise.reject(new TypeError('offline')) : Promise.resolve([CONSTANT])),
            });
            spClient.connect('ws://localhost:8080', true);
            await Promise.resolve();
            await Promise.resolve();
            expect(created.length).toBe(0);
            expect(spClient.connectionState()).toBe(ConnectionState.Reconnecting);

            vi.advanceTimersByTime(500);
            await Promise.resolve();
            expect(created.length).toBe(1);
        });

        it('opens no socket for an attempt superseded by disconnect() while its ticket was in flight', async () => {
            let resolveTicket!: (offer: string[]) => void;
            spClient = new NgGoRpcClient({
                subprotocols: () => new Promise<string[]>((resolve) => (resolveTicket = resolve)),
            });
            spClient.connect('ws://localhost:8080', true);
            spClient.disconnect();
            expect(spClient.connectionState()).toBe(ConnectionState.Disconnected);

            resolveTicket([CONSTANT, 'nggorpc.ticket.late']);
            await Promise.resolve();
            expect(created.length).toBe(0);
        });

        it('stops for good when the callback disconnects before throwing (ticket endpoint said 401)', () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            spClient = new NgGoRpcClient({
                subprotocols: () => {
                    spClient!.disconnect();
                    throw new Error('401');
                },
            });
            let errored: unknown = null;
            spClient.request('test.Service', 'Blocked', new Uint8Array([1])).subscribe({ error: (e) => (errored = e) });
            spClient.connect('ws://localhost:8080', true);

            vi.advanceTimersByTime(300000);
            expect(created.length).toBe(0);
            expect(errored).toEqual(expect.objectContaining({ code: 14 })); // UNAVAILABLE
        });
    });
});
