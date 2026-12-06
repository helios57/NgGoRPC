import {Signal, signal} from '@angular/core';
import {BehaviorSubject, defer, from, Observable, of, Subject} from 'rxjs';
import {decodeFrame, encodeEndOfStream, encodeFrame, Frame, FrameFlags} from './frame';
import {WebSocketRpcTransport} from './transport';
import {AuthenticationError, GrpcError, GrpcStatus} from './errors';
import {RpcSocket, WebSocketState, WebTransportSocket, WT_CLOSE_UNAUTHORIZED} from './webtransport-socket';
import {
    ConnectionError,
    ConnectionState,
    ResilientStreamContext,
    ResilientStreamOptions,
    RpcCallInfo,
    RpcCallKind,
    RpcCallOptions,
    RpcClient,
    RpcInterceptor,
    RpcNext,
} from './rpc-client';
import {resilientStream} from './resilient';

export {ConnectionState} from './rpc-client';

/** Hello/settings key for the per-stream receive window (PROTOCOL.md 7). */
const WINDOW_KEY = 'nggorpc-window';
const WT_URL_KEY = 'nggorpc-webtransport';
const WT_HASH_KEY = 'nggorpc-webtransport-cert-hash';
const MAX_WINDOW = 0x7fffffff;
/**
 * The largest receive window this client announces. Credit is granted in
 * batches of up to 1.5 windows, and a batch must fit in one WINDOW_UPDATE.
 */
const MAX_OWN_WINDOW = 2 ** 30;
/** How long a WebTransport session may take to open before falling back. */
const WT_CONNECT_TIMEOUT = 2000;
/** How long a failed WebTransport endpoint is skipped (per page origin). */
const WT_FAILURE_COOLDOWN = 60 * 60 * 1000;

/** Close code a server may use for "authenticated, but not allowed" (maps to PERMISSION_DENIED). */
const CLOSE_FORBIDDEN = 4403;

/**
 * Configuration options for NgGoRpcClient
 */
export interface NgGoRpcConfig {
    /** Keep-alive ping interval in milliseconds (default: 30000) */
    pingInterval?: number;
    /**
     * How long to wait for the PONG answering a keep-alive PING before the
     * connection is considered dead and closed with code 4000, in milliseconds
     * (default: 5000)
     */
    pongTimeout?: number;
    /**
     * How long a WebSocket handshake may take, in milliseconds (default 10000). An attempt that
     * has not opened by then is abandoned and counts as a failed connection (close code 1006,
     * reconnect with backoff), so a connect that hangs — e.g. a proxy waiting on an unreachable
     * upstream — cannot stall reconnection. WebTransport attempts have their own 2 s limit.
     */
    connectTimeout?: number;
    /** Base delay for reconnection backoff in milliseconds (default: 1000) */
    baseReconnectDelay?: number;
    /** Maximum delay for reconnection backoff in milliseconds (default: 30000) */
    maxReconnectDelay?: number;
    /**
     * The largest frame payload in bytes the client accepts and sends
     * (default: 4194304 = 4 MiB, PROTOCOL.md 10.1), in both directions and
     * on both transports:
     *
     * - A request message over the limit fails its call with
     *   `RESOURCE_EXHAUSTED` before anything of it is sent.
     * - A received WebSocket frame over the limit is dropped; if it belongs to
     *   a running call, the call fails with `RESOURCE_EXHAUSTED` and is reset
     *   on the server (`RST_STREAM` `FRAME_SIZE_ERROR`).
     * - A WebTransport session whose next frame announces more than the limit
     *   is closed (code 1009) before the frame is read, and reconnected.
     */
    maxFrameSize?: number;
    /** Enable debug logging (default: false) */
    enableLogging?: boolean;
    /**
     * Close codes after which the client does NOT reconnect, because a retry
     * with the same credential cannot succeed (default: `[1008, 4401]`):
     *
     * - `1008` (policy violation): the server revoked the session (logout,
     *   role change, tenant suspension; PROTOCOL.md 9.4).
     * - `4401`: a WebTransport session whose credential was refused (PROTOCOL.md 8.2).
     *
     * On such a close the client enters `ConnectionState.AuthFailed`: active
     * calls and queued requests fail with `UNAUTHENTICATED` (`PERMISSION_DENIED`
     * for code 4403, if your server uses it for "forbidden"), `authFailure$`
     * emits and `onAuthFailure` is called. `connect()` or `reconnect()` after a
     * fresh login resumes normally. Pass `[]` to retry every close.
     */
    nonRetryableCloseCodes?: readonly number[];
    /**
     * Called when the client enters `ConnectionState.AuthFailed`, e.g. to route
     * to the login page. Same information as `authFailure$`.
     */
    onAuthFailure?: (error: ConnectionError) => void;
    /**
     * Interceptors wrapping every call (unary, streaming, and each re-issue of a
     * resilient stream), outermost first. See `RpcInterceptor` and
     * `debugInterceptor()`.
     */
    interceptors?: readonly RpcInterceptor[];
    /**
     * Returns the WebSocket subprotocols to offer, or null to offer none — either
     * directly or as a Promise.
     *
     * This is a FUNCTION rather than an array because it is evaluated on EVERY
     * connection attempt, reconnects included. Callers using the
     * bearer-token-over-WebSocket pattern (a constant plus a short-lived session
     * id, so the credential never appears in a URL, a header or a cookie) must be
     * able to hand a freshly-minted pair to each attempt; an array captured once
     * at `connect()` would keep offering a session id that has since rotated, and
     * the symptom — reconnects that silently stop authenticating — would surface
     * long after the code that caused it.
     *
     * `null`, `undefined` and `[]` all mean "offer none", which is the default.
     *
     * The returned values are never logged: they may carry a live credential.
     *
     * RECOMMENDED: a single-use WebSocket ticket. Return a Promise and fetch a
     * fresh, seconds-lived ticket from an authenticated HTTP endpoint on every
     * attempt, never a session token or JWT — handshake headers are logged by
     * proxies and load balancers:
     *
     * ```ts
     * subprotocols: async () => {
     *   try {
     *     const { ticket } = await firstValueFrom(http.post<{ ticket: string }>('/api/ws-ticket', {}));
     *     return ['nggorpc.v1', `nggorpc.ticket.${ticket}`];
     *   } catch (err) {
     *     if (err instanceof HttpErrorResponse && err.status === 401) {
     *       throw new AuthenticationError('ticket endpoint refused the session');
     *     }
     *     throw err; // offline, 5xx, …: retried with backoff
     *   }
     * }
     * ```
     *
     * The server side is `wsgrpc.TicketAuthenticator`.
     *
     * THE TICKET ENDPOINT IS WHERE A LOGGED-OUT SESSION IS DETECTED. A browser
     * does not expose the HTTP status of a refused WebSocket handshake: a 401 on
     * the upgrade looks exactly like an unreachable server (close code 1006), so
     * the client can only retry it with backoff. The ticket fetch is an ordinary
     * HTTP request whose 401 the app can see — so translate it into an
     * `AuthenticationError`.
     *
     * If the callback throws or the Promise rejects with an
     * `AuthenticationError`, the client stops reconnecting and enters
     * `ConnectionState.AuthFailed` (calls fail with the error's `status`,
     * `authFailure$` emits, `onAuthFailure` is called). Anything else counts as
     * a failed connection attempt and is retried with the usual backoff (a
     * ticket fetch fails transiently whenever the device is offline). The
     * thrown value is never logged or exposed: it may quote the credential.
     *
     * The return type is `readonly string[]` so that a caller whose builder hands
     * back a frozen or `readonly` array can pass it straight in. A function
     * returning a plain `string[]` still satisfies this.
     */
    subprotocols?: () => readonly string[] | null | PromiseLike<readonly string[] | null>;
    /**
     * Per-stream receive window in bytes (default 262144). The client announces
     * it to the server, which then keeps at most this many bytes of each
     * stream's responses in flight — so one fast stream cannot fill the shared
     * connection and delay the others. Uploads are paced by the server's
     * window the same way. 0 turns per-stream flow control off (the hello
     * then carries no window, but is still sent: the server's settings tell
     * the client its WebTransport endpoint and that it accepts a bare EOS).
     */
    streamWindowSize?: number;
    /**
     * Use WebTransport (HTTP/3 over QUIC) when the server advertises it and the
     * browser supports it (default false). The WebSocket connection is always
     * the source of truth: it tells the client the WebTransport endpoint, which
     * is then tried on the next connection. A session that does not open within
     * 2 s, or fails before opening, falls back to WebSocket at once and the
     * endpoint is skipped for an hour (remembered in localStorage), so networks
     * that block UDP cost one short delay, not an outage.
     */
    webTransport?: boolean;
    /**
     * True when the client runs in a server render (default false).
     * `provideNgGoRpc()` and `provideNgGoRpcMultiTab()` set it from
     * `PLATFORM_ID`. On the server `connect()` and `reconnect()` do nothing
     * (the state stays `Disconnected`, no socket is opened even where the
     * runtime has a global `WebSocket`, as Node 22+ does), and every call fails
     * at once with `UNAVAILABLE`.
     */
    server?: boolean;
}

/** Which transport carries the connection. */
export type TransportKind = 'websocket' | 'webtransport';

/** Reported when a WebTransport attempt failed and the client fell back. */
export interface WebTransportFallback {
    /** The WebTransport URL that failed. */
    url: string;
    /** Close code of the failed session (1006 for timeouts and network errors). */
    code: number;
}

/** What the server advertised for WebTransport, as remembered per WebSocket URL. */
interface WebTransportEndpoint {
    url: string;
    certHash?: string;
    failedUntil?: number;
}

/** Per-stream flow-control state. */
interface StreamFlow {
    /** Grant credit for received DATA (the stream was opened after our hello). */
    grant: boolean;
    /** Received bytes not yet granted back. */
    ungranted: number;
    /** Send credit, when the server announced its window before this stream. */
    send: { avail: number; max: number; queue: { frame: Uint8Array<ArrayBuffer>; charge: number }[] } | null;
}

/** How and why the socket closed, as reported by the browser's close event. */
export interface CloseInfo {
    /**
     * The WebSocket close code. 1008 (policy violation) is what a wsgrpc server
     * sends from `CloseConnectionsWhere` when the session was revoked (logout,
     * role change); 1006 means the connection dropped without a close frame.
     */
    code: number;
    reason: string;
    wasClean: boolean;
}

