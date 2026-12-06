import { PLATFORM_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { provideNgGoRpc, NG_GO_RPC_CLIENT, NG_GO_RPC_CONFIG, } from './providers';
import { ConnectionState, NgGoRpcClient, NgGoRpcConfig } from './client';
import { GrpcError, GrpcStatus } from './errors';

describe('NgGoRpc Providers', () => {
    it('should provide NgGoRpcClient without config', () => {
        TestBed.configureTestingModule({
            providers: [provideNgGoRpc()],
        });

        const client = TestBed.inject(NG_GO_RPC_CLIENT);
        expect(client).toBeInstanceOf(NgGoRpcClient);
    });

    it('should provide NgGoRpcClient with default config when none is provided', () => {
        TestBed.configureTestingModule({
            providers: [provideNgGoRpc()],
        });

        const client = TestBed.inject(NG_GO_RPC_CLIENT);
        // Check some default values by accessing private properties
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any)['pingInterval']).toBe(30000);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any)['enableLogging']).toBe(false);
    });

    it('should provide NgGoRpcClient and NgGoRpcConfig with a config', () => {
        const config: NgGoRpcConfig = {
            pingInterval: 15000,
            enableLogging: true,
        };

        TestBed.configureTestingModule({
            providers: [provideNgGoRpc(config)],
        });

        const client = TestBed.inject(NG_GO_RPC_CLIENT);
        const injectedConfig = TestBed.inject(NG_GO_RPC_CONFIG);

        expect(client).toBeInstanceOf(NgGoRpcClient);
        expect(injectedConfig).toEqual(config);
    });

    it('should configure the client with the provided config', () => {
        const config: NgGoRpcConfig = {
            pingInterval: 15000,
            baseReconnectDelay: 2000,
            maxReconnectDelay: 60000,
            enableLogging: true,
        };

        TestBed.configureTestingModule({
            providers: [provideNgGoRpc(config)],
        });

        const client = TestBed.inject(NG_GO_RPC_CLIENT);

        // Check if the client has the configured values by accessing private properties
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any)['pingInterval']).toBe(config.pingInterval);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any)['baseReconnectDelay']).toBe(config.baseReconnectDelay);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any)['maxReconnectDelay']).toBe(config.maxReconnectDelay);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((client as any)['enableLogging']).toBe(config.enableLogging);
    });

    it('creates a client that never connects in a server render', async () => {
        const created = vi.fn();
        vi.stubGlobal('WebSocket', created); // as on Node 22+, which has a global WebSocket
        try {
            TestBed.configureTestingModule({
                providers: [provideNgGoRpc({ pingInterval: 1000 }), { provide: PLATFORM_ID, useValue: 'server' }],
            });
            const client = TestBed.inject(NG_GO_RPC_CLIENT);
            client.connect('ws://localhost:8080');
            expect(created).not.toHaveBeenCalled();
            expect(client.connectionState()).toBe(ConnectionState.Disconnected);
            await expect(firstValueFrom(client.request('a.B', 'C', new Uint8Array([1]))))
                .rejects.toEqual(new GrpcError(GrpcStatus.UNAVAILABLE, 'Not available during server rendering'));
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('keeps server: true from the config in the browser', () => {
        TestBed.configureTestingModule({ providers: [provideNgGoRpc({ server: true })] });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((TestBed.inject(NG_GO_RPC_CLIENT) as any)['server']).toBe(true);
    });

    it('disconnects the client when its injector is destroyed', () => {
        TestBed.configureTestingModule({
            providers: [provideNgGoRpc()],
        });

        const client = TestBed.inject(NG_GO_RPC_CLIENT);
        const disconnect = vi.spyOn(client, 'disconnect').mockReturnValue(undefined);
        TestBed.resetTestingModule();
        expect(disconnect).toHaveBeenCalled();
    });
});
