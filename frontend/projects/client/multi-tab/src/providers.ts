import {DestroyRef, EnvironmentProviders, inject, makeEnvironmentProviders, PLATFORM_ID} from '@angular/core';
import {NG_GO_RPC_CLIENT, NG_GO_RPC_CONFIG, NgGoRpcConfig} from 'nggorpc';
import {MultiTabOptions, MultiTabRpcClient} from './multi-tab-client';

/**
 * Like `provideNgGoRpc()`, but `NG_GO_RPC_CLIENT` resolves to a
 * `MultiTabRpcClient`: the tabs of the origin share one connection. The app
 * calls `connect(url)` in every tab as before.
 *
 * In a server render the client is an ordinary single-tab client created
 * with `server: true` (see `NgGoRpcConfig.server`): it never connects and
 * its calls fail at once with `UNAVAILABLE`. It is
 * destroyed (disconnected, lock and channel released) with its injector.
 * `MultiTabRpcClient` is injectable too, e.g. to read `role()`.
 *
 * ```ts
 * providers: [provideNgGoRpcMultiTab({ pingInterval: 15000 }, { channelName: 'my-app-rpc' })]
 * ```
 */
export function provideNgGoRpcMultiTab(config?: NgGoRpcConfig, options?: MultiTabOptions): EnvironmentProviders {
    return makeEnvironmentProviders([
        config ? {provide: NG_GO_RPC_CONFIG, useValue: config} : [],
        {
            provide: MultiTabRpcClient,
            useFactory: () => {
                const server = inject(PLATFORM_ID) === 'server';
                const injected = inject(NG_GO_RPC_CONFIG, {optional: true});
                const client = new MultiTabRpcClient({...injected, server: server || injected?.server === true}, {
                    ...options,
                    enabled: !server && (options?.enabled ?? true),
                });
                inject(DestroyRef).onDestroy(() => client.destroy());
                return client;
            },
        },
        {provide: NG_GO_RPC_CLIENT, useExisting: MultiTabRpcClient},
    ]);
}