/**
 * The public surface of an NgGoRPC client: what `NG_GO_RPC_CLIENT` resolves
 * to. `NgGoRpcClient` implements it; `MultiTabRpcClient` from
 * `nggorpc/multi-tab` is another implementation.
 */
export interface NgGoRpcClientApi extends RpcClient {
    /** Connects to `url` (and keeps reconnecting unless `enableReconnection` is false). */
    connect(url: string, enableReconnection?: boolean): void;
    /** Closes the connection and stops reconnecting. */
    disconnect(): void;
    /** Reopens the connection at once (no backoff); also leaves `AuthFailed`. */
    reconnect(): void;
    /** Whether the connection is open. */
    isConnected(): boolean;
    /** The subprotocol the server selected for the open socket; null while not connected. */
    negotiatedSubprotocol(): string | null;
    /** Sets the token sent as `authorization: Bearer <token>` on every call. */
    setAuthToken(token: string | null, options?: { reconnect?: boolean }): void;
    /** A transport for ts-proto generated service definitions. */
    createTransport(): WebSocketRpcTransport;
    /** Every close of an opened or attempted socket. */
    readonly closeEvents$: Observable<CloseInfo>;
    /** The transport of the open connection, or null while not connected. */
    readonly transport: Signal<TransportKind | null>;
    /** Every WebTransport attempt that failed and fell back to WebSocket. */
    readonly webTransportFallback$: Observable<WebTransportFallback>;
}

/**
 * NgGoRPC Client
 *
 * Manages WebSocket connections for gRPC over WebSocket communication.
 *
 * ZONELESS. The client never touches NgZone: emissions do not trigger change
 * detection by themselves. Bind results to the template through signals —
 * `toSignal()`, `rxResource()`, or `patchState()` inside an `rxMethod()` of an
 * @ngrx/signals store — and the connection state through `connectionState`.
 *
 * Every call is cold: nothing is sent until the returned Observable is
 * subscribed, each subscription issues its own RPC, and unsubscribing cancels it.
 *
 * Note: This class is NOT a service. Use `provideNgGoRpc()` or instantiate it.
 */
export class NgGoRpcClient implements NgGoRpcClientApi {
    private socket: RpcSocket | null = null;
    private connected = false;
    private streamMap: Map<number, Subject<Uint8Array>> = new Map();
    /**
     * Requests that were issued while the socket was NOT in the OPEN state
     * (initial connect, mid-reconnect, or a stale socket whose async `onclose`
     * has not fired yet). They are buffered here and flushed verbatim the moment
     * the socket next reaches OPEN. See `request()` / `flushPendingRequests()`.
     */
    private pendingRequests: PendingRequest[] = [];
    /** The next client stream ID on the current socket (odd, restarts per socket). */
    private nextStreamId = 1;
    private reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
    /** Consecutive failed attempts; mirrored into the `reconnectAttempt` signal. */
    private attempts = 0;
    private readonly maxReconnectDelay: number;
    private readonly baseReconnectDelay: number;
    private currentUrl: string | null = null;
    private reconnectionEnabled = false;
    private pingIntervalId: ReturnType<typeof setInterval> | null = null;
    private pongTimeoutId: ReturnType<typeof setTimeout> | null = null;
    private readonly pingInterval: number;
    private readonly maxFrameSize: number;
    private readonly pingStreamId = 0; // Reserved stream ID for keep-alive
    private authToken: string | null = null;
    private readonly pongTimeout: number;
    private readonly connectTimeout: number;
    /** WebTransport failures by endpoint and certificate: the cooldown also holds when localStorage cannot be written. */
    private readonly webTransportFailedUntil = new Map<string, number>();
    private readonly enableLogging: boolean;
    private readonly nonRetryableCloseCodes: ReadonlySet<number>;
    private readonly onAuthFailure?: (error: ConnectionError) => void;
    /** The interceptor chain, ending in `startCall`. */
    private readonly invoke: RpcNext;
    /** See `NgGoRpcConfig.subprotocols`. Undefined = this client offers none. */
    private readonly subprotocols?: NgGoRpcConfig['subprotocols'];
    private readonly streamWindow: number;
    private readonly webTransportEnabled: boolean;
    /** Flow-control state of every dispatched stream on the current socket. */
    private flows = new Map<number, StreamFlow>();
    /** Whether the hello went out on the current socket. */
    private helloSent = false;
    /**
     * Whether the server answered the hello on the current socket. Only then
     * may a call be ended with a bare EOS (PROTOCOL.md 3.1, 7.1).
     */
    private settingsReceived = false;
    /**
     * Live calls on the current socket that hold back their latest request
     * message (or their half-close) until the settings arrive.
     */
    private holding = new Set<PendingRequest>();
    /** The server's per-stream window from its settings; 0 = not announced. */
    private peerWindow = 0;
    /** See `NgGoRpcConfig.server`. */
    private readonly server: boolean;
    private grantTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * Bumped by every `attemptConnection()`, `disconnect()` and `reconnect()`.
     * An attempt that had to wait for an async subprotocols callback proceeds
     * only if nothing superseded it in the meantime.
     */
    private attemptGeneration = 0;
    /** The status calls fail with while the client is AuthFailed. */
    private authFailureStatus = GrpcStatus.UNAUTHENTICATED;
    /** True while flushPendingRequests dispatches, so new requests queue behind it. */
    private flushing = false;

    // Connection state tracking
    private readonly _connectionState$ = new BehaviorSubject<ConnectionState>(ConnectionState.Disconnected);
    readonly connectionState$ = this._connectionState$.asObservable();
    private readonly _connectionState = signal<ConnectionState>(ConnectionState.Disconnected);
    /** The connection state as a signal — the zoneless way to bind it to a template. */
    readonly connectionState: Signal<ConnectionState> = this._connectionState.asReadonly();

    private readonly _reconnectAttempt = signal(0);
    /**
     * Consecutive failed connection attempts since the connection was last open
     * (or since `connect()` / `reconnect()`): 0 while connected, n while waiting
     * for or making retry n.
     */
    readonly reconnectAttempt: Signal<number> = this._reconnectAttempt.asReadonly();

    private readonly _lastError = signal<ConnectionError | null>(null);
    /**
     * The most recent connection error, kept across successful reconnects so the
     * UI can say why the connection dropped. Cleared by `connect()` and
     * `reconnect()`.
     */
    readonly lastError: Signal<ConnectionError | null> = this._lastError.asReadonly();

    private readonly _authFailure$ = new Subject<ConnectionError>();
    /** Emits whenever the client enters `ConnectionState.AuthFailed`. */
    readonly authFailure$ = this._authFailure$.asObservable();

    private readonly _closeEvents$ = new Subject<CloseInfo>();
    /**
     * Every close of an established or attempted socket, before any reconnect is
     * scheduled. React to code 1008 here (e.g. route to the login page).
     */
    readonly closeEvents$ = this._closeEvents$.asObservable();

    private readonly _transport = signal<TransportKind | null>(null);
    /** The transport of the open connection, or null while not connected. */
    readonly transport: Signal<TransportKind | null> = this._transport.asReadonly();

    private readonly _webTransportFallback$ = new Subject<WebTransportFallback>();
    /**
     * Every WebTransport attempt that failed before opening, after which the
     * client fell back to WebSocket. Count these to measure how often a
     * network blocks QUIC.
     */
    readonly webTransportFallback$ = this._webTransportFallback$.asObservable();

    /**
     * @throws RangeError when a numeric option is not a finite number in range.
     */
    constructor(config?: NgGoRpcConfig) {
        // Apply configuration with defaults
        this.pingInterval = numberOption('pingInterval', config?.pingInterval, 30000, 1);
        this.pongTimeout = numberOption('pongTimeout', config?.pongTimeout, 5000, 1);
        this.connectTimeout = numberOption('connectTimeout', config?.connectTimeout, 10000, 1);
        this.baseReconnectDelay = numberOption('baseReconnectDelay', config?.baseReconnectDelay, 1000, 0);
        this.maxReconnectDelay = numberOption('maxReconnectDelay', config?.maxReconnectDelay, 30000, 0);
        this.maxFrameSize = numberOption('maxFrameSize', config?.maxFrameSize, 4 * 1024 * 1024, 1);
        this.enableLogging = config?.enableLogging ?? false;
        this.nonRetryableCloseCodes = new Set(config?.nonRetryableCloseCodes ?? [1008, WT_CLOSE_UNAUTHORIZED]);
        this.onAuthFailure = config?.onAuthFailure;
        this.invoke = (config?.interceptors ?? []).reduceRight<RpcNext>(
            (next, interceptor) => (info) => interceptor(info, next),
            (info) => this.startCall(info)
        );
        this.subprotocols = config?.subprotocols;
        this.streamWindow = Math.min(
            Math.floor(numberOption('streamWindowSize', config?.streamWindowSize, 256 * 1024, 0)),
            MAX_OWN_WINDOW
        );
        this.webTransportEnabled = config?.webTransport ?? false;
        this.server = config?.server ?? false;
    }

    /**
     * Establishes a WebSocket connection to the specified URL with automatic reconnection.
     *
     * @param url - The WebSocket URL to connect to (e.g., 'ws://localhost:8080' or 'wss://example.com')
     * @param enableReconnection - Whether to enable automatic reconnection (default: true)
     */
    connect(url: string, enableReconnection: boolean = true): void {
        if (this.server) {
            return; // server render: see NgGoRpcConfig.server
        }
        this.currentUrl = url;
        this.reconnectionEnabled = enableReconnection;
        this.clearReconnectTimer();
        this.setAttempts(0);
        this._lastError.set(null);
        // Set before a previous socket is let go of, so its calls see a client
        // that is connecting again (a resilient stream re-issues).
        this.setState(ConnectionState.Connecting);
        if (this.socket) {
            this.releaseSocket(1000, 'Reconnecting');
        }
        this.attemptConnection();
    }

