import {Signal} from '@angular/core';
import {
    EmptyFeatureResult,
    patchState,
    signalStoreFeature,
    SignalStoreFeature,
    withMethods,
    withProps,
    withState,
} from '@ngrx/signals';
import {rxMethod, RxMethod} from '@ngrx/signals/rxjs-interop';
import {defer, EMPTY, Observable, Subject} from 'rxjs';
import {catchError, scan, switchMap, takeUntil, tap} from 'rxjs/operators';
import {ConnectionError, ConnectionState, TransportKind} from 'nggorpc';
import {ConnectionSource, injectConnection, RpcStatus} from 'nggorpc/signals';

export interface WithRpcConnectionOptions {
    /**
     * The client to read, called in the store's injection context
     * (default: the injected `NG_GO_RPC_CLIENT`).
     */
    client?: () => ConnectionSource;
}

/** What `withRpcConnection()` adds to a store. */
export interface RpcConnectionProps {
    connectionState: Signal<ConnectionState>;
    isConnected: Signal<boolean>;
    isAuthFailed: Signal<boolean>;
    reconnectAttempt: Signal<number>;
    connectionError: Signal<ConnectionError | null>;
    rpcTransport: Signal<TransportKind | null>;
}

// Matches the empty member sets @ngrx/signals itself uses.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type NoMembers = {};

/**
 * Adds the client's connection to a signal store as read-only signals:
 * `connectionState`, `isConnected`, `isAuthFailed`, `reconnectAttempt`,
 * `connectionError` and `rpcTransport`.
 *
 * ```ts
 * export const AppStore = signalStore(
 *   { providedIn: 'root' },
 *   withRpcConnection(),
 *   withComputed(({ isConnected, reconnectAttempt }) => ({
 *     banner: computed(() => isConnected() ? null : `Reconnecting (${reconnectAttempt()})`),
 *   })),
 * );
 * ```
 */
export function withRpcConnection(
    options?: WithRpcConnectionOptions
): SignalStoreFeature<EmptyFeatureResult, { state: NoMembers; props: RpcConnectionProps; methods: NoMembers }> {
    return signalStoreFeature(
        withProps((): RpcConnectionProps => {
            const connection = injectConnection(options?.client?.());
            return {
                connectionState: connection.state,
                isConnected: connection.isConnected,
                isAuthFailed: connection.isAuthFailed,
                reconnectAttempt: connection.reconnectAttempt,
                connectionError: connection.lastError,
                rpcTransport: connection.transport,
            };
        })
    );
}

/** How `withRpcStream()` issues its call and folds its messages. */
export interface RpcStreamConfig<Input, T> {
    /** Issues the call for one input (a cold Observable: unary or streaming). */
    stream: (input: Input) => Observable<T>;
}

/** Folds each message into the stored value, starting from `initialValue` per call. */
export interface RpcStreamReduce<T, V> {
    reduce: (acc: V, message: T) => V;
    initialValue: V;
}

/** The state `withRpcStream(name)` adds: `<name>`, `<name>Status`, `<name>Error`. */
export type RpcStreamState<Name extends string, V> =
    { [K in Name]: V } & { [K in Name as `${K}Status`]: RpcStatus } & { [K in Name as `${K}Error`]: unknown };

/** The methods `withRpcStream(name)` adds: `start<Name>(input)` and `stop<Name>()`. */
export type RpcStreamMethods<Name extends string, Input> =
    { [K in Name as `start${Capitalize<K>}`]: RxMethod<Input> } & { [K in Name as `stop${Capitalize<K>}`]: () => void };

