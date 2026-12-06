import {computed, Signal, signal, untracked, WritableSignal} from '@angular/core';
import {BehaviorSubject, concat, defer, from, Observable, of, Subject, Subscriber, Subscription} from 'rxjs';
import {
    CloseInfo,
    ConnectionError,
    ConnectionState,
    createResilientStream,
    GrpcError,
    GrpcStatus,
    NgGoRpcClient,
    NgGoRpcClientApi,
    NgGoRpcConfig,
    ResilientStreamContext,
    ResilientStreamOptions,
    RpcCallInfo,
    RpcCallKind,
    RpcCallOptions,
    RpcNext,
    TransportKind,
    WebSocketRpcTransport,
    WebTransportFallback,
} from 'nggorpc';
import {CallMessage, isTabMessage, PROTOCOL_VERSION, StateMessage, TabMessage, toWireError, Unenveloped} from './protocol';

/**
 * What this tab is doing.
 *
 * - `single`: multi-tab is off or unsupported (no BroadcastChannel or Web
 *   Locks, or a server render): an ordinary client with its own connection.
 * - `idle`: before `connect()` or after `disconnect()`.
 * - `pending`: `connect()` was called; leader election is under way.
 * - `leader`: this tab holds the lock and owns the connection.
 * - `follower`: another tab is leader; calls are proxied to it.
 */
export type MultiTabRole = 'single' | 'idle' | 'pending' | 'leader' | 'follower';

export interface MultiTabOptions {
    /**
     * The BroadcastChannel name, also the prefix of the Web Locks names
     * (default `'nggorpc'`). Tabs share a connection only with tabs using the
     * same name; use one name per backend.
     */
    channelName?: string;
    /** `false` makes this an ordinary single-tab client (default `true`). */
    enabled?: boolean;
}

/** A request event of an outgoing call: a message, half-close, or failure. */
interface RequestSink {
    next(message: Uint8Array): void;
    complete(): void;
    error(err: unknown): void;
}

/** A call made in this tab, from subscription to its end. */
interface OutgoingCall {
    readonly id: number;
    readonly info: RpcCallInfo;
    readonly observer: Subscriber<Uint8Array>;
    mode: 'waiting' | 'local' | 'remote' | 'done';
    /** Requests emitted before the call was started. */
    buffer: Uint8Array[];
    ended: boolean;
    /** Where requests go once the call is started. */
    sink: RequestSink | null;
    requests: Subscription | null;
    local: Subscription | null;
    /** The leader a remote call was sent to. */
    leader: string | null;
}

/** A call this tab serves as leader for another tab. */
interface ServedCall {
    readonly from: string;
    readonly requests: Subject<Uint8Array> | null;
    sub: Subscription | null;
}

interface Snapshot {
    state: ConnectionState;
    reconnectAttempt: number;
    lastError: ConnectionError | null;
    transport: TransportKind | null;
}

/** True where both BroadcastChannel and the Web Locks API exist. */
export function multiTabSupported(): boolean {
    return typeof BroadcastChannel === 'function'
        && typeof navigator !== 'undefined'
        && typeof navigator.locks?.request === 'function';
}

function newTabId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Only the bytes of the view: structured cloning a view clones its whole
 * buffer, which for a decoded frame or an encoder's output is larger.
 */
function copy(bytes: Uint8Array): Uint8Array {
    return bytes.slice();
}

function noop(): void {
    // A lock request aborted by disconnect() (or by a leader change) rejects;
    // nothing to do. So does a watch whose lock cannot be taken: it then only
    // never fires.
}

function isAbortError(err: unknown): boolean {
    return err instanceof DOMException && err.name === 'AbortError';
}

