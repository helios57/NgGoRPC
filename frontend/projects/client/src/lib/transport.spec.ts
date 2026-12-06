import type { Mock } from 'vitest';
import { BehaviorSubject, firstValueFrom, from, Observable, of, Subject, toArray } from 'rxjs';
import { map } from 'rxjs/operators';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { WebSocketRpcTransport, ServiceDefinition, MethodDescriptor } from './transport';
import { NgGoRpcClient } from './client';
import { ConnectionState, ResilientStreamContext, RpcClient } from './rpc-client';
import { GrpcStatus } from './errors';

// Mock message types for testing
interface TestRequest {
    name: string;
}

interface TestResponse {
    message: string;
}

interface TestTick {
    count: number;
    timestamp: number;
}

// Mock MessageFns
const mockRequestType = {
    encode: vi.fn().mockName('encode').mockReturnValue({
        finish: vi.fn().mockName('finish').mockReturnValue(new Uint8Array([1, 2, 3]))
    }),
    decode: vi.fn().mockName('decode'),
    fromJSON: vi.fn().mockName('fromJSON'),
    toJSON: vi.fn().mockName('toJSON'),
    create: vi.fn().mockName('create').mockReturnValue({ name: '' }),
    fromPartial: vi.fn().mockName('fromPartial'),
};

const mockResponseType = {
    encode: vi.fn().mockName('encode'),
    decode: vi.fn().mockName('decode').mockReturnValue({ message: 'Hello, World!' }),
    fromJSON: vi.fn().mockName('fromJSON'),
    toJSON: vi.fn().mockName('toJSON'),
    create: vi.fn().mockName('create'),
    fromPartial: vi.fn().mockName('fromPartial'),
};

const mockTickType = {
    encode: vi.fn().mockName('encode'),
    decode: vi.fn().mockName('decode').mockReturnValue({ count: 1, timestamp: 1000 }),
    fromJSON: vi.fn().mockName('fromJSON'),
    toJSON: vi.fn().mockName('toJSON'),
    create: vi.fn().mockName('create').mockReturnValue({}),
    fromPartial: vi.fn().mockName('fromPartial'),
};

// Mock service definition
const mockServiceDef: ServiceDefinition = {
    name: 'TestService',
    fullName: 'test.TestService',
    methods: {
        sayHello: {
            name: 'SayHello',
            requestType: mockRequestType,
            requestStream: false,
            responseType: mockResponseType,
            responseStream: false,
            options: {},
        } as MethodDescriptor<TestRequest, TestResponse>,
        infiniteTicker: {
            name: 'InfiniteTicker',
            requestType: mockTickType,
            requestStream: false,
            responseType: mockTickType,
            responseStream: true,
            options: {},
        } as MethodDescriptor<TestTick, TestTick>,
        uploadThings: {
            name: 'UploadThings',
            requestType: mockRequestType,
            requestStream: true,
            responseType: mockResponseType,
            responseStream: false,
            options: {},
        } as MethodDescriptor<TestRequest, TestResponse>,
    }
};