    /**
     * Internal method to attempt a WebSocket connection
     */
    private attemptConnection(): void {
        if (!this.currentUrl) {
            return;
        }

        // A runtime without WebSocket (server rendering is handled by the
        // `server` option before this point) can never connect: end in
        // Disconnected and fail queued calls instead of staying Connecting.
        if (typeof WebSocket === 'undefined') {
            console.warn('[NgGoRpcClient] WebSocket is not available in this runtime; disconnecting.');
            this.disconnect();
            return;
        }

        const generation = ++this.attemptGeneration;

        // Resolve the subprotocols for THIS attempt. Deliberately here and not
        // in `connect()`: see `NgGoRpcConfig.subprotocols` for why a stale offer
        // is the failure mode this guards against.
        if (!this.subprotocols) {
            this.openSocket(null);
            return;
        }
        let result: ReturnType<NonNullable<NgGoRpcConfig['subprotocols']>>;
        try {
            result = this.subprotocols();
        } catch (err) {
            // The callback may itself have called disconnect() before throwing.
            if (generation === this.attemptGeneration) {
                this.subprotocolsFailed(err);
            }
            return;
        }
        if (isPromiseLike(result)) {
            result.then(
                (offer) => {
                    // disconnect(), reconnect() or another attempt may have run
                    // while the ticket was being fetched; that one owns the socket.
                    if (generation === this.attemptGeneration) {
                        this.openSocket(offer);
                    }
                },
                (err: unknown) => {
                    if (generation === this.attemptGeneration) {
                        this.subprotocolsFailed(err);
                    }
                }
            );
            return;
        }
        this.openSocket(result);
    }

    /**
     * The subprotocols callback threw or rejected. Falling back to an anonymous
     * socket would be a silent credential downgrade, and letting the exception
     * escape is worse still: on a reconnect this runs inside a setTimeout, where
     * an escaping throw leaves no socket, no `onclose` and therefore no further
     * attempt — a permanently wedged client with no signal. So it is a failed
     * attempt like any other: reported, and retried with backoff if reconnection
     * is enabled (a ticket fetch fails transiently whenever the device is
     * offline). The thrown value is NOT logged: it is consumer data and may
     * quote the credential.
     *
     * The exception is an `AuthenticationError`: the ticket endpoint refused
     * the session, which no retry fixes, so the client enters AuthFailed.
     */
    private subprotocolsFailed(err: unknown): void {
        if (isAuthenticationError(err)) {
            console.error('[NgGoRpcClient] subprotocols callback reported an authentication failure; not reconnecting.');
            this.authFailed(null, 'subprotocols callback reported an authentication failure', authStatus(err));
            return;
        }
        const kind = err instanceof Error ? err.name : typeof err;
        console.error(
            `[NgGoRpcClient] subprotocols callback failed (${kind}); no socket was opened.` +
            (this.reconnectionEnabled ? ' Retrying with backoff.' : ' Not retrying.')
        );
        this.recordError('subprotocols', null, 'subprotocols callback failed');
        if (this.reconnectionEnabled) {
            this.setState(ConnectionState.Reconnecting);
            this.scheduleReconnection();
        } else {
            this.setState(ConnectionState.Disconnected);
            this.rejectPendingRequests(GrpcStatus.UNAVAILABLE, 'subprotocols callback failed');
        }
    }

    /**
     * The server refused the credential (or the ticket endpoint did): stop
     * reconnecting until the app calls `connect()` or `reconnect()` again.
     * The state changes first, so a resilient stream that sees its call fail
     * knows not to re-issue it.
     */
    private authFailed(code: number | null, reason: string, status: GrpcStatus): void {
        this.clearReconnectTimer();
        this.stopPingInterval();
        this.authFailureStatus = status;
        const error = this.recordError('auth', code, reason, status);
        this.setState(ConnectionState.AuthFailed);
        const message = code === null ? 'Authentication failed' : `Authentication failed (close code ${code})`;
        this.errorOutActiveStreams(status, message);
        this.rejectPendingRequests(status, message);
        this._authFailure$.next(error);
        if (this.onAuthFailure) {
            try {
                this.onAuthFailure(error);
            } catch (callbackError) {
                console.error('[NgGoRpcClient] onAuthFailure callback threw', callbackError);
            }
        }
    }

    /** Records a connection error in `lastError` (never a credential). */
    private recordError(kind: ConnectionError['kind'], code: number | null, reason: string, status?: GrpcStatus): ConnectionError {
        const error: ConnectionError = status === undefined
            ? {kind, code, reason, timestamp: Date.now()}
            : {kind, code, reason, status, timestamp: Date.now()};
        this._lastError.set(error);
        return error;
    }

    /** Opens the socket for one attempt, offering `offer` (already resolved). */
    private openSocket(rawOffer: readonly string[] | null): void {
        if (!this.currentUrl) {
            return;
        }
        // Normalise `[]` to null so the constructor below is called with
        // one argument: `new WebSocket(url, [])` is not the same call as
        // `new WebSocket(url)` in every runtime.
        const offered = rawOffer && rawOffer.length > 0 ? rawOffer : null;

        // Only pass the second argument when there is something to offer, so the
        // no-subprotocol path is the identical constructor call it always was.
        // Whether this attempt ever completed its handshake. Read in `onclose`
        // to tell "the socket died before it opened" from "an established
        // connection dropped"; only the former can be caused by the offer.
        let opened = false;

        let wtEndpoint = this.usableWebTransport();
        let wtSocket: RpcSocket | null = null;
        if (wtEndpoint) {
            try {
                wtSocket = new WebTransportSocket(wtEndpoint.url, offered, {
                    certHash: wtEndpoint.certHash,
                    connectTimeout: WT_CONNECT_TIMEOUT,
                    maxFrameSize: this.maxFrameSize,
                });
            } catch {
                // A malformed advertised URL or certificate hash: skip the
                // endpoint and use WebSocket for this attempt.
                this.markWebTransportFailed(wtEndpoint);
                console.warn('[NgGoRpcClient] WebTransport endpoint unusable; falling back to WebSocket');
                this._webTransportFallback$.next({url: wtEndpoint.url, code: 1006});
                wtEndpoint = null;
            }
        }
        const kind: TransportKind = wtSocket ? 'webtransport' : 'websocket';
        const socket: RpcSocket = wtSocket
            ?? (offered
                // Copied because the DOM signature takes a mutable string[], and
                // because the offer this attempt made must not change under us if
                // the caller keeps a reference to the array it returned.
                ? new WebSocket(this.currentUrl!, [...offered])
                : new WebSocket(this.currentUrl!));
        this.socket = socket;
        this.resetFlowControl();

        // Set binary type to arraybuffer for efficient binary frame processing
        socket.binaryType = 'arraybuffer';

        // A WebSocket handshake that hangs is abandoned: close() on a CONNECTING
        // socket fails it, and its onclose (1006) schedules the next attempt.
        const handshakeTimer = wtSocket ? null : setTimeout(() => {
            if (!opened && socket.readyState === WebSocketState.CONNECTING) {
                if (this.enableLogging) {
                    console.warn(`[NgGoRpcClient] WebSocket handshake did not complete within ${this.connectTimeout} ms`);
                }
                socket.close();
            }
        }, this.connectTimeout);
        const clearHandshakeTimer = () => {
            if (handshakeTimer !== null) {
                clearTimeout(handshakeTimer);
            }
        };

        socket.onopen = () => {
            opened = true;
            clearHandshakeTimer();
            // DEFENCE IN DEPTH, and measured to be exactly that.
            //
            // The invariant is the RFC 6455 one: if we offered, the server's
            // selection must be one of the values we offered. The dangerous
            // violation is the server selecting NOTHING — the socket would look
            // connected, carry no authenticated session, and fail every later RPC
            // on authorisation with nothing anywhere saying why.
            //
            // Conforming hosts refuse that themselves, before `onopen`, as
            // WHATWG Fetch requires:
            //   Chromium 152 - "Error during WebSocket handshake: Sent non-empty
            //                   'Sec-WebSocket-Protocol' header but no response
            //                   was received"
            //   ws 8.21.3    - "Server sent no subprotocol"
            // So in a conforming host this branch is UNREACHABLE and the reachable
            // failure is the one handled in `onclose` below. It is kept because it
            // costs nothing, because a host that does not implement that step
            // (a polyfill, an exotic runtime) would otherwise hand the caller an
            // unauthenticated socket silently, and because a security invariant is
            // worth asserting where it is cheap. It is NOT the main line: do not
            // read its unit tests, which drive a mock that deliberately does not
            // enforce the rule, as evidence about a browser.
            if (offered && !offered.includes(socket.protocol)) {
                this.failConnectionFatally(
                    socket.protocol === ''
                        ? 'server selected no subprotocol'
                        : 'server selected a subprotocol that was not offered',
                    socket
                );
                return;
            }
            if (this.enableLogging) {
                console.log(`[NgGoRpcClient] Connection established (${kind})`);
            }
            this.connected = true;
            this.setAttempts(0);
            this.nextStreamId = 1; // stream IDs are per connection (PROTOCOL.md 4.2)
            this.startPingInterval();
            // The hello precedes every stream on this socket, so all of them are
            // flow controlled by a server that understands it, and the settings
            // answering it tell whether the server accepts a bare EOS.
            this.sendHello();
            this._transport.set(kind);
            // Flush requests queued while the socket was CONNECTING or
            // reconnecting BEFORE announcing Connected, so the queue goes out
            // first and in order; requests from `Connected` subscribers follow.
            this.flushPendingRequests();
            this.setState(ConnectionState.Connected);
        };

        socket.onmessage = (event: MessageEvent) => {
            if (this.socket !== socket) {
                return; // a socket already let go of; its streams were ended
            }
            try {
                // Decode the incoming frame
                const frame = decodeFrame(event.data as ArrayBuffer);

                // Log decoded frame for validation
                if (this.enableLogging) {
                    console.log('[NgGoRpcClient] Received frame:', {
                        streamId: frame.streamId,
                        flags: `0x${frame.flags.toString(16).padStart(2, '0')}`,
                        payloadSize: frame.payload.length
                    });
                }

                // Handle PING frames - respond with PONG
                if (frame.flags & FrameFlags.PING) {
                    this.sendPong();
                    return;
                }

                // Handle PONG frames - clear watchdog timeout
                if (frame.flags & FrameFlags.PONG) {
                    if (this.enableLogging) {
                        console.log('[NgGoRpcClient] Received PONG from server');
                    }
                    if (this.pongTimeoutId !== null) {
                        clearTimeout(this.pongTimeoutId);
                        this.pongTimeoutId = null;
                    }
                    return;
                }

                if (frame.flags & FrameFlags.WINDOW_UPDATE) {
                    this.onWindowUpdate(frame);
                    return;
                }

                // Stream 0 HEADERS: the server's answer to our hello.
                if (frame.streamId === 0) {
                    if (frame.flags & FrameFlags.HEADERS) {
                        this.onSettings(frame.payload, kind);
                    }
                    return;
                }

                if (frame.payload.length > this.maxFrameSize) {
                    this.oversizedFrame(frame.streamId);
                    return;
                }

                // Dispatch frame to the appropriate stream
                const subject = this.streamMap.get(frame.streamId);
                if (subject) {
                    this.dispatchToStream(frame, subject);
                }
            } catch (error) {
                console.error('[NgGoRpcClient] Frame decoding error:', error);
            }
        };

        socket.onerror = (error) => {
            console.error('[NgGoRpcClient] WebSocket error:', error);
        };

        socket.onclose = (event) => {
            clearHandshakeTimer();
            if (this.enableLogging) {
                console.log('[NgGoRpcClient] WebSocket connection closed:', {
                    code: event.code,
                    reason: event.reason,
                    wasClean: event.wasClean
                });
            }
            if (this.socket !== socket) {
                // A socket this client already let go of (disconnect(), or a
                // close event arriving after a new connect()): report the close,
                // but leave the current socket and its state alone.
                this._closeEvents$.next({code: event.code, reason: event.reason, wasClean: event.wasClean});
                return;
            }
            this.connected = false;
            this.socket = null;
            this._transport.set(null);
            this.resetFlowControl();

            const authClose = this.nonRetryableCloseCodes.has(event.code);
            // A WebTransport session that never opened falls back to WebSocket
            // right away, as part of the same attempt: no backoff, and pending
            // requests stay queued (its close is still reported). A refused credential (4401)
            // is not a transport problem and is reported like any other close.
            this._closeEvents$.next({code: event.code, reason: event.reason, wasClean: event.wasClean});
            if (!opened && wtEndpoint && event.code !== WT_CLOSE_UNAUTHORIZED && !authClose) {
                this.markWebTransportFailed(wtEndpoint);
                console.warn(`[NgGoRpcClient] WebTransport failed (code ${event.code}); falling back to WebSocket`);
                this._webTransportFallback$.next({url: wtEndpoint.url, code: event.code});
                this.attemptConnection();
                return;
            }

            // A socket that closes without ever opening, on an attempt that
            // offered subprotocols, is the REACHABLE half of negotiation failure:
            // a conforming host fails the handshake itself when the server selects
            // none of the offered values, and it reports that as an ordinary error
            // event carrying neither a status code nor a reason. From here that is
            // indistinguishable from "the server is down" and from "the server
            // refused the credential with a 401", so this deliberately does not
            // classify it — it names the possibilities once per failed attempt so
            // the cause is visible at all, which is otherwise unfalsifiable from
            // the console. Only the COUNT is logged; the values may be credentials.
            if (!opened && offered && !authClose) {
                console.error(
                    `[NgGoRpcClient] handshake failed while offering ${offered.length} subprotocol(s): ` +
                    'the server selected none of them, refused the connection, or is unreachable.' +
                    // Never claim a retry that is not going to happen — the
                    // reconnect below is conditional, and a log line that
                    // asserts more than the code does is worse than silence.
                    (this.reconnectionEnabled ? ' Retrying with backoff.' : ' Not retrying.')
                );
            }

            // Stop keep-alive ping interval
            this.stopPingInterval();

            if (authClose) {
                // Revoked or refused: a retry with the same credential cannot
                // succeed, and hammering the server with it is the retry storm
                // PROTOCOL.md 9.4 asks clients to avoid.
                console.warn(`[NgGoRpcClient] Connection closed with code ${event.code}; authentication failed, not reconnecting`);
                this.authFailed(
                    event.code,
                    event.reason,
                    event.code === CLOSE_FORBIDDEN ? GrpcStatus.PERMISSION_DENIED : GrpcStatus.UNAUTHENTICATED
                );
                return;
            }
            this.recordError('closed', event.code, event.reason);

            // The new state first, then the calls fail: a resilient stream
            // re-issues only while the client is going to reconnect.
            if (this.reconnectionEnabled) {
                this.setState(ConnectionState.Reconnecting);
                this.errorOutActiveStreams(GrpcStatus.UNAVAILABLE, 'Connection lost');
                this.scheduleReconnection();
            } else {
                // No socket will open to flush queued requests onto: fail
                // them too rather than leave them waiting forever.
                this.setState(ConnectionState.Disconnected);
                this.errorOutActiveStreams(GrpcStatus.UNAVAILABLE, 'Connection lost');
                this.rejectPendingRequests(GrpcStatus.UNAVAILABLE, 'Connection lost before request was sent');
            }
        };
    }