/**
 * An `RpcClient` that shares one connection between the tabs of an origin.
 *
 * One tab, the leader, holds an exclusive Web Lock for as long as it is
 * connected and owns the real `NgGoRpcClient` connection. Every other tab is a
 * follower: its calls (unary, server/client streaming, bidi) are forwarded over
 * a `BroadcastChannel` to the leader, which runs them and sends the responses
 * back; its connection state, `reconnectAttempt`, `lastError`, `transport`,
 * `authFailure$`, `closeEvents$` and `webTransportFallback$` mirror the
 * leader's.
 *
 * When the leader tab closes (or disconnects), its lock is released and the
 * next tab in line becomes leader and connects with its own URL. Calls that
 * were proxied to the old leader fail with `UNAVAILABLE` — so a
 * `resilientStream`, which this client builds on its proxied calls, re-issues
 * itself through the new leader.
 *
 * Every tab calls `connect(url)` as usual; the URL of whichever tab leads is
 * used. Interceptors run in the tab that makes the call. The leader's auth
 * token (`setAuthToken`) and `subprotocols` authenticate every proxied call:
 * neither crosses tabs. Call metadata does: BroadcastChannel is same-origin
 * only, but every tab of the origin can read it.
 *
 * Without BroadcastChannel or Web Locks (old browsers, server rendering), or
 * with `enabled: false`, it is an ordinary single-tab client.
 */
export class MultiTabRpcClient implements NgGoRpcClientApi {
    /** This tab's id, as carried in its messages. */
    readonly tabId = newTabId();

    private readonly local: NgGoRpcClient;
    private readonly channel: BroadcastChannel | null = null;
    private readonly lockName: string;
    private readonly invoke: RpcNext;
    private readonly baseReconnectDelay: number;
    private readonly maxReconnectDelay: number;

    private readonly _role: WritableSignal<MultiTabRole>;
    /** What this tab is doing; see `MultiTabRole`. */
    readonly role: Signal<MultiTabRole>;

    private readonly mirror = {
        state: signal<ConnectionState>(ConnectionState.Connecting),
        reconnectAttempt: signal(0),
        lastError: signal<ConnectionError | null>(null),
        transport: signal<TransportKind | null>(null),
    };

    readonly connectionState: Signal<ConnectionState>;
    readonly reconnectAttempt: Signal<number>;
    readonly lastError: Signal<ConnectionError | null>;
    readonly transport: Signal<TransportKind | null>;

    private readonly _connectionState$: BehaviorSubject<ConnectionState>;
    readonly connectionState$: Observable<ConnectionState>;
    private readonly _authFailure$ = new Subject<ConnectionError>();
    readonly authFailure$ = this._authFailure$.asObservable();
    private readonly _closeEvents$ = new Subject<CloseInfo>();
    readonly closeEvents$ = this._closeEvents$.asObservable();
    private readonly _webTransportFallback$ = new Subject<WebTransportFallback>();
    readonly webTransportFallback$ = this._webTransportFallback$.asObservable();

    private url: string | null = null;
    private reconnectionEnabled = true;
    private destroyed = false;

    /** Bumped by every join and leave; a lock callback of an older one does nothing. */
    private generation = 0;
    private joinAbort: AbortController | null = null;
    /** Resolving it releases the leader lock. */
    private releaseLeadership: (() => void) | null = null;
    private releaseTabLock: (() => void) | null = null;
    /** Aborts the leader's watches on follower tabs. */
    private watchAbort: AbortController | null = null;
    /** Aborts a follower's watch on its leader's tab. */
    private leaderWatch: AbortController | null = null;
    private readonly watched = new Set<string>();

    private leaderId: string | null = null;
    private leaderSince = 0;
    private lastAnnounced = '';
    private announceQueued = false;

    private nextCallId = 1;
    private readonly waiting: OutgoingCall[] = [];
    private readonly remote = new Map<number, OutgoingCall>();
    private readonly served = new Map<string, ServedCall>();
    private readonly subscriptions = new Subscription();

