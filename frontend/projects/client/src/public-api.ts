/*
 * Public API Surface of client
 */

export { NgGoRpcClient } from './lib/client';
export type { NgGoRpcConfig, NgGoRpcClientApi, CloseInfo, TransportKind, WebTransportFallback } from './lib/client';
export { resilientStream as createResilientStream } from './lib/resilient';
export { ConnectionState } from './lib/rpc-client';
export type {
  ConnectionError,
  ConnectionErrorKind,
  ResilientStreamContext,
  ResilientStreamOptions,
  RpcCallInfo,
  RpcCallKind,
  RpcCallOptions,
  RpcClient,
  RpcInterceptor,
  RpcNext,
} from './lib/rpc-client';
export { debugInterceptor } from './lib/debug-interceptor';
export type { DebugInterceptorOptions } from './lib/debug-interceptor';
export { WebSocketRpcTransport } from './lib/transport';
export type { Rpc, ServiceDefinition, MethodDescriptor, MessageFns } from './lib/transport';
export * from './lib/frame';
export { provideNgGoRpc, NG_GO_RPC_CLIENT, NG_GO_RPC_CONFIG } from './lib/providers';
export { AuthenticationError, GrpcError, GrpcStatus } from './lib/errors';
