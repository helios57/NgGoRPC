/*
 * Public API Surface of nggorpc/ngrx (requires @ngrx/signals)
 */

export { withRpcConnection, withRpcStream } from './src/features';
export type {
  RpcConnectionProps,
  RpcStreamConfig,
  RpcStreamMethods,
  RpcStreamReduce,
  RpcStreamState,
  WithRpcConnectionOptions,
} from './src/features';