    /**
     * A received frame over `maxFrameSize`: dropped. A running call it belongs
     * to fails with RESOURCE_EXHAUSTED and is reset on the server with
     * FRAME_SIZE_ERROR (PROTOCOL.md 10.1); the connection stays up.
     */
    private oversizedFrame(streamId: number): void {
        console.warn(`[NgGoRpcClient] Dropped a frame over maxFrameSize (${this.maxFrameSize} bytes) on stream ${streamId}`);
        const subject = this.streamMap.get(streamId);
        if (!subject) {
            return;
        }
        this.streamMap.delete(streamId);
        this.flows.delete(streamId);
        this.sendReset(streamId, RST_FRAME_SIZE_ERROR);
        subject.error(new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, 'response frame exceeds maxFrameSize'));
    }

    /** Sends RST_STREAM with `code` if the socket is open; returns whether it did. */
    private sendReset(streamId: number, code: number): boolean {
        if (!this.isSocketOpen()) {
            return false;
        }
        const payload = new Uint8Array(4);
        new DataView(payload.buffer).setUint32(0, code, false);
        this.socket!.send(encodeFrame(streamId, FrameFlags.RST_STREAM, payload));
        return true;
    }

    /** Delivers one DATA / TRAILERS / RST_STREAM frame to its stream's subject. */
    private dispatchToStream(frame: Frame, subject: Subject<Uint8Array>): void {
        if (frame.flags & (FrameFlags.TRAILERS | FrameFlags.RST_STREAM)) {
            // The stream is over. Forget it BEFORE completing the subject: the
            // completion runs the caller's teardown synchronously, and that
            // must not cancel a stream the server already ended.
            this.streamMap.delete(frame.streamId);
            this.flows.delete(frame.streamId);
        }
        if (frame.flags & FrameFlags.DATA) {
            this.creditReceived(frame.streamId, frame.payload.length);
            subject.next(frame.payload);
        }

        if (frame.flags & FrameFlags.TRAILERS) {
            // Parse grpc-status from trailers payload
            const trailersText = new TextDecoder().decode(frame.payload);
            const statusMatch = trailersText.match(/grpc-status:\s*(\d+)/);
            const messageMatch = trailersText.match(/grpc-message:\s*([^\n]+)/);

            const grpcStatus = statusMatch ? parseInt(statusMatch[1], 10) : 0;
            const grpcMessage = messageMatch ? messageMatch[1].trim() : '';

            if (grpcStatus === 0) {
                // Status OK - complete successfully
                subject.complete();
            } else {
                // Non-OK status - emit error
                const errorMsg = grpcMessage || `gRPC error with status code ${grpcStatus}`;
                subject.error(new GrpcError(grpcStatus as GrpcStatus, errorMsg));
            }
        }

        if (frame.flags & FrameFlags.RST_STREAM) {
            let status = GrpcStatus.CANCELLED;
            let message = 'Stream reset by server';

            if (frame.payload.length >= 4) {
                const view = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
                const code = view.getUint32(0, false); // Big Endian

                switch (code) {
                    case 0: // NO_ERROR
                        subject.complete();
                        return;
                    case 1: // PROTOCOL_ERROR
                        status = GrpcStatus.INTERNAL;
                        message = 'Protocol error';
                        break;
                    case 2: // INTERNAL_ERROR
                        status = GrpcStatus.INTERNAL;
                        message = 'Internal server error';
                        break;
                    case 3: // FLOW_CONTROL_ERROR
                        status = GrpcStatus.INTERNAL;
                        message = 'Flow control error';
                        break;
                    case 4: // STREAM_CLOSED
                        status = GrpcStatus.INTERNAL;
                        message = 'Stream closed';
                        break;
                    case 5: // FRAME_SIZE_ERROR
                        status = GrpcStatus.RESOURCE_EXHAUSTED;
                        message = 'Frame size error';
                        break;
                    case 6: // REFUSED_STREAM
                        status = GrpcStatus.UNAVAILABLE;
                        message = 'Stream refused';
                        break;
                    case 7: // CANCEL
                        status = GrpcStatus.CANCELLED;
                        message = 'Stream cancelled';
                        break;
                    case 8: // RESOURCE_EXHAUSTED
                        status = GrpcStatus.RESOURCE_EXHAUSTED;
                        message = 'Resource exhausted';
                        break;
                    case 9: // UNAVAILABLE
                        status = GrpcStatus.UNAVAILABLE;
                        message = 'Service unavailable';
                        break;
                    default:
                        message = `Stream reset with code ${code}`;
                }
            }

            subject.error(new GrpcError(status, message));
        }
    }

    /** Updates both the observable and the signal view of the connection state. */
    private setState(state: ConnectionState): void {
        this._connectionState.set(state);
        this._connectionState$.next(state);
    }

    /** Mirrors the failed-attempt counter into its signal. */
    private setAttempts(n: number): void {
        this.attempts = n;
        this._reconnectAttempt.set(n);
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimeoutId !== null) {
            clearTimeout(this.reconnectTimeoutId);
            this.reconnectTimeoutId = null;
        }
    }

    /**
     * Errors out all active (dispatched) streams when the connection ends.
     * Queued requests are not affected: they wait for the next socket.
     */
    private errorOutActiveStreams(status: GrpcStatus, message: string): void {
        // Snapshot and clear first: an error handler may well issue a new request.
        const subjects = [...this.streamMap.values()];
        this.streamMap.clear();
        this.flows.clear();
        for (const subject of subjects) {
            subject.error(new GrpcError(status, message));
        }
    }

    /**
     * Lets go of the current socket: its late events are ignored, its streams
     * fail with UNAVAILABLE, and it is closed. Queued requests stay queued.
     */
    private releaseSocket(code?: number, reason?: string): void {
        const socket = this.socket!;
        // First, so its close event (synchronous for a WebTransport session)
        // cannot touch the client's state, fall back to WebSocket, or clear a
        // socket a later attempt opens.
        this.socket = null;
        this.connected = false;
        this._transport.set(null);
        this.stopPingInterval();
        this.resetFlowControl();
        this.errorOutActiveStreams(GrpcStatus.UNAVAILABLE, 'Connection lost');
        if (code === undefined) {
            socket.close();
        } else {
            socket.close(code, reason);
        }
    }

    /**
     * Reports a connection failure that a retry cannot fix, and stops reconnecting.
     *
     * Used for subprotocol negotiation: a server that will not select the offered
     * subprotocol will not select it on the next attempt either, so scheduling a
     * reconnect would be a retry storm against a condition only a fresh `connect()`
     * (with a new credential) can change. The alternative — staying on a socket that
     * reports Connected and cannot do anything — is the harder failure to diagnose.
     *
     * Nothing new is invented here: it reports on exactly the channels every other
     * connection failure uses. Active streams get UNAVAILABLE, requests still queued
     * for a socket that will now never open are failed rather than left waiting, and
     * `connectionState$` goes Disconnected — never Reconnecting, because nothing is
     * scheduled.
     *
     * @param condition - a CONSTANT description of what went wrong. Never interpolate
     *                    the offered values or the server's selection into it: both
     *                    may carry a live credential.
     * @param socket - the socket of the failing attempt, or null if it was never
     *                 constructed.
     */
    private failConnectionFatally(condition: string, socket: RpcSocket | null): void {
        console.error(`[NgGoRpcClient] ${condition}; abandoning the connection and not reconnecting`);

        this.reconnectionEnabled = false;
        this.clearReconnectTimer();
        this.stopPingInterval();

        if (socket) {
            // Let go of the socket BEFORE close(): its close event then finds a
            // socket the client no longer owns, so it is only reported on
            // `closeEvents$` and cannot re-emit Disconnected or schedule a
            // reconnect after the failure was reported here.
            if (this.socket === socket) {
                this.socket = null;
            }
            this.resetFlowControl();
            socket.close(4001, 'subprotocol not selected');
        }
        this.connected = false;

        this.recordError('negotiation', null, condition);
        this.setState(ConnectionState.Disconnected);
        this.errorOutActiveStreams(GrpcStatus.UNAVAILABLE, 'Connection lost');
        this.rejectPendingRequests(GrpcStatus.UNAVAILABLE, condition);
    }

    /**
     * Schedules a reconnection attempt with exponential backoff
     */
    private scheduleReconnection(): void {
        // Calculate delay with exponential backoff: min(cap, base * 2^attempt)
        const delay = this.backoff(this.attempts);

        if (this.enableLogging) {
            console.log(`[NgGoRpcClient] Scheduling reconnection attempt ${this.attempts + 1} in ${delay}ms`);
        }

        this.setAttempts(this.attempts + 1);

        this.reconnectTimeoutId = setTimeout(() => {
            if (this.reconnectionEnabled && this.currentUrl) {
                if (this.enableLogging) {
                    console.log('[NgGoRpcClient] Attempting reconnection...');
                }
                this.attemptConnection();
            }
        }, delay);
    }

    /** Exponential backoff: min(cap, base * 2^n). */
    private backoff(n: number): number {
        return Math.min(this.maxReconnectDelay, this.baseReconnectDelay * Math.pow(2, n));
    }

    /**
     * Starts the keep-alive ping interval
     */
    private startPingInterval(): void {
        this.pingIntervalId = setInterval(() => {
            this.sendPing();
        }, this.pingInterval);
        if (this.enableLogging) {
            console.log('[NgGoRpcClient] Keep-alive ping interval started');
        }
    }

    /**
     * Stops the keep-alive ping interval
     */
    private stopPingInterval(): void {
        if (this.pingIntervalId) {
            clearInterval(this.pingIntervalId);
            this.pingIntervalId = null;
            if (this.enableLogging) {
                console.log('[NgGoRpcClient] Keep-alive ping interval stopped');
            }
        }
        // Also clear any pending PONG timeout
        if (this.pongTimeoutId !== null) {
            clearTimeout(this.pongTimeoutId);
            this.pongTimeoutId = null;
        }
    }

    /**
     * Sends a PING frame to the server and starts a watchdog timeout
     */
    private sendPing(): void {
        if (this.socket && this.connected) {
            const pingFrame = encodeFrame(this.pingStreamId, FrameFlags.PING, new Uint8Array(0));
            this.socket.send(pingFrame);
            if (this.enableLogging) {
                console.log('[NgGoRpcClient] Sent PING to server');
            }

            // Arm the watchdog unless it already runs for an earlier PING:
            // re-arming on every PING would never fire when pingInterval is
            // shorter than pongTimeout.
            if (this.pongTimeoutId !== null) {
                return;
            }
            this.pongTimeoutId = setTimeout(() => {
                this.pongTimeoutId = null;
                console.warn('[NgGoRpcClient] No PONG received within timeout, closing connection');
                if (this.socket) {
                    // Close with code 4000 to trigger reconnection
                    this.socket.close(4000, 'PONG timeout');
                }
            }, this.pongTimeout);
        }
    }

    /**
     * Sends a PONG frame in response to a server PING
     */
    private sendPong(): void {
        if (this.socket && this.connected) {
            const pongFrame = encodeFrame(this.pingStreamId, FrameFlags.PONG, new Uint8Array(0));
            this.socket.send(pongFrame);
            if (this.enableLogging) {
                console.log('[NgGoRpcClient] Sent PONG to server');
            }
        }
    }

    /**
     * Closes the connection and disables reconnection. Active calls fail with
     * UNAVAILABLE, and so do requests still queued for a socket that will now
     * never open. The state becomes `Disconnected` — except from `AuthFailed`,
     * which stays until `connect()` or `reconnect()`.
     */
    disconnect(): void {
        this.attemptGeneration++; // abandon an attempt still awaiting its subprotocols
        this.reconnectionEnabled = false; // Disable auto-reconnection
        this.stopPingInterval();
        this.clearReconnectTimer();

        // The state first: calls failing below must see a client that is not
        // going to reconnect (a resilient stream then stops).
        const state = this._connectionState$.value;
        if (state !== ConnectionState.Disconnected && state !== ConnectionState.AuthFailed) {
            this.setState(ConnectionState.Disconnected);
        }

        // Fail any still-queued (never-sent) requests — disconnect is terminal,
        // so they will never get an OPEN socket to flush onto. (reconnect() does
        // NOT do this: there the queue must survive and flush on the new socket.)
        this.rejectPendingRequests(GrpcStatus.UNAVAILABLE, 'Connection closed before request was sent');

        if (this.socket) {
            this.releaseSocket();
        }
    }

    /**
     * Returns whether the client is currently connected.
     */
    isConnected(): boolean {
        return this.connected;
    }

    /**
     * The subprotocol the server selected for the socket that is OPEN right now.
     *
     * `null` whenever there is no open socket — no connection yet, still shaking
     * hands, or disconnected. `''` when the handshake completed and the server
     * selected nothing, which is the normal, unchanged case for a client that
     * offered none.
     *
     * Deliberately gated on the connection being established: a socket in
     * CONNECTING also reports `protocol === ''`, and conflating "not negotiated
     * yet" with "negotiated nothing" would make the one value that carries
     * information unreadable.
     *
     * Exposed because the client is the only party that can observe the server's
     * selection: a caller offering a constant plus a credential must be able to
     * assert that what came back is the CONSTANT. A server echoing the credential
     * token back would be a disclosure, and this accessor is how a caller sees it.
     * The library itself enforces only the RFC rule (the selection is one of the
     * offered values); which of them is the credential is the caller's knowledge.
     */
    negotiatedSubprotocol(): string | null {
        return this.connected && this.socket ? this.socket.protocol : null;
    }

    /**
     * Sets the authentication token to be included in RPC headers.
     *
     * When called with `options.reconnect: true`, this will gracefully close the
     * current WebSocket connection and immediately reconnect, ensuring subsequent
     * requests use the new token. This is useful for token refresh flows (e.g.,
     * Auth0 token rotation) where the server validates the token per-connection.
     *
     * @param token - The authentication token (e.g., JWT bearer token), or null to clear
     * @param options - Optional settings. `reconnect: true` triggers a graceful reconnect.
     */
    setAuthToken(token: string | null, options?: { reconnect?: boolean }): void {
        if (token !== null) {
            assertHeaderSafe('auth token', token);
        }
        const tokenChanged = this.authToken !== token;
        this.authToken = token;

        if (options?.reconnect && tokenChanged && this.connected) {
            this.reconnect();
        }
    }

    /**
     * Gracefully closes the current WebSocket connection and immediately reconnects.
     *
     * Unlike `disconnect()`, this preserves the reconnection-enabled state and the
     * current URL. Active streams will receive an UNAVAILABLE error and must be retried
     * by the caller. The reconnection bypasses the exponential backoff since it is
     * an intentional reconnect, not a failure.
     *
     * Common use cases:
     * - Token refresh: call `setAuthToken(newToken, { reconnect: true })` instead
     * - Force re-authentication after permissions change
     * - Reset stream state after a known server-side deployment
     */
    reconnect(): void {
        if (!this.currentUrl) {
            return;
        }

        if (this.enableLogging) {
            console.log('[NgGoRpcClient] Initiating graceful reconnect...');
        }

        this.clearReconnectTimer();
        // Intentional, not a failure: no backoff, and a fresh start after an
        // auth failure.
        this.setAttempts(0);
        this._lastError.set(null);
        this.setState(ConnectionState.Reconnecting);

        if (this.socket) {
            // Let go of the socket first: its close event is then only reported
            // on `closeEvents$` and cannot schedule a second reconnect. Active
            // streams fail with UNAVAILABLE so callers know to retry.
            this.releaseSocket(1000, 'Reconnecting with new credentials');
        }

        this.attemptConnection();
    }

    /**
     * Creates an RPC transport that can be used with ts-proto generated clients.
     */
    createTransport(): WebSocketRpcTransport {
        return new WebSocketRpcTransport(this);
    }

    /**
     * Sends a unary or server-streaming RPC: HEADERS, then one `DATA | EOS`
     * frame (PROTOCOL.md 6.1, 6.2).
     *
     * Cold: the call is issued when the result is subscribed, and cancelled
     * (RST_STREAM CANCEL) when it is unsubscribed before the server ended it.
     * Issued while the socket is not open, it is queued and sent, in order, once
     * it opens. Invalid metadata fails the call with INVALID_ARGUMENT.
     *
     * @param service - The service name (e.g., 'mypackage.Greeter')
     * @param method - The method name (e.g., 'SayHello')
     * @param data - The serialized Protobuf request data
     * @param metadata - Optional metadata headers to send with the request (e.g., x-request-id, custom headers)
     * @param options - `kind` (default 'unary') as reported to interceptors
     * @returns An Observable that emits the response data
     */
    request(
        service: string,
        method: string,
        data: Uint8Array,
        metadata?: Record<string, string>,
        options?: RpcCallOptions
    ): Observable<Uint8Array> {
        return this.call(service, method, of(data), metadata, options?.kind ?? 'unary', options?.attempt);
    }

    /**
     * Sends a CLIENT-STREAMING RPC whose messages are all known up front:
     * HEADERS, then one DATA frame per message, of which only the LAST carries
     * EOS (PROTOCOL.md 6.3). An empty list sends HEADERS and a bare EOS frame.
     *
     * Every frame is queued as one unit, so a call issued while the socket is
     * still connecting goes out exactly once, in order, when it opens. For
     * messages produced over time, use `requestStream()`.
     */
    requestClientStream(
        service: string,
        method: string,
        messages: readonly Uint8Array[],
        metadata?: Record<string, string>
    ): Observable<Uint8Array> {
        return this.call(service, method, from(messages), metadata, 'client_streaming');
    }

    /**
     * Sends a client-streaming or bidirectional RPC whose request messages come
     * from an Observable.
     *
     * - Subscribing sends HEADERS (queued in call order while the socket is not
     *   open) and subscribes `requests`.
     * - Each emission is sent as a DATA frame, paced by the server's per-stream
     *   window (PROTOCOL.md 7.2). Emissions before the call reaches the socket
     *   are buffered, in order.
     * - Completion of `requests` half-closes the call: with a bare EOS frame
     *   (flags exactly EOS, empty payload), or with `DATA | EOS` on the last
     *   message when `requests` completes synchronously.
     * - An error in `requests` cancels the call (RST_STREAM CANCEL) and errors
     *   the result with that error.
     * - Unsubscribing the result cancels the call and unsubscribes `requests`;
     *   so does the end of the call (server status, connection loss with
     *   UNAVAILABLE, authentication failure).
     *
     * @param options - `kind` (default 'bidi_streaming') as reported to interceptors
     */
    requestStream(
        service: string,
        method: string,
        requests: Observable<Uint8Array>,
        metadata?: Record<string, string>,
        options?: RpcCallOptions
    ): Observable<Uint8Array> {
        return this.call(service, method, requests, metadata, options?.kind ?? 'bidi_streaming', options?.attempt);
    }

    /**
     * A server-streaming call that survives reconnects: after a retryable error
     * (`options.retryOn`, default UNAVAILABLE — what every call gets when the
     * connection drops) it is re-issued with a fresh request from
     * `requestFactory`, as long as the client is going to reconnect
     * (`Connecting`, `Reconnecting`, `Connected`). A re-issue during an outage
     * is queued and sent once the connection is back. It stops, with the error,
     * after `disconnect()`, in `AuthFailed`, or on any other status; it
     * completes when the server completes it. Unsubscribing cancels it.
     *
     * Resume where the stream left off by building the request from what the
     * app has already seen:
     *
     * ```ts
     * let lastSeenSeq = 0;
     * client.resilientStream('feed.Feed', 'Watch',
     *   () => WatchRequest.encode({ lastSeenSeq }).finish())
     *   .pipe(map((bytes) => Event.decode(bytes)))
     *   .subscribe((event) => { lastSeenSeq = event.seq; apply(event); });
     * ```
     *
     * A re-issue after a stream-level failure on a live connection (the server
     * itself answered UNAVAILABLE) backs off like reconnects do; the first
     * re-issue after a message was received is immediate.
     */
    resilientStream(
        service: string,
        method: string,
        requestFactory: (ctx: ResilientStreamContext) => Uint8Array,
        options?: ResilientStreamOptions
    ): Observable<Uint8Array> {
        return resilientStream(this, service, method, requestFactory, options, (failures) => this.backoff(failures - 1));
    }

    /** Runs one call through the interceptors, per subscription. */
    private call(
        service: string,
        method: string,
        requests: Observable<Uint8Array>,
        metadata: Record<string, string> | undefined,
        kind: RpcCallKind,
        attempt = 0
    ): Observable<Uint8Array> {
        return defer(() => this.invoke({
            service,
            method,
            path: `/${service}/${method}`,
            kind,
            attempt,
            metadata: {...metadata},
            requests,
        }));
    }

    /**
     * The end of the interceptor chain: one stream on the wire.
     *
     * Messages that `requests` emits while it is being subscribed are collected
     * first, so a synchronous source (a unary request, an array) goes out as one
     * unit with EOS on its last DATA frame. Only then is the call queued or
     * dispatched; the stream ID is assigned at dispatch.
     */
    private startCall(info: RpcCallInfo): Observable<Uint8Array> {
        return new Observable<Uint8Array>((observer) => {
            assertCallTarget(info);
            const metadata = Object.entries(info.metadata);
            for (const [key, value] of metadata) {
                assertMetadataKey(key);
                assertHeaderSafe(`metadata "${key}"`, value);
            }
            const refusal = this.refusal();
            if (refusal) {
                throw refusal;
            }
            const pending: PendingRequest = {
                state: 'collecting',
                streamId: 0,
                subject: new Subject<Uint8Array>(),
                methodPath: info.path,
                metadata,
                messages: [],
                halfClosed: false,
                held: null,
                eosHeld: false,
            };
            const responses = pending.subject.subscribe(observer);
            const requests = info.requests.subscribe({
                next: (message) => this.sendMessage(pending, message),
                complete: () => this.halfClose(pending),
                // Fails the result; its teardown cancels the stream.
                error: (err: unknown) => pending.subject.error(err),
            });
            // Not if the call already failed while its requests were collected
            // (a failing or oversized request).
            if (!observer.closed) {
                pending.state = 'queued';
                this.enqueue(pending);
            }
            return () => {
                requests.unsubscribe();
                responses.unsubscribe();
                this.endCall(pending);
            };
        });
    }

    /**
     * Why a call issued now fails at once, or null if it can be sent or
     * queued. A call queues while a connection is coming (`Connecting`,
     * `Reconnecting`), and before the first `connect()`; it fails fast when no
     * connection is coming: in `AuthFailed` with the auth status, and in
     * `Disconnected` after a connection was given up (`disconnect()`, a loss
     * with reconnection disabled, an abandoned negotiation) with UNAVAILABLE.
     */
    private refusal(): GrpcError | null {
        if (this.server) {
            return new GrpcError(GrpcStatus.UNAVAILABLE, 'Not available during server rendering');
        }
        const state = this._connectionState$.value;
        if (state === ConnectionState.AuthFailed) {
            return new GrpcError(this.authFailureStatus, 'Authentication failed');
        }
        if (state === ConnectionState.Disconnected && this.currentUrl !== null) {
            return new GrpcError(GrpcStatus.UNAVAILABLE, 'Not connected');
        }
        return null;
    }

    /** Sends a call now if nothing is ahead of it, or queues it. */
    private enqueue(pending: PendingRequest): void {
        // Transport reliability: gate on the LIVE `socket.readyState`,
        // NEVER the lagging `this.connected` flag. `connected` is only flipped to
        // false in the asynchronous `onclose` handler, so there is a real window in
        // which the socket has already moved to CLOSING/CLOSED (server close, pong
        // timeout, network drop) — or is still CONNECTING during a reconnect — while
        // `connected` / `connectionState$` still report Connected. Calling
        // `socket.send()` in that window throws a synchronous DOMException. Instead,
        // buffer the request and flush it the instant the socket reaches OPEN —
        // including after a reconnect.
        // Stream IDs must reach the server in increasing order (PROTOCOL.md
        // §4.2), so a new request never overtakes queued ones — e.g. one
        // issued by a `Connected` subscriber before the queue is flushed.
        if (this.isSocketOpen() && this.pendingRequests.length === 0 && !this.flushing) {
            this.dispatchRequest(pending);
        } else {
            this.pendingRequests.push(pending);
            if (this.enableLogging) {
                console.log(`[NgGoRpcClient] Socket not OPEN — queued a call (${this.pendingRequests.length} pending)`);
            }
        }
    }

    /**
     * One request message: buffered until dispatch, then a DATA frame. Until
     * the server's settings arrive, a live call holds back its latest message,
     * so that a half-close can still put EOS on it (`DATA | EOS`).
     */
    private sendMessage(pending: PendingRequest, message: Uint8Array): void {
        if (message.length > this.maxFrameSize) {
            pending.subject.error(new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED,
                `request message of ${message.length} bytes exceeds maxFrameSize (${this.maxFrameSize})`));
            return;
        }
        if (pending.state === 'collecting' || pending.state === 'queued') {
            pending.messages.push(message);
        } else if (this.settingsReceived) {
            this.sendLive(pending, encodeFrame(pending.streamId, FrameFlags.DATA, message), true);
        } else {
            const previous = pending.held;
            pending.held = message;
            this.holding.add(pending);
            if (previous) {
                this.sendLive(pending, encodeFrame(pending.streamId, FrameFlags.DATA, previous), true);
            }
        }
    }

    /**
     * The request messages are complete: half-close the call — with a bare EOS
     * once the server's settings show it accepts one, before that with
     * `DATA | EOS` on the held-back last message. A call that sent no message
     * at all waits for the settings (PROTOCOL.md 7.1).
     */
    private halfClose(pending: PendingRequest): void {
        if (pending.state === 'collecting' || pending.state === 'queued') {
            pending.halfClosed = true;
        } else if (pending.held) {
            const message = pending.held;
            pending.held = null;
            this.holding.delete(pending);
            this.sendLive(pending, encodeFrame(pending.streamId, FrameFlags.DATA | FrameFlags.EOS, message), true);
        } else if (this.settingsReceived) {
            this.sendLive(pending, encodeEndOfStream(pending.streamId), false);
        } else {
            pending.eosHeld = true;
            this.holding.add(pending);
        }
    }

    /** The settings arrived: what live calls held back goes out (PROTOCOL.md 7.1). */
    private releaseHeld(): void {
        const holding = [...this.holding];
        this.holding.clear();
        for (const pending of holding) {
            const message = pending.held;
            pending.held = null;
            if (message) {
                this.sendLive(pending, encodeFrame(pending.streamId, FrameFlags.DATA, message), true);
            }
            if (pending.eosHeld) {
                pending.eosHeld = false;
                this.sendLive(pending, encodeEndOfStream(pending.streamId), false);
            }
        }
    }

    /** Writes a frame of a dispatched call that is still running. */
    private sendLive(pending: PendingRequest, frame: Uint8Array<ArrayBuffer>, charged: boolean): void {
        // Stream IDs restart per socket: only the call that owns the ID now.
        if (this.streamMap.get(pending.streamId) !== pending.subject || !this.isSocketOpen()) {
            return; // ended, or the socket is going down and onclose will fail it
        }
        try {
            this.writeStreamFrame(pending.streamId, frame, charged);
        } catch (err) {
            console.warn(`[NgGoRpcClient] send() failed for stream ${pending.streamId}; failing the call`, err);
            pending.subject.error(new GrpcError(GrpcStatus.UNAVAILABLE, 'connection closed mid-request'));
        }
    }

    /**
     * Sends a frame of a dispatched stream, or queues it behind earlier frames
     * that wait for the server's credit. A DATA frame (`charged`) costs its
     * whole size, header included (PROTOCOL.md §7.2); other frames cost nothing
     * but keep their place in line, so EOS never overtakes DATA.
     */
    private writeStreamFrame(streamId: number, frame: Uint8Array<ArrayBuffer>, charged: boolean): void {
        const send = this.flows.get(streamId)?.send;
        if (send) {
            const charge = charged ? Math.min(frame.length, send.max) : 0;
            if (send.queue.length > 0 || charge > send.avail) {
                send.queue.push({frame, charge});
                return;
            }
            send.avail -= charge;
        }
        this.socket!.send(frame);
    }

    /** Teardown of a call: cancels it on the wire if it is still running there. */
    private endCall(pending: PendingRequest): void {
        const state = pending.state;
        pending.state = 'closed';
        pending.messages = [];
        pending.held = null;
        this.holding.delete(pending);
        if (state === 'queued') {
            // Cancelled before it was sent.
            const idx = this.pendingRequests.indexOf(pending);
            if (idx !== -1) {
                this.pendingRequests.splice(idx, 1);
            }
            return;
        }
        // Still in the map = dispatched and not finished: the server has a live
        // stream to cancel. Otherwise nothing to tell it.
        const streamId = pending.streamId;
        if (state !== 'live' || this.streamMap.get(streamId) !== pending.subject) {
            return;
        }
        this.streamMap.delete(streamId);
        this.flows.delete(streamId);
        if (this.sendReset(streamId, RST_CANCEL) && this.enableLogging) {
            console.log(`[NgGoRpcClient] Sent RST_STREAM (CANCEL) for stream ${streamId}`);
        }
    }

    /**
     * Returns true only when there is a socket AND it is in the OPEN readyState.
     * This is the single source of truth for "can we send right now?" — it reads
     * the live browser socket state rather than the lagging `connected` flag.
     */
    private isSocketOpen(): boolean {
        return this.socket !== null && this.socket.readyState === WebSocketState.OPEN;
    }

    /** The HEADERS block, with the auth token current at dispatch. */
    private headersPayload(pending: PendingRequest): Uint8Array {
        let headersText = `path: ${pending.methodPath}`;
        if (this.authToken) {
            headersText += `\nauthorization: Bearer ${this.authToken}`;
        }
        for (const [key, value] of pending.metadata) {
            headersText += `\n${key}: ${value}`;
        }
        return new TextEncoder().encode(headersText);
    }

    /**
     * Assigns the call its stream ID, writes its HEADERS and buffered frames
     * onto the open socket, and registers it for response routing. Registration
     * happens here (at send time) so a request that is still QUEUED is never
     * errored by `errorOutActiveStreams()` on an earlier close — it survives to
     * flush onto the next connection.
     */
    private dispatchRequest(pending: PendingRequest): void {
        if (this.nextStreamId > MAX_STREAM_ID) {
            // PROTOCOL.md: stream IDs MUST NOT be reused on a connection. A new
            // connection starts over at 1.
            console.error('[NgGoRpcClient] Stream ID exhaustion');
            this.socket!.close(4000, 'Stream ID exhaustion');
            pending.subject.error(new GrpcError(GrpcStatus.UNAVAILABLE, 'Stream ID exhaustion'));
            return;
        }
        const streamId = this.nextStreamId;
        this.nextStreamId += 2; // client streams are odd
        const messages = pending.messages;
        pending.messages = [];
        pending.streamId = streamId;
        pending.state = 'live';
        this.streamMap.set(streamId, pending.subject);
        this.flows.set(streamId, {
            grant: this.helloSent,
            ungranted: 0,
            send: this.peerWindow > 0 ? {avail: this.peerWindow, max: this.peerWindow, queue: []} : null,
        });

        try {
            this.socket!.send(encodeFrame(streamId, FrameFlags.HEADERS, this.headersPayload(pending)));
        } catch (err) {
            // The socket flipped out of OPEN between the readyState check and the
            // synchronous send (an extremely narrow race). Nothing reached the
            // wire, so re-queue and let the next onopen flush it, exactly like a
            // request issued while the socket was not yet OPEN.
            this.streamMap.delete(streamId);
            this.flows.delete(streamId);
            pending.state = 'queued';
            pending.messages = messages;
            this.pendingRequests.push(pending);
            console.warn(`[NgGoRpcClient] send() failed for stream ${streamId} before any frame left; re-queued`, err);
            return;
        }
        if (this.enableLogging) {
            console.log(`[NgGoRpcClient] Sending HEADERS for stream ${streamId}: ${truncateForLog(pending.methodPath)}`);
        }
        try {
            // EOS goes on the LAST message when the requests already ended: for a
            // unary call that is its single frame, for a client stream the
            // half-close the server waits for. With no message, a bare EOS —
            // only once the settings show the server accepts one. Before the
            // settings, a call still running holds back its last message.
            let last = messages.length - 1;
            if (!pending.halfClosed && !this.settingsReceived && last >= 0) {
                pending.held = messages[last];
                this.holding.add(pending);
                last--;
            }
            for (let i = 0; i <= last; i++) {
                const flags = pending.halfClosed && i === last ? FrameFlags.DATA | FrameFlags.EOS : FrameFlags.DATA;
                this.writeStreamFrame(streamId, encodeFrame(streamId, flags, messages[i]), true);
            }
            if (pending.halfClosed && messages.length === 0) {
                if (this.settingsReceived) {
                    this.writeStreamFrame(streamId, encodeEndOfStream(streamId), false);
                } else {
                    pending.eosHeld = true;
                    this.holding.add(pending);
                }
            }
            if (this.enableLogging) {
                const bytes = messages.reduce((total, message) => total + message.length, 0);
                console.log(`[NgGoRpcClient] Sending ${messages.length} DATA frame(s) for stream ${streamId}, total size: ${bytes} bytes`);
            }
        } catch (err) {
            // PART of the stream is already on the wire. Re-queueing would resend
            // HEADERS on a stream ID the server has already opened, which
            // PROTOCOL.md forbids, and for a client-streaming call would also
            // duplicate the DATA frames that did get through — a silently
            // corrupted upload rather than a failed one. Fail the call honestly
            // instead; the caller can retry.
            console.warn(`[NgGoRpcClient] send() failed for stream ${streamId} after HEADERS; failing the call`, err);
            pending.subject.error(new GrpcError(GrpcStatus.UNAVAILABLE, 'connection closed mid-request'));
        }
    }

    /** Clears all per-socket flow-control state. */
    private resetFlowControl(): void {
        this.flows.clear();
        this.holding.clear();
        this.helloSent = false;
        this.settingsReceived = false;
        this.peerWindow = 0;
        if (this.grantTimer !== null) {
            clearTimeout(this.grantTimer);
            this.grantTimer = null;
        }
    }

    /**
     * Sends the hello (PROTOCOL.md 7.1): our per-stream window, which opts into
     * flow control, or an empty hello when `streamWindowSize` is 0. A server
     * that predates protocol 1.2 ignores the frame; a 1.2 server answers with
     * its settings (see onSettings), which also allow the bare EOS and carry
     * its WebTransport endpoint.
     */
    private sendHello(): void {
        if (!this.isSocketOpen()) {
            return;
        }
        const hello = new TextEncoder().encode(this.streamWindow > 0 ? `${WINDOW_KEY}: ${this.streamWindow}` : '');
        try {
            this.socket!.send(encodeFrame(0, FrameFlags.HEADERS, hello));
        } catch {
            // The socket left OPEN in the meantime; its close event follows.
            return;
        }
        // Received data is credited only when a window was announced.
        this.helloSent = this.streamWindow > 0;
    }

    /** The server's answer to the hello: its window and alternative transports. */
    private onSettings(payload: Uint8Array, via: TransportKind): void {
        if (this.settingsReceived) {
            return; // the server answers only the first hello
        }
        this.settingsReceived = true;
        const settings = new Map<string, string>();
        for (const line of new TextDecoder().decode(payload).split('\n')) {
            const idx = line.indexOf(':');
            if (idx > 0) {
                settings.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
            }
        }
        const window = Number(settings.get(WINDOW_KEY));
        if (Number.isInteger(window) && window >= 1 && window <= MAX_WINDOW) {
            // Applies to streams dispatched from now on; earlier ones stay
            // unpaced, which the server accepts.
            this.peerWindow = window;
        }
        if (via === 'websocket') {
            this.rememberWebTransport(settings.get(WT_URL_KEY), settings.get(WT_HASH_KEY));
        }
        this.releaseHeld();
    }

    /** Applies server credit and sends what it unblocks. */
    private onWindowUpdate(frame: Frame): void {
        const flow = this.flows.get(frame.streamId);
        if (!flow?.send || frame.payload.length !== 4) {
            return;
        }
        const inc = new DataView(frame.payload.buffer, frame.payload.byteOffset, 4).getUint32(0, false);
        if (inc < 1 || inc > MAX_WINDOW) {
            return;
        }
        const send = flow.send;
        send.avail = Math.min(send.avail + inc, send.max);
        while (send.queue.length > 0 && send.queue[0].charge <= send.avail && this.isSocketOpen()) {
            const next = send.queue.shift()!;
            send.avail -= next.charge;
            this.socket!.send(next.frame);
        }
    }

    /**
     * Records received bytes for credit. Credit goes back once half the window
     * is consumed, and otherwise at the end of the current task: the browser
     * delivers every frame straight to its subscriber, so nothing is ever
     * waiting to be read, and the server must never wait on a batch.
     */
    private creditReceived(streamId: number, length: number): void {
        const flow = this.flows.get(streamId);
        if (!flow?.grant) {
            return;
        }
        flow.ungranted += Math.min(length + 9, this.streamWindow);
        if (flow.ungranted >= this.streamWindow / 2) {
            this.sendGrant(streamId, flow);
        } else if (this.grantTimer === null) {
            this.grantTimer = setTimeout(() => {
                this.grantTimer = null;
                for (const [id, f] of this.flows) {
                    this.sendGrant(id, f);
                }
            }, 0);
        }
    }

    private sendGrant(streamId: number, flow: StreamFlow): void {
        if (flow.ungranted <= 0 || !this.isSocketOpen()) {
            return;
        }
        const payload = new Uint8Array(4);
        new DataView(payload.buffer).setUint32(0, flow.ungranted, false);
        flow.ungranted = 0;
        this.socket!.send(encodeFrame(streamId, FrameFlags.WINDOW_UPDATE, payload));
    }

    /** The advertised WebTransport endpoint, if this attempt should use it. */
    private usableWebTransport(): WebTransportEndpoint | null {
        if (!this.webTransportEnabled || typeof WebTransport === 'undefined') {
            return null;
        }
        const endpoint = this.loadWebTransport();
        if (!endpoint) {
            return null;
        }
        const now = Date.now();
        // The in-memory record holds even when storage refuses the write.
        const failedHere = this.webTransportFailedUntil.get(this.webTransportFailureKey(endpoint)) ?? 0;
        if ((endpoint.failedUntil ?? 0) > now || failedHere > now) {
            return null;
        }
        return endpoint;
    }

    private webTransportKey(): string {
        return `nggorpc.webtransport:${this.currentUrl}`;
    }

    private loadWebTransport(): WebTransportEndpoint | null {
        try {
            const raw = localStorage.getItem(this.webTransportKey());
            return raw ? JSON.parse(raw) as WebTransportEndpoint : null;
        } catch {
            return null;
        }
    }

    private saveWebTransport(endpoint: WebTransportEndpoint | null): void {
        try {
            if (endpoint) {
                localStorage.setItem(this.webTransportKey(), JSON.stringify(endpoint));
            } else {
                localStorage.removeItem(this.webTransportKey());
            }
        } catch {
            // Storage unavailable (private mode, blocked): WebTransport is then
            // only skipped, never required.
        }
    }

    /** Stores (or forgets) what the server advertised over WebSocket. */
    private rememberWebTransport(url: string | undefined, certHash: string | undefined): void {
        if (!this.webTransportEnabled) {
            return;
        }
        if (!url || !/^https:\/\//.test(url)) {
            this.saveWebTransport(null);
            return;
        }
        const known = this.loadWebTransport();
        const same = known?.url === url && known?.certHash === certHash;
        // A new endpoint or certificate deserves a fresh try.
        this.saveWebTransport({url, certHash, failedUntil: same ? known?.failedUntil : undefined});
    }

    private markWebTransportFailed(endpoint: WebTransportEndpoint): void {
        const failedUntil = Date.now() + WT_FAILURE_COOLDOWN;
        this.webTransportFailedUntil.set(this.webTransportFailureKey(endpoint), failedUntil);
        this.saveWebTransport({...endpoint, failedUntil});
    }

    /** A new endpoint or certificate is a different key, so it gets a fresh try. */
    private webTransportFailureKey(endpoint: WebTransportEndpoint): string {
        return `${endpoint.url}|${endpoint.certHash ?? ''}`;
    }

    /**
     * Flushes all queued requests onto the socket. Called from `onopen` (initial
     * connect AND every reconnect), so a request issued at any point during a
     * connect/reconnect window is sent exactly once, in issue order, the moment
     * the socket is genuinely OPEN.
     */
    private flushPendingRequests(again = true): void {
        if (!this.isSocketOpen() || this.pendingRequests.length === 0) {
            return;
        }
        // Swap out the queue first so a synchronous re-queue (see dispatchRequest's
        // catch) lands in the new array and is retried on the next open, not now.
        const queued = this.pendingRequests;
        this.pendingRequests = [];
        if (this.enableLogging) {
            console.log(`[NgGoRpcClient] Flushing ${queued.length} queued request(s)`);
        }
        this.flushing = true;
        try {
            for (const pending of queued) {
                this.dispatchRequest(pending);
            }
        } finally {
            this.flushing = false;
        }
        // Requests issued during the flush queued behind it; one more pass
        // sends them (bounded, in case a send failed and re-queued).
        if (again && this.pendingRequests.length > 0 && this.isSocketOpen()) {
            this.flushPendingRequests(false);
        }
    }

    /**
     * Errors out every still-queued (never-sent) request. Used when no socket
     * will open to flush them: `disconnect()`, an authentication failure, an
     * abandoned connection.
     */
    private rejectPendingRequests(status: GrpcStatus, reason: string): void {
        if (this.pendingRequests.length === 0) {
            return;
        }
        const queued = this.pendingRequests;
        this.pendingRequests = [];
        for (const pending of queued) {
            pending.subject.error(new GrpcError(status, reason));
        }
    }
}

