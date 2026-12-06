import { DestroyRef, makeEnvironmentProviders, inject, InjectionToken, PLATFORM_ID } from '@angular/core';
import { NgGoRpcClient, NgGoRpcClientApi, NgGoRpcConfig } from './client';

/**
 * Injection token for the app's client: an `NgGoRpcClient` from
 * `provideNgGoRpc()`, or a `MultiTabRpcClient` from `provideNgGoRpcMultiTab()`
 * (`nggorpc/multi-tab`). Both have the same public API.
 */
export const NG_GO_RPC_CLIENT = new InjectionToken<NgGoRpcClientApi>('NG_GO_RPC_CLIENT');

/**
 * Injection token for NgGoRpcConfig
 */
export const NG_GO_RPC_CONFIG = new InjectionToken<NgGoRpcConfig>('NG_GO_RPC_CONFIG');

/**
 * Factory function to create NgGoRpcClient instance
 * @internal
 */
function createNgGoRpcClient(): NgGoRpcClient {
  const config = inject(NG_GO_RPC_CONFIG, { optional: true });
  // isPlatformServer() without a dependency on @angular/common.
  const server = inject(PLATFORM_ID) === 'server';
  const client = new NgGoRpcClient({ ...config, server: server || config?.server === true });
  // Tie the socket to the injector that owns the client: destroying the app
  // (or a lazily-loaded environment injector) closes it and stops reconnecting.
  inject(DestroyRef).onDestroy(() => client.disconnect());
  return client;
}

/**
 * Provides NgGoRPC client with dependency injection support.
 *
 * This function uses Angular's makeEnvironmentProviders to configure
 * the NgGoRPC client in your application. The client is zoneless (it never
 * touches NgZone) and is disconnected when its injector is destroyed.
 *
 * SSR: in a server render (`PLATFORM_ID` is `'server'`) the client is
 * created with `server: true`: `connect()` does nothing — no socket is opened,
 * even where the runtime has a global `WebSocket` — and calls fail at once
 * with `UNAVAILABLE`, so the same component code runs on both platforms.
 *
 * @param config Optional configuration for the NgGoRPC client
 * @returns Environment providers for NgGoRPC
 *
 * @example
 * ```typescript
 * // In your app.config.ts or main.ts
 * import { provideNgGoRpc } from 'nggorpc';
 *
 * export const appConfig: ApplicationConfig = {
 *   providers: [
 *     provideNgGoRpc({
 *       pingInterval: 30000,
 *       baseReconnectDelay: 1000,
 *       maxReconnectDelay: 30000,
 *       enableLogging: true
 *     }),
 *     // ... other providers
 *   ]
 * };
 * ```
 *
 * @example
 * ```typescript
 * // In your component or service
 * import { inject } from '@angular/core';
 * import { NG_GO_RPC_CLIENT } from 'nggorpc';
 *
 * export class MyComponent {
 *   private client = inject(NG_GO_RPC_CLIENT);
 *
 *   constructor() {
 *     this.client.connect('wss://example.com/ws');
 *   }
 * }
 * ```
 */
export function provideNgGoRpc(config?: NgGoRpcConfig) {
  return makeEnvironmentProviders([
    config ? { provide: NG_GO_RPC_CONFIG, useValue: config } : [],
    {
      provide: NG_GO_RPC_CLIENT,
      useFactory: createNgGoRpcClient
    }
  ]);
}
