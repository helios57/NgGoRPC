/*
 * Public API Surface of nggorpc/signals
 */

export { injectConnection } from './src/connection';
export type { ConnectionSource, RpcConnection } from './src/connection';
export { rpcSignal } from './src/rpc-signal';
export type { RpcSignalAccumulate, RpcSignalOptions, RpcSignalRef, RpcStatus } from './src/rpc-signal';
