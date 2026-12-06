import {afterEach, describe, expect, it} from 'vitest';
import {createEnvironmentInjector, EnvironmentInjector, Injector, PLATFORM_ID, signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {Observable, of, Subject, throwError} from 'rxjs';
import {GrpcError, GrpcStatus} from 'nggorpc';
import {rpcSignal} from 'nggorpc/signals';

/** A controllable call: one Subject per issue, with its request and whether it is still subscribed. */
class Calls<T, R = void> {
    readonly issued: { request: R; subject: Subject<T>; active: boolean }[] = [];

    readonly call = (request: R): Observable<T> => new Observable<T>((observer) => {
        const entry = {request, subject: new Subject<T>(), active: true};
        this.issued.push(entry);
        const sub = entry.subject.subscribe(observer);
        return () => {
            entry.active = false;
            sub.unsubscribe();
        };
    });

    get last() {
        return this.issued[this.issued.length - 1];
    }
}

function run<T>(fn: () => T): T {
    return TestBed.runInInjectionContext(fn);
}

describe('rpcSignal', () => {
    afterEach(() => TestBed.resetTestingModule());

    it('issues the call when effects run and follows a unary call to completion', () => {
        const calls = new Calls<number>();
        const ref = run(() => rpcSignal(() => calls.call()));

        expect(ref.status()).toBe('idle');
        expect(calls.issued.length).toBe(0);

        TestBed.tick();
        expect(calls.issued.length).toBe(1);
        expect(ref.status()).toBe('loading');
        expect(ref.isActive()).toBe(true);
        expect(ref.value()).toBeUndefined();

        calls.last.subject.next(42);
        expect(ref.status()).toBe('streaming');
        expect(ref.value()).toBe(42);

        calls.last.subject.complete();
        expect(ref.status()).toBe('complete');
        expect(ref.isActive()).toBe(false);
        expect(ref.value()).toBe(42);
        expect(ref.error()).toBeUndefined();
    });

    it('keeps the latest message of a stream', () => {
        const calls = new Calls<string>();
        const ref = run(() => rpcSignal({call: () => calls.call()}));
        TestBed.tick();
        calls.last.subject.next('a');
        calls.last.subject.next('b');
        expect(ref.value()).toBe('b');
        expect(ref.status()).toBe('streaming');
    });

    it('handles a call that completes synchronously', () => {
        const ref = run(() => rpcSignal(() => of(1, 2)));
        TestBed.tick();
        expect(ref.value()).toBe(2);
        expect(ref.status()).toBe('complete');
        ref.cancel();
        expect(ref.status()).toBe('complete');
    });

    it('re-issues the call when the request changes, cancelling the previous one', () => {
        const id = signal(1);
        const calls = new Calls<string, { id: number }>();
        const ref = run(() => rpcSignal({request: () => ({id: id()}), call: calls.call}));
        TestBed.tick();
        expect(calls.last.request).toEqual({id: 1});
        calls.last.subject.next('one');

        id.set(2);
        TestBed.tick();
        expect(calls.issued.length).toBe(2);
        expect(calls.issued[0].active).toBe(false);
        expect(calls.last.request).toEqual({id: 2});
        expect(ref.status()).toBe('loading');
        expect(ref.value()).toBeUndefined();

        // A late emission of the cancelled call cannot reach the signal.
        calls.issued[0].subject.next('stale');
        expect(ref.value()).toBeUndefined();
        calls.last.subject.next('two');
        expect(ref.value()).toBe('two');
    });

    it('is idle while the request is undefined', () => {
        const id = signal<number | undefined>(undefined);
        const calls = new Calls<string, number>();
        const ref = run(() => rpcSignal({request: id, call: calls.call}));
        TestBed.tick();
        expect(calls.issued.length).toBe(0);
        expect(ref.status()).toBe('idle');
        expect(ref.reload()).toBe(false);

        id.set(7);
        TestBed.tick();
        expect(calls.last.request).toBe(7);
        calls.last.subject.next('x');

        id.set(undefined);
        TestBed.tick();
        expect(calls.last.active).toBe(false);
        expect(ref.status()).toBe('idle');
        expect(ref.value()).toBeUndefined();
    });

    it('folds a stream with accumulate, from initialValue on every call', () => {
        const calls = new Calls<number>();
        const ref = run(() => rpcSignal({
            call: () => calls.call(),
            accumulate: (sum: number, n: number) => sum + n,
            initialValue: 0,
        }));
        expect(ref.value()).toBe(0);
        TestBed.tick();
        calls.last.subject.next(2);
        calls.last.subject.next(3);
        expect(ref.value()).toBe(5);

        expect(ref.reload()).toBe(true);
        expect(calls.issued[0].active).toBe(false);
        expect(ref.value()).toBe(0);
        calls.last.subject.next(10);
        expect(ref.value()).toBe(10);
    });

    it('reports an accumulator that throws as the call error', () => {
        const calls = new Calls<number>();
        const boom = new Error('reducer');
        const ref = run(() => rpcSignal({
            call: () => calls.call(),
            accumulate: (): number => {
                throw boom;
            },
            initialValue: 0,
        }));
        TestBed.tick();
        calls.last.subject.next(1);
        expect(ref.status()).toBe('error');
        expect(ref.error()).toBe(boom);
    });

    it('keeps the last value when the call fails', () => {
        const calls = new Calls<string>();
        const ref = run(() => rpcSignal(() => calls.call()));
        TestBed.tick();
        calls.last.subject.next('kept');
        const error = new GrpcError(GrpcStatus.UNAVAILABLE, 'Connection lost');
        calls.last.subject.error(error);
        expect(ref.status()).toBe('error');
        expect(ref.error()).toBe(error);
        expect(ref.value()).toBe('kept');

        // reload() clears the error and keeps the value until the next message.
        expect(ref.reload()).toBe(true);
        expect(ref.error()).toBeUndefined();
        expect(ref.status()).toBe('loading');
        expect(ref.value()).toBe('kept');
    });

    it('reports a call that throws when issued', () => {
        const error = new Error('client-streaming method passed to request()');
        const ref = run(() => rpcSignal((): Observable<number> => {
            throw error;
        }));
        TestBed.tick();
        expect(ref.status()).toBe('error');
        expect(ref.error()).toBe(error);
    });

    it('reports an Observable that errors at once', () => {
        const ref = run(() => rpcSignal(() => throwError(() => 'nope')));
        TestBed.tick();
        expect(ref.status()).toBe('error');
        expect(ref.error()).toBe('nope');
    });

    it('cancel() unsubscribes and goes idle, keeping the value; reload() issues again', () => {
        const calls = new Calls<number>();
        const ref = run(() => rpcSignal(() => calls.call()));
        TestBed.tick();
        ref.cancel();
        expect(ref.status()).toBe('idle');

        expect(ref.reload()).toBe(true);
        calls.last.subject.next(1);
        ref.cancel();
        expect(calls.last.active).toBe(false);
        expect(ref.status()).toBe('idle');
        expect(ref.value()).toBe(1);

        // Nothing changed, so the effect does not issue it again by itself.
        TestBed.tick();
        expect(calls.issued.length).toBe(2);
    });

    it('does not issue twice when reload() runs before the first effect', () => {
        const calls = new Calls<number>();
        const ref = run(() => rpcSignal(() => calls.call()));
        expect(ref.reload()).toBe(true);
        TestBed.tick();
        expect(calls.issued.length).toBe(1);
        expect(calls.last.active).toBe(true);
    });

    it('does not track signals read inside the call', () => {
        const other = signal(0);
        const calls = new Calls<number>();
        run(() => rpcSignal(() => {
            other();
            return calls.call();
        }));
        TestBed.tick();
        other.set(1);
        TestBed.tick();
        expect(calls.issued.length).toBe(1);
    });

    it('cancels the call when its injector is destroyed', () => {
        const calls = new Calls<number>();
        const child = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
        rpcSignal(() => calls.call(), {injector: child});
        TestBed.tick();
        expect(calls.last.active).toBe(true);
        child.destroy();
        expect(calls.last.active).toBe(false);
    });

    it('works outside an injection context with an injector, and not without', () => {
        const calls = new Calls<number>();
        expect(() => rpcSignal(() => calls.call())).toThrow();
        const ref = rpcSignal({call: () => calls.call(), injector: TestBed.inject(Injector)});
        TestBed.tick();
        expect(ref.status()).toBe('loading');
    });

    it('never issues the call on the server', () => {
        TestBed.configureTestingModule({providers: [{provide: PLATFORM_ID, useValue: 'server'}]});
        const calls = new Calls<number>();
        const ref = run(() => rpcSignal(() => calls.call()));
        TestBed.tick();
        expect(calls.issued.length).toBe(0);
        expect(ref.status()).toBe('idle');
        expect(ref.reload()).toBe(false);
    });
});
