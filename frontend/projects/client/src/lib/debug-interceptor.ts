import {Observable} from 'rxjs';
import {tap} from 'rxjs/operators';
import {GrpcError, GrpcStatus} from './errors';
import {RpcInterceptor} from './rpc-client';

export interface DebugInterceptorOptions {
    /** Where lines go (default: `console.debug`). */
    log?: (line: string) => void;
}

/**
 * A development interceptor that logs every call: its start (path, kind,
 * re-issue number and metadata KEYS), and its end (final gRPC status, duration,
 * and message counts and bytes in both directions).
 *
 * It never logs metadata values or payload contents, which may carry
 * credentials or personal data — only keys and sizes.
 *
 * In a production build (`ngDevMode` false) it is a pass-through, and the
 * logging code is removed by the optimiser. The core never references it, so
 * an app that does not use it does not ship it.
 *
 * ```ts
 * new NgGoRpcClient({ interceptors: [debugInterceptor()] })
 * ```
 */
export function debugInterceptor(options?: DebugInterceptorOptions): RpcInterceptor {
    if (typeof ngDevMode === 'undefined' || !ngDevMode) {
        return (info, next) => next(info);
    }
    const log = options?.log ?? ((line: string) => console.debug(line));
    return (info, next) => new Observable<Uint8Array>((observer) => {
        const started = performance.now();
        let sent = 0;
        let sentBytes = 0;
        let received = 0;
        let receivedBytes = 0;
        let ended = false;
        const label = `${info.path} (${info.kind}${info.attempt > 0 ? `, re-issue ${info.attempt}` : ''})`;
        log(`[nggorpc] -> ${label} metadata keys: [${Object.keys(info.metadata).join(', ')}]`);
        const end = (status: string) => {
            ended = true;
            const ms = Math.round(performance.now() - started);
            log(`[nggorpc] <- ${label} ${status} in ${ms} ms; ` +
                `sent ${sent} msg / ${sentBytes} B, received ${received} msg / ${receivedBytes} B`);
        };
        const requests = info.requests.pipe(tap((message) => {
            sent++;
            sentBytes += message.length;
        }));
        const sub = next({...info, requests}).subscribe({
            next: (message) => {
                received++;
                receivedBytes += message.length;
                observer.next(message);
            },
            error: (err: unknown) => {
                end(err instanceof GrpcError
                    ? `${GrpcStatus[err.code] ?? 'status'} (${err.code})`
                    : `failed (${err instanceof Error ? err.name : typeof err})`);
                observer.error(err);
            },
            complete: () => {
                end('OK (0)');
                observer.complete();
            },
        });
        return () => {
            sub.unsubscribe();
            if (!ended) {
                end('cancelled by the caller');
            }
        };
    });
}
