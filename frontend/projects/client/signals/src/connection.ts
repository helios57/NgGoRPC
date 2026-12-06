import {computed, inject, Signal} from '@angular/core';
import {ConnectionError, ConnectionState, NG_GO_RPC_CLIENT, RpcClient, TransportKind} from 'nggorpc';

/** A client `injectConnection()` can read: any `RpcClient`, with or without a `transport` signal. */
export type ConnectionSource = RpcClient & { readonly transport?: Signal<TransportKind | null> };

/** The connection of a client, as signals for templates and `computed()`. */
export interface RpcConnection {
    /** The connection state. */
    readonly state: Signal<ConnectionState>;
    /** `state() === Connected`. */
    readonly isConnected: Signal<boolean>;
    /** `state() === AuthFailed`: the app must log in again and call `connect()`. */
    readonly isAuthFailed: Signal<boolean>;
    /** Failed attempts since the connection was last open; 0 while connected. */
    readonly reconnectAttempt: Signal<number>;
    /** The most recent connection error, or null. Never contains credentials. */
    readonly lastError: Signal<ConnectionError | null>;
    /** The transport of the open connection, or null (also for clients without a `transport` signal). */
    readonly transport: Signal<TransportKind | null>;
}

/**
 * The connection state of `client` (default: the injected `NG_GO_RPC_CLIENT`)
 * as signals. Purely derived from the client's own signals: no subscription,
 * nothing to clean up, safe in SSR and in zoneless apps.
 *
 * Needs an injection context only when `client` is omitted.
 *
 * ```ts
 * readonly connection = injectConnection();
 * // template: @if (!connection.isConnected()) { <banner/> }
 * ```
 */
export function injectConnection(client?: ConnectionSource): RpcConnection {
    const source: ConnectionSource = client ?? inject(NG_GO_RPC_CLIENT);
    const state = source.connectionState;
    return {
        state,
        isConnected: computed(() => state() === ConnectionState.Connected),
        isAuthFailed: computed(() => state() === ConnectionState.AuthFailed),
        reconnectAttempt: source.reconnectAttempt,
        lastError: source.lastError,
        transport: source.transport !== undefined ? source.transport : computed(() => null),
    };
}