describe('WebSocketRpcTransport', () => {
    let mockClient: {
        request: Mock<NgGoRpcClient['request']>;
        requestClientStream: Mock<NgGoRpcClient['requestClientStream']>;
    };
    let transport: WebSocketRpcTransport;

    beforeEach(() => {
        mockClient = {
            request: vi.fn<NgGoRpcClient['request']>().mockName('NgGoRpcClient.request'),
            requestClientStream: vi.fn<NgGoRpcClient['requestClientStream']>().mockName('NgGoRpcClient.requestClientStream'),
        };
        transport = new WebSocketRpcTransport(mockClient as unknown as NgGoRpcClient);
        // The mock message types are module-level singletons, so their spies keep
        // counting across specs. Without this reset a toHaveBeenCalledTimes()
        // assertion measures the whole file and its number depends on spec order.
        [mockRequestType, mockResponseType, mockTickType].forEach((type) => {
            Object.values(type).forEach((spy) => (spy as Mock).mockClear());
        });
    });

    it('should create instance', () => {
        expect(transport).toBeTruthy();
    });

    describe('request (typed API)', () => {
        it('should encode request, call client, and decode response', async () => {
            const requestData: TestRequest = { name: 'World' };
            const encodedRequest = new Uint8Array([1, 2, 3]);
            const encodedResponse = new Uint8Array([4, 5, 6]);
            const decodedResponse: TestResponse = { message: 'Hello, World!' };

            (mockRequestType.encode as Mock).mockReturnValue({
                finish: () => encodedRequest
            });
            (mockResponseType.decode as Mock).mockReturnValue(decodedResponse);
            mockClient.request.mockReturnValue(of(encodedResponse));

            transport.request(mockServiceDef, mockServiceDef.methods['sayHello'], requestData).subscribe({
                next: (response) => {
                    expect(mockRequestType.encode).toHaveBeenCalledWith(requestData);
                    expect(mockClient.request).toHaveBeenCalledWith('test.TestService', 'SayHello', encodedRequest, undefined, { kind: 'unary' });
                    expect(mockResponseType.decode).toHaveBeenCalledWith(encodedResponse);
                    expect(response).toEqual(decodedResponse);
                    ;
                }
            });
        });
    });

    describe('clientStream (typed API)', () => {
        it('should encode EVERY message and pass them to requestClientStream in order', async () => {
            const messages: TestRequest[] = [{ name: 'header' }, { name: 'chunk-1' }, { name: 'chunk-2' }];
            const encodedResponse = new Uint8Array([9, 9, 9]);
            const decodedResponse: TestResponse = { message: 'stored' };

            // A distinct encoding per message, so a transport that only sent the first
            // one (the defect this API exists to fix) cannot pass this test.
            (mockRequestType.encode as Mock).mockImplementation((m: TestRequest) => ({
                finish: () => new TextEncoder().encode(m.name),
            }));
            (mockResponseType.decode as Mock).mockReturnValue(decodedResponse);
            mockClient.requestClientStream.mockReturnValue(of(encodedResponse));

            const response = await firstValueFrom(
                transport.clientStream(mockServiceDef, mockServiceDef.methods['uploadThings'], messages, { authorization: 'Bearer t' }),
            );
            expect(mockRequestType.encode).toHaveBeenCalledTimes(3);
            const args = vi.mocked(mockClient.requestClientStream).mock.lastCall!;
            expect(args[0]).toBe('test.TestService');
            expect(args[1]).toBe('UploadThings');
            const sent = args[2] as Uint8Array[];
            expect(sent.length).toBe(3);
            expect(new TextDecoder().decode(sent[0])).toBe('header');
            expect(new TextDecoder().decode(sent[1])).toBe('chunk-1');
            expect(new TextDecoder().decode(sent[2])).toBe('chunk-2');
            expect(args[3]).toEqual({ authorization: 'Bearer t' });
            expect(response).toEqual(decodedResponse);
        });

        it('should REFUSE a unary method — the mirror of the request() guard', () => {
            expect(() => transport.clientStream(mockServiceDef, mockServiceDef.methods['sayHello'], [{ name: 'World' }])).toThrowError(/is not client-streaming/);
            expect(mockClient.requestClientStream).not.toHaveBeenCalled();
        });
    });

    describe('request() refuses a client-streaming method', () => {
        // Calibration: without this guard the call produces a one-message
        // half-closed stream that the server rejects at the application layer.
        it('should throw rather than send one DATA|EOS frame', () => {
            expect(() => transport.request(mockServiceDef, mockServiceDef.methods['uploadThings'], { name: 'header-only' })).toThrowError(/is client-streaming: use clientStream\(\)/);
            expect(mockClient.request).not.toHaveBeenCalled();
        });

        it('should still send a unary method normally (negative control)', async () => {
            (mockRequestType.encode as Mock).mockReturnValue({ finish: () => new Uint8Array([1]) });
            (mockResponseType.decode as Mock).mockReturnValue({ message: 'ok' });
            mockClient.request.mockReturnValue(of(new Uint8Array([2])));
            await firstValueFrom(transport.request(mockServiceDef, mockServiceDef.methods['sayHello'], { name: 'World' }));
            expect(mockClient.request).toHaveBeenCalled();
        });
    });

    describe('requestSignal', () => {
        it('should return a signal with the decoded response', async () => {
            const requestData: TestRequest = { name: 'World' };
            const encodedRequest = new Uint8Array([1, 2, 3]);
            const encodedResponse = new Uint8Array([4, 5, 6]);
            const decodedResponse: TestResponse = { message: 'Hello, World!' };

            (mockRequestType.encode as Mock).mockReturnValue({
                finish: () => encodedRequest
            });
            (mockResponseType.decode as Mock).mockReturnValue(decodedResponse);
            mockClient.request.mockReturnValue(of(encodedResponse));

            TestBed.runInInjectionContext(() => {
                const signal = transport.requestSignal(mockServiceDef, mockServiceDef.methods['sayHello'], requestData);

                expect(signal).toBeDefined();
                // of() emits synchronously, so signal should have value immediately
                setTimeout(() => {
                    expect(signal()).toEqual(decodedResponse);
                    ;
                }, 0);
            });
        });
    });

    describe('metadata support', () => {
        it('should pass metadata to client.request', async () => {
            const requestData: TestRequest = { name: 'World' };
            const encodedRequest = new Uint8Array([1, 2, 3]);
            const encodedResponse = new Uint8Array([4, 5, 6]);
            const decodedResponse: TestResponse = { message: 'Hello, World!' };
            const metadata = { 'x-request-id': 'test-123', 'authorization': 'Bearer token' };

            (mockRequestType.encode as Mock).mockReturnValue({
                finish: () => encodedRequest
            });
            (mockResponseType.decode as Mock).mockReturnValue(decodedResponse);
            mockClient.request.mockReturnValue(of(encodedResponse));

            transport.request(mockServiceDef, mockServiceDef.methods['sayHello'], requestData, metadata).subscribe({
                next: (response) => {
                    expect(mockClient.request).toHaveBeenCalledWith('test.TestService', 'SayHello', encodedRequest, metadata, { kind: 'unary' });
                    expect(response).toEqual(decodedResponse);
                    ;
                }
            });
        });

        it('should work without metadata parameter', async () => {
            const requestData: TestRequest = { name: 'World' };
            const encodedRequest = new Uint8Array([1, 2, 3]);
            const encodedResponse = new Uint8Array([4, 5, 6]);
            const decodedResponse: TestResponse = { message: 'Hello, World!' };

            (mockRequestType.encode as Mock).mockReturnValue({
                finish: () => encodedRequest
            });
            (mockResponseType.decode as Mock).mockReturnValue(decodedResponse);
            mockClient.request.mockReturnValue(of(encodedResponse));

            transport.request(mockServiceDef, mockServiceDef.methods['sayHello'], requestData).subscribe({
                next: (response) => {
                    expect(mockClient.request).toHaveBeenCalledWith('test.TestService', 'SayHello', encodedRequest, undefined, { kind: 'unary' });
                    expect(response).toEqual(decodedResponse);
                    ;
                }
            });
        });

        it('should handle empty metadata object', async () => {
            const requestData: TestRequest = { name: 'World' };
            const encodedRequest = new Uint8Array([1, 2, 3]);
            const encodedResponse = new Uint8Array([4, 5, 6]);
            const decodedResponse: TestResponse = { message: 'Hello, World!' };
            const metadata = {};

            (mockRequestType.encode as Mock).mockReturnValue({
                finish: () => encodedRequest
            });
            (mockResponseType.decode as Mock).mockReturnValue(decodedResponse);
            mockClient.request.mockReturnValue(of(encodedResponse));

            transport.request(mockServiceDef, mockServiceDef.methods['sayHello'], requestData, metadata).subscribe({
                next: (response) => {
                    expect(mockClient.request).toHaveBeenCalledWith('test.TestService', 'SayHello', encodedRequest, metadata, { kind: 'unary' });
                    expect(response).toEqual(decodedResponse);
                    ;
                }
            });
        });
    });

    describe('optional data', () => {
        it('should create empty message when data is undefined', async () => {
            const encodedRequest = new Uint8Array([0]); // Empty message
            const encodedResponse = new Uint8Array([4, 5, 6]);
            const decodedResponse: TestResponse = { message: 'Hello, World!' };

            (mockRequestType.create as Mock).mockReturnValue({});
            (mockRequestType.encode as Mock).mockReturnValue({
                finish: () => encodedRequest
            });
            (mockResponseType.decode as Mock).mockReturnValue(decodedResponse);
            mockClient.request.mockReturnValue(of(encodedResponse));

            transport.request(mockServiceDef, mockServiceDef.methods['sayHello'], undefined).subscribe({
                next: (response) => {
                    expect(mockRequestType.create).toHaveBeenCalled();
                    expect(mockRequestType.encode).toHaveBeenCalledWith({});
                    expect(mockClient.request).toHaveBeenCalledWith('test.TestService', 'SayHello', encodedRequest, undefined, { kind: 'unary' });
                    expect(response).toEqual(decodedResponse);
                    ;
                }
            });
        });
    });
});