/** The largest stream ID (PROTOCOL.md 4.2). */
const MAX_STREAM_ID = 0xFFFFFFFF;
/** RST_STREAM error codes (PROTOCOL.md 5.1). */
const RST_FRAME_SIZE_ERROR = 5;
const RST_CANCEL = 7;

/**
 * One call, from subscription to teardown.
 *
 * - `collecting`: `requests` is being subscribed; its synchronous messages are
 *   collected so they go out as one unit.
 * - `queued`: waiting for an open socket (in `pendingRequests`); messages
 *   arriving now are buffered, in order.
 * - `live`: dispatched with `streamId`; messages go straight to the socket.
 * - `closed`: ended or cancelled.
 */
interface PendingRequest {
    state: 'collecting' | 'queued' | 'live' | 'closed';
    /** Assigned at dispatch; 0 before. */
    streamId: number;
    subject: Subject<Uint8Array>;
    methodPath: string;
    /** Validated metadata entries. */
    metadata: [string, string][];
    /** Request messages not sent yet. */
    messages: Uint8Array[];
    /** The request messages are complete (EOS is due after `messages`). */
    halfClosed: boolean;
    /** A live call's latest message, held back until the settings arrive. */
    held: Uint8Array | null;
    /** A live call's bare EOS, held back until the settings arrive. */
    eosHeld: boolean;
}

