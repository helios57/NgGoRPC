import {Signal} from '@angular/core';
import {Observable} from 'rxjs';
import {GrpcStatus} from './errors';

/**
 * The state of a client's connection.
 *
 * - `Connecting`: the first attempt after `connect()` (including a ticket fetch
 *   by the `subprotocols` callback).
 * - `Connected`: the socket is open; calls are sent immediately.
 * - `Reconnecting`: the connection was lost (or `reconnect()` was called) and
 *   another attempt is scheduled or under way. Calls issued now are queued and
 *   sent once it opens.
 * - `Disconnected`: not connected and not trying to be — before `connect()`,
 *   after `disconnect()`, or after a loss with reconnection disabled.
 * - `AuthFailed`: the server refused the credential (a close code from
 *   `nonRetryableCloseCodes`, or the `subprotocols` callback threw an
 *   `AuthenticationError`). Nothing is retried until `connect()` or
 *   `reconnect()` is called again, typically after a fresh login.
 */
export enum ConnectionState {
    Connecting = 'connecting',
    Connected = 'connected',
    Reconnecting = 'reconnecting',
    Disconnected = 'disconnected',
    AuthFailed = 'auth_failed',
}

/**
 * Why a connection ended or failed.
 *
 * - `closed`: the socket closed (or never opened) and the client will retry if
 *   reconnection is enabled. `code` is the close code (1006 = dropped without a
 *   close frame; a refused WebSocket handshake also reports 1006).
 * - `auth`: the server refused the credential; the client is `AuthFailed`.
 * - `subprotocols`: the `subprotocols` callback threw or rejected with
 *   something other than an `AuthenticationError` (retried with backoff).
 * - `negotiation`: the server selected a subprotocol that was not offered; the
 *   connection was abandoned.
 */
export type ConnectionErrorKind = 'closed' | 'auth' | 'subprotocols' | 'negotiation';

/**
 * A connection-level error, as exposed by `lastError` and `authFailure$`.
 * It never contains credential values: no offered subprotocols, no ticket, no
 * token, and not the message of an error thrown by the `subprotocols` callback.
 */
export interface ConnectionError {
    readonly kind: ConnectionErrorKind;
    /** The close code, when the error is a socket close; otherwise null. */
    readonly code: number | null;
    /** The server's close reason, or a constant description. */
    readonly reason: string;
    /** For `auth`: the status active calls and queued requests failed with. */
    readonly status?: GrpcStatus;
    /** `Date.now()` when the error was recorded. */
    readonly timestamp: number;
}

/** The shape of an RPC, as far as the caller told the client. */
export type RpcCallKind = 'unary' | 'server_streaming' | 'client_streaming' | 'bidi_streaming';

/** Per-call options of the raw (untyped) call API. */
export interface RpcCallOptions {
    /**
     * The kind reported to interceptors. The raw API cannot tell a unary call
     * from a server-streaming one (or client-streaming from bidi); the typed
     * `WebSocketRpcTransport` passes the method descriptor's kind.
     */
    kind?: RpcCallKind;
    /** Re-issue number reported to interceptors (set by `resilientStream`). */
    attempt?: number;
}

/**
 * What an interceptor sees of a call. Interceptors run once per subscription,
 * before any frame is sent, and may change `metadata` (in place, or by passing
 * a modified copy of the info to `next`) and replace `requests` (e.g. with a
 * `tap` to count them).
 *
 * `metadata` and the `requests` payloads may contain credentials and personal
 * data: an interceptor that logs must log keys and sizes only.
 */
export interface RpcCallInfo {
    readonly service: string;
    readonly method: string;
    /** `/<service>/<method>`. */
    readonly path: string;
    readonly kind: RpcCallKind;
    /** 0, or the re-issue number of a `resilientStream`. */
    readonly attempt: number;
    /** A per-call copy of the caller's metadata. */
    metadata: Record<string, string>;
    /**
     * The request messages, serialised. A unary or server-streaming call emits
     * one message and completes synchronously.
     */
    requests: Observable<Uint8Array>;
}

/** Continues the chain: the next interceptor, or the client itself. */
export type RpcNext = (info: RpcCallInfo) => Observable<Uint8Array>;

/**
 * Wraps every call: unary, server streaming, client streaming, bidi, and each
 * re-issue of a resilient stream. Returns the call's response messages, which
 * is normally `next(info)` with operators applied.
 */
export type RpcInterceptor = (info: RpcCallInfo, next: RpcNext) => Observable<Uint8Array>;

/** Passed to a `resilientStream` request factory. */
export interface ResilientStreamContext {
    /** 0 for the first call, then 1, 2, … for each re-issue. */
    readonly attempt: number;
}

export interface ResilientStreamOptions {
    metadata?: Record<string, string>;
    /** Statuses that re-issue the stream (default: `[GrpcStatus.UNAVAILABLE]`). */
    retryOn?: readonly GrpcStatus[];
}

/**
 * The call and state surface of an NgGoRPC client. `NgGoRpcClient` implements
 * it; `WebSocketRpcTransport` and the other helpers accept any implementation,
 * so a stand-in (a proxy that forwards calls to another tab, a test double)
 * can replace the real client.
 *
 * Every call is cold: nothing is sent until the returned Observable is
 * subscribed, each subscription issues its own RPC, and unsubscribing cancels
 * it.
 */
export interface RpcClient {
    /**
     * One request message: a unary or server-streaming call. Emits each response
     * message, completes on `grpc-status: 0`, errors with a `GrpcError` otherwise.
     */
    request(
        service: string,
        method: string,
        data: Uint8Array,
        metadata?: Record<string, string>,
        options?: RpcCallOptions
    ): Observable<Uint8Array>;

    /** A client-streaming call whose messages are all known up front. */
    requestClientStream(
        service: string,
        method: string,
        messages: readonly Uint8Array[],
        metadata?: Record<string, string>
    ): Observable<Uint8Array>;

    /**
     * A client-streaming or bidi call fed by an Observable: each emission is sent
     * as it arrives, completion half-closes the call, an error cancels it.
     */
    requestStream(
        service: string,
        method: string,
        requests: Observable<Uint8Array>,
        metadata?: Record<string, string>,
        options?: RpcCallOptions
    ): Observable<Uint8Array>;

    /**
     * A server stream that re-issues itself, with a fresh request from
     * `requestFactory`, after the connection was lost and restored.
     */
    resilientStream(
        service: string,
        method: string,
        requestFactory: (ctx: ResilientStreamContext) => Uint8Array,
        options?: ResilientStreamOptions
    ): Observable<Uint8Array>;

    /** The connection state. */
    readonly connectionState: Signal<ConnectionState>;
    /** The connection state as an Observable (replays the current state). */
    readonly connectionState$: Observable<ConnectionState>;
    /** Consecutive failed attempts since the last open connection; 0 while connected. */
    readonly reconnectAttempt: Signal<number>;
    /** The most recent connection error; cleared by `connect()` and `reconnect()`. */
    readonly lastError: Signal<ConnectionError | null>;
    /** Emits whenever the client enters `AuthFailed`. */
    readonly authFailure$: Observable<ConnectionError>;
}