    /**
     * @throws RangeError when a numeric option of `config` is out of range (as `NgGoRpcClient`).
     */
    constructor(config?: NgGoRpcConfig, options?: MultiTabOptions) {
        // Interceptors run here, in the tab that makes the call, and the
        // auth-failure callback in every tab: the inner client gets neither, so
        // a call a leader serves for another tab is not intercepted twice.
        this.local = new NgGoRpcClient({...config, interceptors: undefined, onAuthFailure: undefined});
        this.baseReconnectDelay = config?.baseReconnectDelay ?? 1000;
        this.maxReconnectDelay = config?.maxReconnectDelay ?? 30000;
        this.invoke = (config?.interceptors ?? []).reduceRight<RpcNext>(
            (next, interceptor) => (info) => interceptor(info, next),
            (info) => this.route(info)
        );
        const name = options?.channelName ?? 'nggorpc';
        this.lockName = `${name}:leader`;

        const multiTab = (options?.enabled ?? true) && !config?.server && multiTabSupported();
        this._role = signal<MultiTabRole>(multiTab ? 'idle' : 'single');
        this.role = this._role.asReadonly();

        const mirrored = () => {
            const role = this._role();
            return role === 'follower' || role === 'pending';
        };
        this.connectionState = computed(() => (mirrored() ? this.mirror.state() : this.local.connectionState()));
        this.reconnectAttempt = computed(() => (mirrored() ? this.mirror.reconnectAttempt() : this.local.reconnectAttempt()));
        this.lastError = computed(() => (mirrored() ? this.mirror.lastError() : this.local.lastError()));
        this.transport = computed(() => (mirrored() ? this.mirror.transport() : this.local.transport()));
        this._connectionState$ = new BehaviorSubject(this.local.connectionState());
        this.connectionState$ = this._connectionState$.asObservable();

        const leading = () => this._role() === 'leader';
        this.subscriptions.add(this.local.connectionState$.subscribe(() => {
            if (!mirrored()) {
                this.emitState();
            }
            if (leading()) {
                this.queueAnnounce();
            }
        }));
        // The inner client of a follower is not connected and emits nothing.
        this.subscriptions.add(this.local.authFailure$.subscribe((error) => {
            this._authFailure$.next(error);
            if (leading()) {
                this.post({t: 'auth', error});
            }
        }));
        this.subscriptions.add(this.local.closeEvents$.subscribe((info) => {
            this._closeEvents$.next(info);
            if (leading()) {
                this.post({t: 'close', info});
            }
        }));
        this.subscriptions.add(this.local.webTransportFallback$.subscribe((fallback) => {
            this._webTransportFallback$.next(fallback);
            if (leading()) {
                this.post({t: 'fallback', fallback});
            }
        }));
        const onAuthFailure = config?.onAuthFailure;
        if (onAuthFailure) {
            this.subscriptions.add(this._authFailure$.subscribe((error) => {
                try {
                    onAuthFailure(error);
                } catch (callbackError) {
                    console.error('[MultiTabRpcClient] onAuthFailure callback threw', callbackError);
                }
            }));
        }

        if (multiTab) {
            this.channel = new BroadcastChannel(name);
            this.channel.onmessage = (event: MessageEvent) => this.receive(event.data);
            // Held for this tab's lifetime: a leader serving calls for this
            // tab, or a follower of this tab, learns that it closed when it can
            // take this lock. Not taken once destroy() ran before the grant.
            navigator.locks.request(this.tabLockName(this.tabId), {mode: 'exclusive'},
                () => (this.destroyed ? undefined : new Promise<void>((resolve) => this.releaseTabLock = resolve))).catch(noop);
        }
    }

    // ── Connection management ───────────────────────────────────────────────

    /**
     * Joins the tabs sharing the connection: becomes leader (and connects to
     * `url`) if no tab is, follower otherwise. On a leader, the same as
     * `NgGoRpcClient.connect`. On a follower whose leader is `AuthFailed` or
     * `Disconnected`, asks the leader to reconnect.
     */
    connect(url: string, enableReconnection: boolean = true): void {
        this.url = url;
        this.reconnectionEnabled = enableReconnection;
        switch (untracked(this._role)) {
            case 'single':
            case 'leader':
                this.local.connect(url, enableReconnection);
                return;
            case 'idle':
                this.join();
                return;
            case 'follower': {
                const state = untracked(this.mirror.state);
                if (state === ConnectionState.AuthFailed || state === ConnectionState.Disconnected) {
                    this.reconnect();
                }
                return;
            }
            case 'pending':
                return;
        }
    }