/**
 * Helper function to truncate strings for logging
 * If string is longer than 20 characters, returns first 20 chars plus size info
 */
function truncateForLog(s: string): string {
    if (s.length <= 20) {
        return s;
    }
    return `${s.substring(0, 20)}... (size: ${s.length})`;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
    return typeof (value as PromiseLike<T> | null)?.then === 'function';
}

/** Also recognises an AuthenticationError from another copy of the library. */
function isAuthenticationError(err: unknown): err is AuthenticationError {
    return err instanceof AuthenticationError || (err instanceof Error && err.name === 'AuthenticationError');
}

/**
 * The status an AuthenticationError fails calls with: its `status` when that
 * is PERMISSION_DENIED, otherwise UNAUTHENTICATED — a look-alike error (same
 * `name`, from another copy of the library or hand-made) may carry anything.
 */
function authStatus(err: AuthenticationError): GrpcStatus {
    return (err as { status?: unknown }).status === GrpcStatus.PERMISSION_DENIED
        ? GrpcStatus.PERMISSION_DENIED
        : GrpcStatus.UNAUTHENTICATED;
}

/** A service or method name: letters, digits, `_`, `.` and `-`. */
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
/** The call path as it goes into HEADERS: `/<service>/<method>`. */
const PATH_PATTERN = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Refuses a service, method or path (an interceptor may have changed it) that
 * is not a plain name: anything else could add lines to the HEADERS block or
 * address a different route than the caller sees.
 */
