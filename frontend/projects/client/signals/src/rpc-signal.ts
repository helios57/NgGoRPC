import {
    assertInInjectionContext,
    computed,
    DestroyRef,
    effect,
    inject,
    Injector,
    PLATFORM_ID,
    Signal,
    signal,
    untracked,
} from '@angular/core';
import {Observable, Subscription} from 'rxjs';
import {scan} from 'rxjs/operators';

/**
 * Where a call stands.
 *
 * - `idle`: no call — the request is `undefined`, the call was cancelled, or
 *   this is a server render.
 * - `loading`: the call was issued and nothing has arrived yet.
 * - `streaming`: at least one message arrived and the call is still open.
 * - `complete`: the server ended the call with OK.
 * - `error`: the call failed; `error()` says why.
 */
export type RpcStatus = 'idle' | 'loading' | 'streaming' | 'complete' | 'error';

/** The state of an `rpcSignal` and the two things you can do with it. */
export interface RpcSignalRef<V> {
    /**
     * The latest message (or the accumulated value). Kept when the call fails
     * or is cancelled and on `reload()`; reset when the request changes.
     */
    readonly value: Signal<V>;
    /** The error of the last call, or `undefined`. */
    readonly error: Signal<unknown>;
    readonly status: Signal<RpcStatus>;
    /** `loading` or `streaming`. */
    readonly isActive: Signal<boolean>;
    /**
     * Cancels the running call, if any, and issues it again with the current
     * request. Returns false (and does nothing) when the request is
     * `undefined` or on the server.
     */
    reload(): boolean;
    /**
     * Cancels the running call (RST_STREAM CANCEL on the wire); the status
     * becomes `idle` and the value stays. A later change of the request, or
     * `reload()`, issues a new call.
     */
    cancel(): void;
}

export interface RpcSignalOptions<T, R> {
    /**
     * The request, read reactively: whenever it changes the running call is
     * cancelled and `call` is issued with the new value. `undefined` means
     * "no call" (status `idle`). Omit it for a call without parameters.
     */
    request?: () => R | undefined;
    /** Issues the call; any cold Observable (unary or streaming). */
    call: (request: R) => Observable<T>;
    /** Needed outside an injection context. */
    injector?: Injector;
}

/** Folds a stream into one value instead of keeping only the latest message. */
export interface RpcSignalAccumulate<T, A> {
    /** Like `scan`: called for each message with the value so far. */
    accumulate: (acc: A, message: T) => A;
    /** The value before the first message of each call. */
    initialValue: A;
}

/** Marks "no `request` option": the call has no parameters. */
const NO_PARAMS = Symbol('NO_PARAMS');
/** `lastRequest` before the first call. */
const NOT_STARTED = Symbol('NOT_STARTED');

/**
 * Runs an RPC — unary, server streaming, or anything else that is a cold
 * Observable — and exposes it as signals. Zoneless-friendly (signal writes
 * only) and SSR-safe (on the server the call is never issued and the status
 * stays `idle`). The call is cancelled when the injector is destroyed.
 *
 * With `request`, the call follows a signal, like `rxResource`: a new request
 * cancels the running call and issues a new one. With `accumulate`, a stream is
 * folded into one value (each new call starts again from `initialValue`).
 *
 * ```ts
 * readonly user = rpcSignal({
 *   request: () => ({ id: this.userId() }),
 *   call: (req) => this.transport.request(UsersDefinition, UsersDefinition.methods.get, req),
 * });
 * readonly events = rpcSignal({
 *   call: () => this.transport.request(FeedDefinition, FeedDefinition.methods.watch, {}),
 *   accumulate: (list, event) => [...list, event].slice(-50),
 *   initialValue: [] as Event[],
 * });
 * ```
 *
 * The first call is issued when effects first run (as with `resource`), so
 * `request` may read component inputs.
 */
export function rpcSignal<T, A, R = void>(options: RpcSignalOptions<T, R> & RpcSignalAccumulate<T, A>): RpcSignalRef<A>;
export function rpcSignal<T, R = void>(options: RpcSignalOptions<T, R>): RpcSignalRef<T | undefined>;
export function rpcSignal<T>(call: () => Observable<T>, options?: { injector?: Injector }): RpcSignalRef<T | undefined>;
export function rpcSignal<T, A, R>(
    callOrOptions: (() => Observable<T>) | (RpcSignalOptions<T, R> & Partial<RpcSignalAccumulate<T, A>>),
    extra?: { injector?: Injector }
): RpcSignalRef<A | T | undefined> {
    const options: RpcSignalOptions<T, R> & Partial<RpcSignalAccumulate<T, A>> =
        typeof callOrOptions === 'function' ? {call: callOrOptions, injector: extra?.injector} : callOrOptions;
    if (!options.injector) {
        assertInInjectionContext(rpcSignal);
    }
    const injector = options.injector ?? inject(Injector);
    // isPlatformServer() without a dependency on @angular/common.
    const onServer = injector.get(PLATFORM_ID) === 'server';
    const accumulate = options.accumulate;
    const initialValue = options.initialValue;
    const requestFn = options.request;

    const value = signal<A | T | undefined>(initialValue);
    const error = signal<unknown>(undefined);
    const status = signal<RpcStatus>('idle');
    const request = computed<R | undefined | typeof NO_PARAMS>(() => (requestFn ? requestFn() : NO_PARAMS));

    let running: Subscription | null = null;
    let lastRequest: unknown = NOT_STARTED;

    const stop = () => {
        const sub = running;
        running = null;
        sub?.unsubscribe();
    };

    const run = (req: R | undefined | typeof NO_PARAMS, keepValue: boolean) => {
        stop();
        lastRequest = req;
        error.set(undefined);
        if (req === undefined) {
            value.set(initialValue);
            status.set('idle');
            return;
        }
        if (!keepValue || accumulate) {
            value.set(initialValue);
        }
        status.set('loading');
        let source: Observable<A | T>;
        try {
            const call = untracked(() => options.call(req === NO_PARAMS ? (undefined as R) : req));
            source = accumulate ? call.pipe(scan(accumulate, initialValue as A)) : call;
        } catch (err) {
            error.set(err);
            status.set('error');
            return;
        }
        const sub = source.subscribe({
            next: (message) => {
                value.set(message);
                status.set('streaming');
            },
            error: (err: unknown) => {
                running = null;
                error.set(err);
                status.set('error');
            },
            complete: () => {
                running = null;
                status.set('complete');
            },
        });
        if (!sub.closed) {
            running = sub;
        }
    };

    if (!onServer) {
        effect(() => {
            const req = request();
            untracked(() => {
                // Skips the first run after an early reload() with the same request.
                if (!Object.is(req, lastRequest)) {
                    run(req, false);
                }
            });
        }, {injector});
    }
    injector.get(DestroyRef).onDestroy(stop);

    return {
        value: value.asReadonly(),
        error: error.asReadonly(),
        status: status.asReadonly(),
        isActive: computed(() => status() === 'loading' || status() === 'streaming'),
        reload: () => {
            const req = untracked(request);
            if (onServer || req === undefined) {
                return false;
            }
            run(req, true);
            return true;
        },
        cancel: () => {
            stop();
            if (untracked(status) === 'loading' || untracked(status) === 'streaming') {
                status.set('idle');
            }
        },
    };
}