    /**
     * Leaves: a leader closes its connection and hands leadership to the next
     * tab; a follower stops proxying. Running and waiting calls of this tab
     * fail with `UNAVAILABLE`.
     */
    disconnect(): void {
        const role = untracked(this._role);
        if (role === 'single') {
            this.local.disconnect();
            return;
        }
        this.generation++;
        this.joinAbort?.abort();
        this.joinAbort = null;
        this.stopWatchingLeader();
        if (role === 'leader') {
            this.post({t: 'bye'});
            this.stopServing();
        }
        this.leaderId = null;
        this.setRole('idle');
        this.failRemote('Connection closed');
        this.failWaiting();
        this.local.disconnect();
        const release = this.releaseLeadership;
        this.releaseLeadership = null;
        release?.();
    }

    /** On a leader (or single tab), `NgGoRpcClient.reconnect`; a follower asks the leader. */
    reconnect(): void {
        const role = untracked(this._role);
        if (role === 'follower' && this.leaderId !== null) {
            this.post({t: 'reconnect', to: this.leaderId});
        } else if (role === 'leader' || role === 'single') {
            this.local.reconnect();
        }
    }

    /** `disconnect()`, then closes the channel and releases this tab's locks. */
    destroy(): void {
        if (this.destroyed) {
            return;
        }
        this.disconnect();
        this.destroyed = true;
        this.subscriptions.unsubscribe();
        this.channel?.close();
        this.releaseTabLock?.();
        this.releaseTabLock = null;
    }

    isConnected(): boolean {
        return untracked(this.connectionState) === ConnectionState.Connected;
    }

    /** The leader's (or single tab's) selection; always null on a follower — it may be a credential. */
    negotiatedSubprotocol(): string | null {
        const role = untracked(this._role);
        return role === 'follower' || role === 'pending' ? null : this.local.negotiatedSubprotocol();
    }

    /**
     * Sets this tab's token. It authenticates the calls of this tab while it
     * leads (including the ones it serves for followers); a follower keeps it
     * for when it takes over. It is never sent to another tab.
     */
    setAuthToken(token: string | null, options?: { reconnect?: boolean }): void {
        this.local.setAuthToken(token, options);
    }

    createTransport(): WebSocketRpcTransport {
        return new WebSocketRpcTransport(this);
    }

    // ── Calls ───────────────────────────────────────────────────────────────

    request(
        service: string,
        method: string,
        data: Uint8Array,
        metadata?: Record<string, string>,
        options?: RpcCallOptions
    ): Observable<Uint8Array> {
        return this.call(service, method, of(data), metadata, options?.kind ?? 'unary', options?.attempt);
    }

    requestClientStream(
        service: string,
        method: string,
        messages: readonly Uint8Array[],
        metadata?: Record<string, string>
    ): Observable<Uint8Array> {
        return this.call(service, method, from(messages), metadata, 'client_streaming');
    }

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
     * Built on this client's own (possibly proxied) calls, so it re-issues
     * itself after a leader handoff as after a reconnect.
     */
    resilientStream(
        service: string,
        method: string,
        requestFactory: (ctx: ResilientStreamContext) => Uint8Array,
        options?: ResilientStreamOptions
    ): Observable<Uint8Array> {
        return createResilientStream(this, service, method, requestFactory, options,
            (failures) => Math.min(this.maxReconnectDelay, this.baseReconnectDelay * Math.pow(2, failures - 1)));
    }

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