describe('WebSocketRpcTransport over any RpcClient', () => {
    type N = { n: number };
    const codec = (): MethodDescriptor<N, N>['requestType'] => ({
        encode: (m: N) => ({ finish: () => new Uint8Array([1, m.n]) }),
        decode: (b: Uint8Array) => ({ n: b[0] }),
        fromJSON: (o: unknown) => o as N,
        toJSON: (m: N) => m,
        create: () => ({ n: 0 }),
        fromPartial: (o: Partial<N>) => ({ n: o.n ?? 0 }),
    });
    const method = (name: string, requestStream: boolean, responseStream: boolean): MethodDescriptor<N, N> =>
        ({ name, requestType: codec(), requestStream, responseType: codec(), responseStream, options: {} });
    const svc: ServiceDefinition = { name: 'S', fullName: 'x.S', methods: {} };
    const unary = method('Unary', false, false);
    const server = method('Server', false, true);
    const upload = method('Upload', true, false);
    const chat = method('Chat', true, true);

    /** A hand-written RpcClient: what a proxy client (e.g. over BroadcastChannel) would be. */
    function fakeClient() {
        const calls: { fn: string; args: unknown[] }[] = [];
        const record = (fn: string) => (...args: unknown[]): Observable<Uint8Array> => {
            calls.push({ fn, args });
            const requests = args.find((a) => a instanceof Observable) as Observable<Uint8Array> | undefined;
            if (requests) {
                return requests.pipe(map((b) => new Uint8Array([b[1]])));
            }
            if (fn === 'resilientStream') {
                const factory = args[2] as (ctx: ResilientStreamContext) => Uint8Array;
                return of(new Uint8Array([factory({ attempt: 3 })[1]]));
            }
            return of(new Uint8Array([7]));
        };
        const client: RpcClient = {
            request: record('request'),
            requestClientStream: record('requestClientStream'),
            requestStream: record('requestStream'),
            resilientStream: record('resilientStream'),
            connectionState: signal(ConnectionState.Connected),
            connectionState$: new BehaviorSubject(ConnectionState.Connected),
            reconnectAttempt: signal(0),
            lastError: signal(null),
            authFailure$: new Subject(),
        };
        return { client, calls };
    }

    it('streams an Observable of requests through requestStream for client-streaming methods', async () => {
        const { client, calls } = fakeClient();
        const out = await firstValueFrom(new WebSocketRpcTransport(client).clientStream(svc, upload, from([{ n: 5 }, { n: 6 }])).pipe(toArray()));
        expect(out).toEqual([{ n: 5 }, { n: 6 }]);
        expect(calls[0].fn).toBe('requestStream');
        expect(calls[0].args.slice(0, 2)).toEqual(['x.S', 'Upload']);
        expect(calls[0].args[4]).toEqual({ kind: 'client_streaming' });
    });

    it('marks an Observable sent through clientStream() to a bidi method as bidi', () => {
        const { client, calls } = fakeClient();
        new WebSocketRpcTransport(client).clientStream(svc, chat, of({ n: 1 }), { 'x-a': '1' }).subscribe();
        expect(calls[0].args[3]).toEqual({ 'x-a': '1' });
        expect(calls[0].args[4]).toEqual({ kind: 'bidi_streaming' });
    });

    it('bidiStream encodes each request and decodes each response', async () => {
        const { client, calls } = fakeClient();
        const out = await firstValueFrom(new WebSocketRpcTransport(client).bidiStream(svc, chat, from([{ n: 8 }, { n: 9 }])).pipe(toArray()));
        expect(out).toEqual([{ n: 8 }, { n: 9 }]);
        expect(calls[0].args[4]).toEqual({ kind: 'bidi_streaming' });
    });

    it('bidiStream refuses methods that are not bidirectional', () => {
        const transport = new WebSocketRpcTransport(fakeClient().client);
        expect(() => transport.bidiStream(svc, upload, of({ n: 1 }))).toThrow(/x\.S\/Upload is not bidirectional-streaming/);
        expect(() => transport.bidiStream(svc, server, of({ n: 1 }))).toThrow(/not bidirectional-streaming/);
    });

    it('resilientStream encodes what the factory builds, per attempt', async () => {
        const { client, calls } = fakeClient();
        const seen: number[] = [];
        const out = await firstValueFrom(new WebSocketRpcTransport(client).resilientStream(svc, server, (ctx) => {
            seen.push(ctx.attempt);
            return { n: 40 + ctx.attempt };
        }, { retryOn: [GrpcStatus.UNAVAILABLE] }));
        expect(out).toEqual({ n: 43 });
        expect(seen).toEqual([3]);
        expect(calls[0].args[3]).toEqual({ retryOn: [GrpcStatus.UNAVAILABLE] });
    });

    it('resilientStream refuses methods that are not server-streaming', () => {
        const transport = new WebSocketRpcTransport(fakeClient().client);
        expect(() => transport.resilientStream(svc, unary, () => ({ n: 1 }))).toThrow(/x\.S\/Unary is not server-streaming/);
        expect(() => transport.resilientStream(svc, chat, () => ({ n: 1 }))).toThrow(/not server-streaming/);
    });

    it('request() tells the client whether the method streams responses', () => {
        const { client, calls } = fakeClient();
        const transport = new WebSocketRpcTransport(client);
        transport.request(svc, server, { n: 1 }).subscribe();
        transport.request(svc, unary, { n: 1 }).subscribe();
        expect(calls.map((c) => c.args[4])).toEqual([{ kind: 'server_streaming' }, { kind: 'unary' }]);
    });
});