function assertCallTarget(info: RpcCallInfo): void {
    if (typeof info.service !== 'string' || !NAME_PATTERN.test(info.service)) {
        throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'invalid service name');
    }
    if (typeof info.method !== 'string' || !NAME_PATTERN.test(info.method)) {
        throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'invalid method name');
    }
    if (typeof info.path !== 'string' || !PATH_PATTERN.test(info.path)) {
        throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'invalid call path');
    }
}

/** A numeric option, or its default; refuses NaN, infinities and values below `min`. */
function numberOption(name: string, value: number | undefined, fallback: number, min: number): number {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
        throw new RangeError(`NgGoRpcConfig.${name} must be a finite number >= ${min}, got ${String(value)}`);
    }
    return value;
}

/**
 * HEADERS is a newline-separated `key: value` block. A CR or LF inside a value
 * would start a new header line — including a second `path:` that re-routes the
 * call — so such values are refused rather than escaped.
 */
function assertHeaderSafe(what: string, value: string): void {
    if (/[\r\n]/.test(value)) {
        throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, `${what} must not contain CR or LF`);
    }
}

/** gRPC metadata keys: token characters only, and never the reserved `path`. */
function assertMetadataKey(key: string): void {
    if (!/^[0-9A-Za-z_.-]+$/.test(key) || key.toLowerCase() === 'path') {
        throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, `invalid metadata key "${key}"`);
    }
}