    /** The end of the interceptor chain: runs the call here, sends it to the leader, or waits for one. */
    private route(info: RpcCallInfo): Observable<Uint8Array> {
        return new Observable<Uint8Array>((observer) => {
            const call: OutgoingCall = {
                id: this.nextCallId++,
                info,
                observer,
                mode: 'waiting',
                buffer: [],
                ended: false,
                sink: null,
                requests: null,
                local: null,
                leader: null,
            };
            // Requests are subscribed at once, as by NgGoRpcClient: what they
            // emit before the call can start is buffered, in order.
            call.requests = info.requests.subscribe({
                next: (message) => (call.sink ? call.sink.next(message) : call.buffer.push(message)),
                complete: () => (call.sink ? call.sink.complete() : (call.ended = true)),
                error: (err: unknown) => (call.sink ? call.sink.error(err) : this.finish(call, err)),
            });
            if (call.mode === 'waiting') {
                this.dispatch(call);
            }
            return () => this.teardown(call);
        });
    }

    /**
     * Runs a call here, sends it to the leader, or waits: while the election
     * is under way, while no leader is known, and before the first
     * `connect()`. After `disconnect()` it fails at once with UNAVAILABLE, as
     * on `NgGoRpcClient`.
     */
    private dispatch(call: OutgoingCall): void {
        const role = untracked(this._role);
        if (role === 'single' || role === 'leader') {
            this.startLocal(call);
        } else if (role === 'follower' && this.leaderId !== null) {
            this.startRemote(call, this.leaderId);
        } else if (role === 'idle' && this.url !== null) {
            this.finish(call, new GrpcError(GrpcStatus.UNAVAILABLE, 'Not connected'));
        } else {
            this.waiting.push(call);
        }
    }

    private startLocal(call: OutgoingCall): void {
        call.mode = 'local';
        const requests = new Observable<Uint8Array>((sink) => {
            for (const message of call.buffer.splice(0)) {
                sink.next(message);
            }
            if (call.ended) {
                sink.complete();
                return undefined;
            }
            call.sink = sink;
            return () => (call.sink = null);
        });
        const {service, method, metadata, kind, attempt} = call.info;
        const sub = this.local.requestStream(service, method, requests, metadata, {kind, attempt}).subscribe({
            next: (message) => call.observer.next(message),
            complete: () => this.finish(call),
            error: (err: unknown) => this.finish(call, err),
        });
        if (call.mode === 'local') {
            call.local = sub;
        }
    }

    private startRemote(call: OutgoingCall, leader: string): void {
        call.mode = 'remote';
        call.leader = leader;
        this.remote.set(call.id, call);
        const {service, method, metadata, kind, attempt} = call.info;
        this.post({
            t: 'call', to: leader, id: call.id, service, method, metadata, kind, attempt,
            initial: call.buffer.splice(0).map(copy), ended: call.ended,
        });
        if (!call.ended) {
            call.sink = {
                next: (payload) => this.post({t: 'data', to: leader, id: call.id, payload: copy(payload)}),
                complete: () => this.post({t: 'end', to: leader, id: call.id}),
                error: (err) => {
                    this.post({t: 'cancel', to: leader, id: call.id});
                    this.finish(call, err);
                },
            };
        }
    }

    /** Ends a call (with `err`, or completed) and lets go of its requests. */
    private finish(call: OutgoingCall, err?: unknown): void {
        this.release(call);
        if (err === undefined) {
            call.observer.complete();
        } else {
            call.observer.error(err);
        }
    }

    private release(call: OutgoingCall): void {
        const mode = call.mode;
        call.mode = 'done';
        call.sink = null;
        if (mode === 'waiting') {
            const index = this.waiting.indexOf(call);
            if (index >= 0) {
                this.waiting.splice(index, 1);
            }
        }
        this.remote.delete(call.id);
        call.requests?.unsubscribe();
    }

    /** Unsubscribed by its caller: cancel it wherever it runs. */
    private teardown(call: OutgoingCall): void {
        if (call.mode === 'remote' && call.leader !== null) {
            this.post({t: 'cancel', to: call.leader, id: call.id});
        }
        const local = call.mode === 'local' ? call.local : null;
        this.release(call);
        local?.unsubscribe();
    }

