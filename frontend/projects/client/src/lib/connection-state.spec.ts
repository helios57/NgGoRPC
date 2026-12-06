import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {NgGoRpcClient, NgGoRpcConfig} from './client';
import {ConnectionError, ConnectionState} from './rpc-client';
import {AuthenticationError, GrpcError, GrpcStatus} from './errors';
import {decodeFrame, Frame, FrameFlags} from './frame';

/** A WebSocket double: the test opens and closes it. */
class FakeSocket {
    static instances: FakeSocket[] = [];
    readyState = 0;
    protocol = '';
    binaryType = 'blob';
    sent: Frame[] = [];
    closedWith: unknown[] | null = null;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;

    constructor(public url: string, public protocols?: string[]) {
        FakeSocket.instances.push(this);
    }

    send(data: Uint8Array): void {
        this.sent.push(decodeFrame(new Uint8Array(data).buffer));
    }

    close(...args: unknown[]): void {
        this.closedWith = args;
        this.readyState = 3;
    }

    open(protocol = ''): void {
        this.protocol = protocol;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
    }

    /** The server closes the connection. */
    drop(code: number, reason = ''): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', {code, reason, wasClean: code !== 1006}));
    }
}

const latest = () => FakeSocket.instances[FakeSocket.instances.length - 1];

