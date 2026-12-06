import {afterEach, describe, expect, it} from 'vitest';
import {signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {EMPTY} from 'rxjs';
import {ConnectionError, ConnectionState, NG_GO_RPC_CLIENT, NgGoRpcClient, provideNgGoRpc, TransportKind} from 'nggorpc';
import {ConnectionSource, injectConnection} from 'nggorpc/signals';

function fakeClient(withTransport: boolean) {
    const state = signal(ConnectionState.Disconnected);
    const reconnectAttempt = signal(0);
    const lastError = signal<ConnectionError | null>(null);
    const transport = signal<TransportKind | null>(null);
    const client: ConnectionSource = {
        request: () => EMPTY,
        requestClientStream: () => EMPTY,
        requestStream: () => EMPTY,
        resilientStream: () => EMPTY,
        connectionState: state,
        connectionState$: EMPTY,
        reconnectAttempt,
        lastError,
        authFailure$: EMPTY,
        ...(withTransport ? {transport} : {}),
    };
    return {client, state, reconnectAttempt, lastError, transport};
}

describe('injectConnection', () => {
    afterEach(() => TestBed.resetTestingModule());

    it('reads the injected NG_GO_RPC_CLIENT by default', () => {
        TestBed.configureTestingModule({providers: [provideNgGoRpc()]});
        const connection = TestBed.runInInjectionContext(() => injectConnection());
        const client = TestBed.inject(NG_GO_RPC_CLIENT);
        expect(client).toBeInstanceOf(NgGoRpcClient);
        expect(connection.state).toBe(client.connectionState);
        expect(connection.reconnectAttempt).toBe(client.reconnectAttempt);
        expect(connection.lastError).toBe(client.lastError);
        expect(connection.transport).toBe(client.transport);
        expect(connection.state()).toBe(ConnectionState.Disconnected);
    });

    it('derives the flags from the state of a given client', () => {
        const fake = fakeClient(true);
        const connection = injectConnection(fake.client);

        expect(connection.state()).toBe(ConnectionState.Disconnected);
        expect(connection.isConnected()).toBe(false);
        expect(connection.isAuthFailed()).toBe(false);

        fake.state.set(ConnectionState.Connected);
        fake.transport.set('websocket');
        expect(connection.isConnected()).toBe(true);
        expect(connection.transport()).toBe('websocket');

        fake.state.set(ConnectionState.AuthFailed);
        const error: ConnectionError = {kind: 'auth', code: 4401, reason: 'refused', timestamp: 1};
        fake.lastError.set(error);
        fake.reconnectAttempt.set(3);
        expect(connection.isConnected()).toBe(false);
        expect(connection.isAuthFailed()).toBe(true);
        expect(connection.lastError()).toBe(error);
        expect(connection.reconnectAttempt()).toBe(3);
    });

    it('reports no transport for a client without a transport signal', () => {
        const connection = injectConnection(fakeClient(false).client);
        expect(connection.transport()).toBeNull();
    });

    it('needs an injection context only when no client is given', () => {
        expect(() => injectConnection()).toThrow();
        expect(() => injectConnection(fakeClient(true).client)).not.toThrow();
    });
});