    /** Calls sent to a leader that is gone fail with UNAVAILABLE (a resilient stream re-issues). */
    private failRemote(reason: string): void {
        for (const call of [...this.remote.values()]) {
            this.post({t: 'cancel', to: call.leader!, id: call.id});
            this.finish(call, new GrpcError(GrpcStatus.UNAVAILABLE, reason));
        }
    }

    private failWaiting(): void {
        for (const call of this.waiting.splice(0)) {
            this.finish(call, new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection closed before request was sent'));
        }
    }

    private flushWaiting(): void {
        for (const call of this.waiting.splice(0)) {
            call.mode = 'waiting';
            this.dispatch(call);
        }
    }

    // ── Leader election ─────────────────────────────────────────────────────

    private join(): void {
        const generation = ++this.generation;
        const abort = new AbortController();
        this.joinAbort = abort;
        this.mirror.state.set(ConnectionState.Connecting);
        this.mirror.reconnectAttempt.set(0);
        this.mirror.lastError.set(null);
        this.mirror.transport.set(null);
        this.setRole('pending');
        navigator.locks.request(this.lockName, {mode: 'exclusive', ifAvailable: true}, (lock) => {
            if (generation !== this.generation) {
                return undefined;
            }
            if (lock) {
                return this.lead();
            }
            this.follow(generation, abort.signal);
            return undefined;
        }).catch((err: unknown) => this.lockFailed(generation, err));
    }

    private follow(generation: number, abortSignal: AbortSignal): void {
        this.setRole('follower');
        this.post({t: 'hello'});
        this.flushWaiting();
        // Queue for the lock: granted when the leader tab closes or leaves.
        navigator.locks.request(this.lockName, {mode: 'exclusive', signal: abortSignal},
            () => (generation === this.generation ? this.lead() : undefined))
            .catch((err: unknown) => this.lockFailed(generation, err));
    }

    /**
     * A leader-lock request failed. An abort (disconnect) is expected; anything
     * else means Web Locks are unusable here — a sandboxed or opaque-origin
     * iframe, blocked storage (SecurityError, NotSupportedError) — and no tab
     * could ever lead. This tab then runs its own connection, like a
     * single-tab client, instead of waiting forever.
     */
    private lockFailed(generation: number, err: unknown): void {
        if (generation !== this.generation || isAbortError(err)) {
            return;
        }
        const kind = err instanceof Error ? err.name : typeof err;
        console.warn(`[MultiTabRpcClient] Web Locks unavailable (${kind}); this tab uses its own connection`);
        this.generation++;
        this.joinAbort?.abort();
        this.joinAbort = null;
        this.stopWatchingLeader();
        this.leaderId = null;
        // Connect first, so calls failing below see a client that is
        // connecting (resilient streams re-issue on this tab's connection).
        this.local.connect(this.url!, this.reconnectionEnabled);
        this.setRole('single');
        this.failRemote('The leader tab went away');
        this.flushWaiting();
    }

    /** Holds the leader lock until the returned promise resolves (on disconnect). */
    private lead(): Promise<void> {
        return new Promise<void>((resolve) => {
            this.releaseLeadership = resolve;
            this.stopWatchingLeader();
            this.watchAbort = new AbortController();
            // Connect first, so the state is Connecting (not Disconnected) when
            // calls proxied to the old leader fail below: resilient streams
            // then re-issue, now on this tab's own connection.
            this.local.connect(this.url!, this.reconnectionEnabled);
            this.leaderId = this.tabId;
            this.leaderSince = Date.now();
            this.setRole('leader');
            this.failRemote('The leader tab went away');
            this.flushWaiting();
            this.announce();
        });
    }

    private setRole(role: MultiTabRole): void {
        this._role.set(role);
        this.emitState();
    }

    private emitState(): void {
        const state = untracked(this.connectionState);
        if (this._connectionState$.value !== state) {
            this._connectionState$.next(state);
        }
    }

    // ── Messages ────────────────────────────────────────────────────────────

    private post(message: Unenveloped<TabMessage>): void {
        if (this.channel && !this.destroyed) {
            this.channel.postMessage({...message, v: PROTOCOL_VERSION, from: this.tabId});
        }
    }

    private snapshot(): Snapshot {
        return {
            state: untracked(this.local.connectionState),
            reconnectAttempt: untracked(this.local.reconnectAttempt),
            lastError: untracked(this.local.lastError),
            transport: untracked(this.local.transport),
        };
    }

    /**
     * Announces the state once the client has finished a transition: its
     * attempt counter, error and transport change in the same task as the
     * state, just around the state emission.
     */
    private queueAnnounce(): void {
        if (this.announceQueued) {
            return;
        }
        this.announceQueued = true;
        queueMicrotask(() => {
            this.announceQueued = false;
            if (untracked(this._role) === 'leader') {
                this.announce(false);
            }
        });
    }

    private announce(force = true): void {
        const snapshot = this.snapshot();
        const key = JSON.stringify(snapshot);
        if (!force && key === this.lastAnnounced) {
            return;
        }
        this.lastAnnounced = key;
        this.post({t: 'state', since: this.leaderSince, ...snapshot});
    }

    private receive(data: unknown): void {
        if (this.destroyed || !isTabMessage(data) || data.from === this.tabId) {
            return;
        }
        const role = untracked(this._role);
        if (role === 'leader') {
            this.receiveAsLeader(data);
        } else if (role === 'follower' || role === 'pending') {
            this.receiveAsFollower(data);
        }
    }

    private receiveAsLeader(message: TabMessage): void {
        switch (message.t) {
            case 'hello':
                this.announce();
                return;
            case 'reconnect':
                if (message.to === this.tabId) {
                    this.local.reconnect();
                }
                return;
            case 'call':
                if (message.to === this.tabId) {
                    this.serve(message);
                }
                return;
            case 'data':
            case 'end':
            case 'cancel': {
                if (message.to !== this.tabId) {
                    return;
                }
                const key = `${message.from}#${message.id}`;
                const served = this.served.get(key);
                if (!served) {
                    return; // already ended, or never known
                }
                if (message.t === 'data') {
                    served.requests?.next(message.payload);
                } else if (message.t === 'end') {
                    served.requests?.complete();
                } else {
                    this.served.delete(key);
                    served.sub?.unsubscribe();
                }
                return;
            }
            default:
                return; // another leader's broadcasts, or replies meant for followers
        }
    }

    private receiveAsFollower(message: TabMessage): void {
        switch (message.t) {
            case 'state':
                this.followState(message);
                return;
            case 'bye':
                if (message.from === this.leaderId) {
                    this.leaderGone();
                }
                return;
            case 'auth':
                if (message.from === this.leaderId) {
                    this._authFailure$.next(message.error);
                }
                return;
            case 'close':
                if (message.from === this.leaderId) {
                    this._closeEvents$.next(message.info);
                }
                return;
            case 'fallback':
                if (message.from === this.leaderId) {
                    this._webTransportFallback$.next(message.fallback);
                }
                return;
            case 'next':
            case 'complete':
            case 'error': {
                if (message.to !== this.tabId) {
                    return;
                }
                const call = this.remote.get(message.id);
                if (!call || call.leader !== message.from) {
                    return;
                }
                if (message.t === 'next') {
                    call.observer.next(message.payload);
                } else if (message.t === 'complete') {
                    this.finish(call);
                } else {
                    this.finish(call, new GrpcError(message.code, message.message));
                }
                return;
            }
            default:
                return; // follower-to-leader traffic of other tabs
        }
    }

    private followState(message: StateMessage): void {
        const changed = message.from !== this.leaderId;
        if (changed && this.leaderId !== null && message.since < this.leaderSince) {
            return; // a late message from a leader that has been replaced
        }
        this.leaderId = message.from;
        this.leaderSince = message.since;
        this.mirror.reconnectAttempt.set(message.reconnectAttempt);
        this.mirror.lastError.set(message.lastError);
        this.mirror.transport.set(message.transport);
        this.mirror.state.set(message.state);
        this.emitState();
        if (changed) {
            this.watchLeader(message.from);
            // Calls wait while no leader is known, so every remote call went to the old one.
            this.failRemote('The leader tab went away');
            if (untracked(this._role) === 'follower') {
                this.flushWaiting();
            }
        }
    }

    /**
     * The leader left (its goodbye) or its tab closed or crashed (its tab lock
     * became free): show Reconnecting until the next leader announces itself,
     * and fail the calls that went to it. Reconnecting comes first, so
     * resilient streams re-issue.
     */
    private leaderGone(): void {
        this.stopWatchingLeader();
        this.leaderId = null;
        this.mirror.state.set(ConnectionState.Reconnecting);
        this.mirror.transport.set(null);
        this.emitState();
        this.failRemote('The leader tab went away');
    }

    /** Watches the leader's tab lock: granted once that tab is gone, even without a goodbye. */
    private watchLeader(leaderId: string): void {
        this.stopWatchingLeader();
        const abort = new AbortController();
        this.leaderWatch = abort;
        navigator.locks.request(this.tabLockName(leaderId), {mode: 'exclusive', signal: abort.signal}, () => {
            // Every change of leader (or of role) replaces or stops the watch.
            if (this.leaderWatch === abort) {
                this.leaderGone();
            }
        }).catch(noop);
    }

    private stopWatchingLeader(): void {
        this.leaderWatch?.abort();
        this.leaderWatch = null;
    }

    /** Runs a call for another tab on this tab's connection. */
    private serve(message: CallMessage): void {
        const key = `${message.from}#${message.id}`;
        if (this.served.has(key)) {
            return;
        }
        const requestSubject = message.ended ? null : new Subject<Uint8Array>();
        const requests = requestSubject ? concat(from(message.initial), requestSubject) : from(message.initial);
        const served: ServedCall = {from: message.from, requests: requestSubject, sub: null};
        this.served.set(key, served);
        this.watch(message.from);
        const reply = {to: message.from, id: message.id};
        const sub = this.local
            .requestStream(message.service, message.method, requests, message.metadata, {kind: message.kind, attempt: message.attempt})
            .subscribe({
                next: (payload) => this.post({t: 'next', ...reply, payload: copy(payload)}),
                complete: () => {
                    this.served.delete(key);
                    this.post({t: 'complete', ...reply});
                },
                error: (err: unknown) => {
                    this.served.delete(key);
                    this.post({t: 'error', ...reply, ...toWireError(err)});
                },
            });
        if (this.served.get(key) === served) {
            served.sub = sub;
        }
    }

    /** Cancels the calls served for a tab once it has closed (its tab lock is free). */
    private watch(tabId: string): void {
        if (this.watched.has(tabId) || !this.watchAbort) {
            return;
        }
        this.watched.add(tabId);
        navigator.locks.request(this.tabLockName(tabId), {mode: 'exclusive', signal: this.watchAbort.signal}, () => {
            this.watched.delete(tabId);
            for (const [key, served] of [...this.served]) {
                if (served.from === tabId) {
                    this.served.delete(key);
                    served.sub?.unsubscribe();
                }
            }
        }).catch(noop);
    }

    /** A leader leaving: cancels everything it serves, without replies. */
    private stopServing(): void {
        this.watchAbort?.abort();
        this.watchAbort = null;
        this.watched.clear();
        const served = [...this.served.values()];
        this.served.clear();
        for (const call of served) {
            call.sub?.unsubscribe();
        }
    }

    private tabLockName(tabId: string): string {
        return `${this.lockName}:tab:${tabId}`;
    }
}