describe('connection state, auth failures and connection signals', () => {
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
        client = new NgGoRpcClient({streamWindowSize: 0, baseReconnectDelay: 1000, ...config});
        return client;
    }

    describe('ConnectionState values', () => {
        it('has the five lower-case string values', () => {
            expect(Object.values(ConnectionState)).toEqual(['connecting', 'connected', 'reconnecting', 'disconnected', 'auth_failed']);
        });

        it('is Disconnected before connect() and Connecting during the first attempt', () => {
            make();
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            client.connect('ws://t/ws');
            expect(client.connectionState()).toBe(ConnectionState.Connecting);
            latest().open();
            expect(client.connectionState()).toBe(ConnectionState.Connected);
        });

        it('is Connecting while an async ticket is fetched for the first attempt', async () => {
            let resolve!: (v: string[]) => void;
            make({subprotocols: () => new Promise<string[]>((r) => (resolve = r))});
            client.connect('ws://t/ws');
            expect(client.connectionState()).toBe(ConnectionState.Connecting);
            resolve(['a']);
            await Promise.resolve();
            latest().open('a');
            expect(client.connectionState()).toBe(ConnectionState.Connected);
        });

        it('reconnect() goes Reconnecting, even from Disconnected', () => {
            make();
            client.connect('ws://t/ws');
            latest().open();
            client.disconnect();
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            client.reconnect();
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            expect(FakeSocket.instances.length).toBe(2);
        });

        it('connect() while connected lets go of the old socket and connects again', () => {
            make();
            client.connect('ws://t/ws');
            const first = latest();
            first.open();
            const errors: unknown[] = [];
            client.request('a.B', 'C', new Uint8Array([1])).subscribe({error: (e) => errors.push(e)});

            client.connect('ws://t/ws');
            expect(first.closedWith).toEqual([1000, 'Reconnecting']);
            expect(errors).toEqual([new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost')]);
            expect(FakeSocket.instances.length).toBe(2);
            expect(client.connectionState()).toBe(ConnectionState.Connecting);
            // The released socket's late close event changes nothing.
            first.drop(1000);
            expect(client.connectionState()).toBe(ConnectionState.Connecting);
        });

        it('connect() cancels a pending reconnect timer, so only one attempt runs', () => {
            make();
            client.connect('ws://t/ws');
            latest().drop(1006);
            client.connect('ws://t/ws');
            expect(FakeSocket.instances.length).toBe(2);
            vi.advanceTimersByTime(60_000);
            expect(FakeSocket.instances.length).toBe(2);
        });
    });

    describe('non-retryable close codes', () => {
        it.each([1008, 4401])('close code %i: AuthFailed, no reconnect, calls fail UNAUTHENTICATED', (code) => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const onAuthFailure = vi.fn();
            make({onAuthFailure});
            const failures: ConnectionError[] = [];
            client.authFailure$.subscribe((f) => failures.push(f));
            const states: ConnectionState[] = [];
            client.connectionState$.subscribe((s) => states.push(s));
            client.connect('ws://t/ws');
            latest().open();

            const active: unknown[] = [];
            client.request('a.B', 'Active', new Uint8Array([1])).subscribe({error: (e) => active.push(e)});
            latest().readyState = 2; // CLOSING: the next call queues
            const queued: unknown[] = [];
            client.request('a.B', 'Queued', new Uint8Array([1])).subscribe({error: (e) => queued.push(e)});

            latest().drop(code, 'session revoked');

            const expected = new GrpcError(GrpcStatus.UNAUTHENTICATED, `Authentication failed (close code ${code})`);
            expect(active).toEqual([expected]);
            expect(queued).toEqual([expected]);
            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);
            expect(states).not.toContain(ConnectionState.Reconnecting);
            expect(failures).toEqual([{kind: 'auth', code, reason: 'session revoked', status: GrpcStatus.UNAUTHENTICATED, timestamp: Date.now()}]);
            expect(client.lastError()).toEqual(failures[0]);
            expect(onAuthFailure).toHaveBeenCalledWith(failures[0]);

            vi.advanceTimersByTime(300_000);
            expect(FakeSocket.instances.length).toBe(1);
        });

        it('fails calls with PERMISSION_DENIED for a configured 4403', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make({nonRetryableCloseCodes: [1008, 4401, 4403]});
            client.connect('ws://t/ws');
            latest().open();
            const errors: GrpcError[] = [];
            client.request('a.B', 'C', new Uint8Array([1])).subscribe({error: (e) => errors.push(e)});
            latest().drop(4403, 'forbidden');
            expect(errors[0].code).toBe(GrpcStatus.PERMISSION_DENIED);
            expect(client.lastError()?.status).toBe(GrpcStatus.PERMISSION_DENIED);
        });

        it('retries every close when the list is empty', () => {
            make({nonRetryableCloseCodes: []});
            client.connect('ws://t/ws');
            latest().open();
            latest().drop(1008, 'revoked');
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            vi.advanceTimersByTime(1000);
            expect(FakeSocket.instances.length).toBe(2);
        });

        it('is AuthFailed even with reconnection disabled, and when the socket never opened', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make();
            client.connect('ws://t/ws', false);
            latest().drop(4401, '');
            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);
        });

        it('says nothing about the offer when the server refused the credential', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            make({subprotocols: () => ['v1', 'ticket.secret']});
            client.connect('ws://t/ws');
            latest().drop(1008, '');
            expect(errorSpy).not.toHaveBeenCalled();
        });

        it('keeps AuthFailed on disconnect() and leaves it on connect() after a fresh login', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make();
            client.connect('ws://t/ws');
            latest().open();
            latest().drop(1006);
            vi.advanceTimersByTime(1000);
            latest().drop(1008, 'revoked');
            expect(client.reconnectAttempt()).toBe(1);
            client.disconnect();
            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);

            client.connect('ws://t/ws');
            expect(client.connectionState()).toBe(ConnectionState.Connecting);
            expect(client.reconnectAttempt()).toBe(0);
            expect(client.lastError()).toBeNull();
            latest().open();
            expect(client.connectionState()).toBe(ConnectionState.Connected);
            // Reconnection works normally again.
            latest().drop(1006);
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
        });

        it('leaves AuthFailed on reconnect() too', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make();
            client.connect('ws://t/ws');
            latest().drop(4401);
            client.reconnect();
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            expect(client.lastError()).toBeNull();
            latest().open();
            expect(client.connectionState()).toBe(ConnectionState.Connected);
        });

        it('survives an onAuthFailure callback that throws', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            make({
                onAuthFailure: () => {
                    throw new Error('router not ready');
                },
            });
            client.connect('ws://t/ws');
            expect(() => latest().drop(1008)).not.toThrow();
            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);
            expect(errorSpy).toHaveBeenCalledWith('[NgGoRpcClient] onAuthFailure callback threw', expect.any(Error));
        });
    });

    describe('AuthenticationError from the subprotocols callback', () => {
        it('a synchronous throw enters AuthFailed instead of retrying with backoff', () => {
            const errorSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);
            const onAuthFailure = vi.fn();
            make({
                onAuthFailure,
                subprotocols: () => {
                    throw new AuthenticationError('ticket endpoint said 401 for ticket.secret');
                },
            });
            const queued: unknown[] = [];
            client.request('a.B', 'C', new Uint8Array([1])).subscribe({error: (e) => queued.push(e)});
            client.connect('ws://t/ws');

            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);
            expect(queued).toEqual([new GrpcError(GrpcStatus.UNAUTHENTICATED, 'Authentication failed')]);
            expect(onAuthFailure).toHaveBeenCalledWith(expect.objectContaining({kind: 'auth', code: null, status: GrpcStatus.UNAUTHENTICATED}));
            vi.advanceTimersByTime(300_000);
            expect(FakeSocket.instances.length).toBe(0);
            // The error's message is consumer data: never logged, never exposed.
            const logged = errorSpy.mock.calls.flat().map(String).join('\n');
            expect(logged).not.toContain('ticket.secret');
            expect(JSON.stringify(client.lastError())).not.toContain('ticket.secret');
        });

        it('a rejection with PERMISSION_DENIED fails calls with that status', async () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            make({subprotocols: () => Promise.reject(new AuthenticationError('403', GrpcStatus.PERMISSION_DENIED))});
            const queued: GrpcError[] = [];
            client.request('a.B', 'C', new Uint8Array([1])).subscribe({error: (e) => queued.push(e)});
            client.connect('ws://t/ws');
            await Promise.resolve();
            await Promise.resolve();
            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);
            expect(queued[0].code).toBe(GrpcStatus.PERMISSION_DENIED);
        });

        it('recognises an AuthenticationError from another copy of the library by name', () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            const foreign = Object.assign(new Error('401'), {name: 'AuthenticationError', status: GrpcStatus.UNAUTHENTICATED});
            make({
                subprotocols: () => {
                    throw foreign;
                },
            });
            client.connect('ws://t/ws');
            expect(client.connectionState()).toBe(ConnectionState.AuthFailed);
        });

        it('any other error is retried with backoff and recorded without its message', () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            let calls = 0;
            make({
                subprotocols: () => {
                    if (++calls === 1) {
                        throw new TypeError('offline, ticket.secret');
                    }
                    return ['v1'];
                },
            });
            client.connect('ws://t/ws');
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            expect(client.lastError()).toEqual({kind: 'subprotocols', code: null, reason: 'subprotocols callback failed', timestamp: Date.now()});
            vi.advanceTimersByTime(1000);
            expect(FakeSocket.instances.length).toBe(1);
        });

        it('without reconnection, a failing callback leaves the client Disconnected', () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            make({
                subprotocols: () => {
                    throw new Error('x');
                },
            });
            const queued: GrpcError[] = [];
            client.request('a.B', 'C', new Uint8Array([1])).subscribe({error: (e) => queued.push(e)});
            client.connect('ws://t/ws', false);
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            expect(queued[0].code).toBe(GrpcStatus.UNAVAILABLE);
        });
    });

    describe('reconnectAttempt and lastError signals', () => {
        it('counts failed attempts and resets once connected', () => {
            make();
            client.connect('ws://t/ws');
            expect(client.reconnectAttempt()).toBe(0);
            latest().drop(1006);
            expect(client.reconnectAttempt()).toBe(1);
            vi.advanceTimersByTime(1000);
            latest().drop(1006);
            expect(client.reconnectAttempt()).toBe(2);
            vi.advanceTimersByTime(2000);
            latest().open();
            expect(client.reconnectAttempt()).toBe(0);
        });

        it('records closes, keeps the error across a successful reconnect, and clears it on connect()', () => {
            make();
            expect(client.lastError()).toBeNull();
            client.connect('ws://t/ws');
            latest().open();
            latest().drop(1001, 'going away');
            const error = client.lastError();
            expect(error).toEqual({kind: 'closed', code: 1001, reason: 'going away', timestamp: Date.now()});
            vi.advanceTimersByTime(1000);
            latest().open();
            expect(client.lastError()).toBe(error);
            client.connect('ws://t/ws');
            expect(client.lastError()).toBeNull();
        });

        it('records nothing for a close the client asked for', () => {
            make();
            client.connect('ws://t/ws');
            latest().open();
            client.reconnect();
            latest().open();
            client.disconnect();
            expect(client.lastError()).toBeNull();
        });

        it('records an abandoned negotiation', () => {
            vi.spyOn(console, 'error').mockReturnValue(undefined);
            make({subprotocols: () => ['v1', 'ticket.secret']});
            client.connect('ws://t/ws');
            latest().open('');
            expect(client.lastError()).toEqual(expect.objectContaining({kind: 'negotiation', code: null, reason: 'server selected no subprotocol'}));
            expect(JSON.stringify(client.lastError())).not.toContain('ticket.secret');
        });
    });

    describe('pongTimeout', () => {
        it('closes the connection when no PONG arrives within pongTimeout', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make({pingInterval: 1000, pongTimeout: 250});
            client.connect('ws://t/ws');
            latest().open();
            vi.advanceTimersByTime(1000);
            expect(latest().sent.some((f) => f.flags === FrameFlags.PING)).toBe(true);
            vi.advanceTimersByTime(249);
            expect(latest().closedWith).toBeNull();
            vi.advanceTimersByTime(1);
            expect(latest().closedWith).toEqual([4000, 'PONG timeout']);
        });

        it('still fires when pingInterval is shorter than pongTimeout', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make({pingInterval: 100, pongTimeout: 250});
            client.connect('ws://t/ws');
            latest().open();
            vi.advanceTimersByTime(100); // first PING arms the watchdog
            vi.advanceTimersByTime(249); // two more PINGs must not re-arm it
            expect(latest().sent.filter((f) => f.flags === FrameFlags.PING).length).toBe(3);
            expect(latest().closedWith).toBeNull();
            vi.advanceTimersByTime(1);
            expect(latest().closedWith).toEqual([4000, 'PONG timeout']);
        });

        it('defaults to 5000 ms', () => {
            vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make({pingInterval: 10_000});
            client.connect('ws://t/ws');
            latest().open();
            vi.advanceTimersByTime(10_000 + 4999);
            expect(latest().closedWith).toBeNull();
            vi.advanceTimersByTime(1);
            expect(latest().closedWith).toEqual([4000, 'PONG timeout']);
        });
    });

    describe('connectTimeout', () => {
        it('abandons a WebSocket handshake that does not open in time and retries with backoff', () => {
            make({connectTimeout: 300});
            client.connect('ws://t/ws');
            const first = latest();
            vi.advanceTimersByTime(299);
            expect(first.closedWith).toBeNull();
            vi.advanceTimersByTime(1);
            expect(first.closedWith).toEqual([]);
            // The browser reports the abandoned handshake as 1006.
            first.drop(1006);
            expect(client.connectionState()).toBe(ConnectionState.Reconnecting);
            vi.advanceTimersByTime(1000);
            expect(FakeSocket.instances.length).toBe(2);
            latest().open();
            expect(client.connectionState()).toBe(ConnectionState.Connected);
        });

        it('leaves an opened socket alone', () => {
            make({connectTimeout: 300});
            client.connect('ws://t/ws');
            latest().open();
            vi.advanceTimersByTime(10_000);
            expect(latest().closedWith).toBeNull();
            expect(client.connectionState()).toBe(ConnectionState.Connected);
        });

        it('leaves a socket alone that already failed', () => {
            make({connectTimeout: 300});
            client.connect('ws://t/ws', false);
            const first = latest();
            first.drop(1006);
            vi.advanceTimersByTime(300);
            expect(first.closedWith).toBeNull();
        });

        it('defaults to 10000 ms and logs the abandonment only with enableLogging', () => {
            const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            make({enableLogging: true});
            client.connect('ws://t/ws');
            vi.advanceTimersByTime(9999);
            expect(latest().closedWith).toBeNull();
            vi.advanceTimersByTime(1);
            expect(latest().closedWith).toEqual([]);
            expect(warn).toHaveBeenCalledWith('[NgGoRpcClient] WebSocket handshake did not complete within 10000 ms');
        });
    });

    describe('numeric option validation', () => {
        it.each([
            ['pingInterval', 0],
            ['pongTimeout', 0],
            ['pongTimeout', -1],
            ['pongTimeout', Number.NaN],
            ['pongTimeout', Number.POSITIVE_INFINITY],
            ['baseReconnectDelay', -1],
            ['maxReconnectDelay', -5],
            ['maxFrameSize', 0],
            ['streamWindowSize', -1],
            ['pongTimeout', '5000'],
            ['connectTimeout', 0],
        ])('refuses %s = %s', (name, value) => {
            expect(() => new NgGoRpcClient({[name]: value} as NgGoRpcConfig)).toThrowError(
                new RangeError(`NgGoRpcConfig.${name} must be a finite number >= ${name === 'baseReconnectDelay' || name === 'maxReconnectDelay' || name === 'streamWindowSize' ? 0 : 1}, got ${String(value)}`)
            );
        });

        it('accepts the boundaries', () => {
            expect(() => new NgGoRpcClient({pongTimeout: 1, connectTimeout: 1, pingInterval: 1, baseReconnectDelay: 0, maxReconnectDelay: 0, maxFrameSize: 1, streamWindowSize: 0})).not.toThrow();
        });
    });
});