/**
 * Drives store state from an RPC: `start<Name>(input)` issues
 * `stream(input)` and patches `<name>` (the latest message, or the value
 * folded by `reduce`), `<name>Status` (an `RpcStatus`) and `<name>Error`.
 *
 * `start<Name>` is an `rxMethod`: pass a value, a signal or an Observable. A
 * new input cancels the running call (switchMap); `stop<Name>()` cancels it and
 * sets the status to `idle`. The running call is cancelled when the store is
 * destroyed.
 *
 * `config` runs in the store's injection context, so it can `inject()` the
 * client:
 *
 * ```ts
 * export const TickerStore = signalStore(
 *   withRpcStream('ticks', () => {
 *     const transport = inject(NG_GO_RPC_CLIENT).createTransport();
 *     return {
 *       stream: (topic: string) => transport.request(TickerDefinition, TickerDefinition.methods.watch, { topic }),
 *       reduce: (count: number) => count + 1,
 *       initialValue: 0,
 *     };
 *   }),
 * );
 * // store.startTicks('prices'); store.ticks(); store.ticksStatus(); store.stopTicks();
 * ```
 */
export function withRpcStream<Name extends string, T, V, Input = void>(
    name: Name,
    config: () => RpcStreamConfig<Input, T> & RpcStreamReduce<T, V>
    // The feature type is spelled out, not aliased: signalStore() cannot infer
    // the members through a generic alias of SignalStoreFeature.
): SignalStoreFeature<EmptyFeatureResult, { state: RpcStreamState<Name, V>; props: NoMembers; methods: RpcStreamMethods<Name, Input> }>;
export function withRpcStream<Name extends string, T, Input = void>(
    name: Name,
    config: () => RpcStreamConfig<Input, T>
): SignalStoreFeature<EmptyFeatureResult, { state: RpcStreamState<Name, T | undefined>; props: NoMembers; methods: RpcStreamMethods<Name, Input> }>;
export function withRpcStream<Name extends string, T, V, Input = void>(
    name: Name,
    config: () => RpcStreamConfig<Input, T> & Partial<RpcStreamReduce<T, V>>
): SignalStoreFeature<EmptyFeatureResult, { state: RpcStreamState<Name, V | T | undefined>; props: NoMembers; methods: RpcStreamMethods<Name, Input> }> {
    const statusKey = `${name}Status`;
    const errorKey = `${name}Error`;
    const capitalized = name.charAt(0).toUpperCase() + name.slice(1);
    const feature = signalStoreFeature(
        withState<Record<string, unknown>>(() => ({[name]: undefined, [statusKey]: 'idle', [errorKey]: undefined})),
        withMethods((store) => {
            const {stream, reduce, initialValue} = config();
            patchState(store, {[name]: initialValue});
            const stop$ = new Subject<void>();
            const set = (patch: Record<string, unknown>) => patchState(store, patch);
            return {
                [`start${capitalized}`]: rxMethod<Input>((input$) =>
                    input$.pipe(
                        switchMap((input) => {
                            set({[name]: initialValue, [statusKey]: 'loading', [errorKey]: undefined});
                            const call = defer(() => stream(input));
                            const values: Observable<V | T> = reduce ? call.pipe(scan(reduce, initialValue as V)) : call;
                            return values.pipe(
                                tap({
                                    next: (value) => set({[name]: value, [statusKey]: 'streaming'}),
                                    complete: () => set({[statusKey]: 'complete'}),
                                }),
                                catchError((err: unknown) => {
                                    set({[statusKey]: 'error', [errorKey]: err});
                                    return EMPTY;
                                }),
                                takeUntil(stop$)
                            );
                        })
                    )
                ),
                [`stop${capitalized}`]: () => {
                    stop$.next();
                    const status = (store as unknown as Record<string, Signal<RpcStatus>>)[statusKey];
                    if (status() === 'loading' || status() === 'streaming') {
                        set({[statusKey]: 'idle'});
                    }
                },
            };
        })
    );
    return feature as unknown as SignalStoreFeature<
        EmptyFeatureResult,
        { state: RpcStreamState<Name, V | T | undefined>; props: NoMembers; methods: RpcStreamMethods<Name, Input> }
    >;
}
