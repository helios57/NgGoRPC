import {Observable, Subscription} from 'rxjs';
import {GrpcError, GrpcStatus} from './errors';
import {ConnectionState, ResilientStreamContext, ResilientStreamOptions, RpcClient} from './rpc-client';

/**
 * A server stream that re-issues itself after a retryable error, with a fresh
 * request from `requestFactory` each time. Built on the public `RpcClient`
 * surface only, so every implementation of it can share this.
 *
 * Re-issues only while the client is going to (re)connect — `Connecting`,
 * `Reconnecting` or `Connected` — and only for a `GrpcError` whose code is in
 * `retryOn`. A request issued while the socket is down queues and is sent once
 * it opens, so a stream lost with its connection is re-issued once, not once
 * per failed attempt. After a stream-level failure on a live connection (the
 * server answered UNAVAILABLE), re-issues back off with `delay`.
 *
 * Exported (as `createResilientStream`) for other `RpcClient` implementations,
 * so their `resilientStream` behaves exactly like `NgGoRpcClient`'s.
 *
 * @param delay - the wait before re-issue `n` (1, 2, …) of a run of failures
 *                with no message in between. The first re-issue is immediate.
 *                Default: `min(30000, 1000 * 2^(n-1))`, the client's default backoff.
 */
export function resilientStream(
    client: Pick<RpcClient, 'request' | 'connectionState'>,
    service: string,
    method: string,
    requestFactory: (ctx: ResilientStreamContext) => Uint8Array,
    options: ResilientStreamOptions | undefined,
    delay: (failures: number) => number = defaultResilientDelay
): Observable<Uint8Array> {
    const retryOn = options?.retryOn ?? [GrpcStatus.UNAVAILABLE];
    return new Observable<Uint8Array>((observer) => {
        let attempt = 0;
        /** Consecutive failures without a message in between. */
        let failures = 0;
        /** Bumped per issue; a late callback of a superseded call is ignored. */
        let generation = 0;
        let inner: Subscription | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const retrying = () => {
            const state = client.connectionState();
            return state !== ConnectionState.Disconnected && state !== ConnectionState.AuthFailed;
        };

        const issue = (lastError?: unknown) => {
            timer = null;
            if (lastError !== undefined && !retrying()) {
                // disconnect() or an auth failure while the re-issue waited.
                observer.error(lastError);
                return;
            }
            const mine = ++generation;
            let data: Uint8Array;
            try {
                data = requestFactory({attempt});
            } catch (err) {
                observer.error(err);
                return;
            }
            const sub = client.request(service, method, data, options?.metadata, {kind: 'server_streaming', attempt}).subscribe({
                next: (message) => {
                    failures = 0;
                    observer.next(message);
                },
                complete: () => observer.complete(),
                error: (err: unknown) => {
                    if (mine !== generation) {
                        return;
                    }
                    inner = null;
                    if (!(err instanceof GrpcError) || !retryOn.includes(err.code) || !retrying()) {
                        observer.error(err);
                        return;
                    }
                    attempt++;
                    const wait = failures === 0 ? 0 : Math.max(1, delay(failures));
                    failures++;
                    if (wait === 0) {
                        issue();
                    } else {
                        timer = setTimeout(() => issue(err), wait);
                    }
                },
            });
            // A call that ended synchronously (and possibly re-issued itself
            // already) leaves nothing to hold on to.
            if (mine === generation && !sub.closed) {
                inner = sub;
            }
        };

        issue();
        return () => {
            generation++;
            if (timer !== null) {
                clearTimeout(timer);
            }
            inner?.unsubscribe();
        };
    });
}

/** The client's default reconnect backoff: min(30 s, 1 s * 2^(n-1)). */
function defaultResilientDelay(failures: number): number {
    return Math.min(30000, 1000 * Math.pow(2, failures - 1));
}
