import {isObservable, Observable} from 'rxjs';
import {map} from 'rxjs/operators';
import {toSignal, ToSignalOptions} from '@angular/core/rxjs-interop';
import {Signal} from '@angular/core';
import {ResilientStreamContext, ResilientStreamOptions, RpcClient} from './rpc-client';

/**
 * Represents a message type with encoding/decoding capabilities
 */
export interface MessageFns<T> {
  encode(message: T, writer?: unknown): { finish(): Uint8Array };

  /**
   * Decode a wire-format message. ts-proto generates `decode(input: BinaryReader | Uint8Array, …)`,
   * which satisfies this narrower signature — the transport only ever hands it the raw bytes that
   * came off the socket, so declaring the wider union here would buy nothing and cost the type.
   */
  decode(input: Uint8Array, length?: number): T;

  fromJSON(object: unknown): T;

  toJSON(message: T): unknown;

  create(base?: Partial<T>): T;

  fromPartial(object: Partial<T>): T;
}

/**
 * Represents a method descriptor in a service definition
 */
export interface MethodDescriptor<TRequest, TResponse> {
  name: string;
  requestType: MessageFns<TRequest>;
  requestStream: boolean;
  responseType: MessageFns<TResponse>;
  responseStream: boolean;
  options: Record<string, unknown>;
}

/**
 * Represents a service definition with methods
 */
export interface ServiceDefinition {
  name: string;
  fullName: string;
  methods: Record<string, MethodDescriptor<unknown, unknown>>;
}

/**
 * Rpc interface compatible with ts-proto generated clients
 */
export interface Rpc {
  request(
    service: string,
    method: string,
    data: Uint8Array,
    metadata?: Record<string, string>
  ): Observable<Uint8Array>;
}

/**
 * Typed calls over an `RpcClient`: encodes requests and decodes responses with
 * the ts-proto method descriptors, and refuses a method of the wrong kind
 * (which would otherwise fail at the server's application layer).
 */
export class WebSocketRpcTransport {
  constructor(private client: RpcClient) {
  }

  /**
   * Makes an RPC request using the typed API with service definition and method descriptor.
   * Automatically encodes the request and decodes the response.
   *
   * @param service - The service definition
   * @param method - The method descriptor from the service definition
   * @param data - The request data (optional, will use empty message if not provided)
   * @param metadata - Optional metadata headers to send with the request (e.g., authorization, request-id)
   * @returns An Observable that emits the decoded response
   */
  request<TRequest, TResponse>(
    service: ServiceDefinition,
    method: MethodDescriptor<TRequest, TResponse>,
    data?: TRequest,
    metadata?: Record<string, string>
  ): Observable<TResponse> {
    // A client-streaming method sent through here reaches the server as a
    // single DATA|EOS frame — a syntactically valid stream carrying one message
    // and then half-close. The server rejects it at the APPLICATION layer
    // ("chunk before header", "no body"), so the mistake surfaces as a puzzling
    // per-RPC error rather than as a wiring bug.
    // Refuse it here, where the method descriptor still says what the method is.
    if (method.requestStream) {
      throw new Error(
        `${service.fullName}/${method.name} is client-streaming: use clientStream(), not request(). ` +
        'request() emits exactly one DATA|EOS frame, which the server sees as a one-message half-closed stream.'
      );
    }

    // Encode request data if provided, otherwise use empty message
    let encodedData: Uint8Array;
    if (data !== undefined) {
      encodedData = method.requestType.encode(data).finish();
    } else {
      // Create empty message
      const emptyMessage = method.requestType.create({});
      encodedData = method.requestType.encode(emptyMessage).finish();
    }

    const kind = method.responseStream ? 'server_streaming' : 'unary';
    return this.client.request(service.fullName, method.name, encodedData, metadata, {kind}).pipe(
      map((responseData: Uint8Array) => method.responseType.decode(responseData))
    );
  }

  /**
   * Makes a CLIENT-STREAMING RPC using the typed API.
   *
   * With an array, every message is encoded and the whole frame sequence is
   * queued as one unit (the last DATA frame carries EOS), so a call issued
   * while the socket is still connecting is flushed exactly once and in order.
   * With an Observable, each message is sent as it is emitted and completion
   * half-closes the call (see `RpcClient.requestStream`).
   *
   * @param service - The service definition
   * @param method - The method descriptor; MUST have requestStream === true
   * @param messages - The request messages, in order
   * @param metadata - Optional metadata headers (e.g. authorization)
   * @returns An Observable that emits the decoded response
   */
  clientStream<TRequest, TResponse>(
    service: ServiceDefinition,
    method: MethodDescriptor<TRequest, TResponse>,
    messages: readonly TRequest[] | Observable<TRequest>,
    metadata?: Record<string, string>
  ): Observable<TResponse> {
    // The mirror of the guard in request(): fanning a unary method out over
    // several DATA frames is just as wrong, and just as invisible on the wire.
    if (!method.requestStream) {
      throw new Error(
        `${service.fullName}/${method.name} is not client-streaming: use request(), not clientStream().`
      );
    }

    const resp$ = isObservable(messages)
      ? this.client.requestStream(service.fullName, method.name, this.encodeAll(method, messages), metadata, {
        kind: method.responseStream ? 'bidi_streaming' : 'client_streaming',
      })
      : this.client.requestClientStream(
        service.fullName,
        method.name,
        messages.map((message) => method.requestType.encode(message).finish()),
        metadata
      );
    return resp$.pipe(map((responseData: Uint8Array) => method.responseType.decode(responseData)));
  }

  /**
   * Makes a BIDIRECTIONAL-STREAMING RPC using the typed API: each request is
   * encoded and sent as it is emitted, each response decoded as it arrives.
   * Completion of `requests` half-closes the call; an error in it, or
   * unsubscribing the result, cancels the call.
   *
   * @param method - The method descriptor; MUST stream in both directions
   */
  bidiStream<TRequest, TResponse>(
    service: ServiceDefinition,
    method: MethodDescriptor<TRequest, TResponse>,
    requests: Observable<TRequest>,
    metadata?: Record<string, string>
  ): Observable<TResponse> {
    if (!method.requestStream || !method.responseStream) {
      throw new Error(`${service.fullName}/${method.name} is not bidirectional-streaming: use bidiStream() only for those.`);
    }
    return this.client
      .requestStream(service.fullName, method.name, this.encodeAll(method, requests), metadata, {kind: 'bidi_streaming'})
      .pipe(map((responseData: Uint8Array) => method.responseType.decode(responseData)));
  }

  /**
   * A typed `RpcClient.resilientStream`: a server stream re-issued after the
   * connection was lost and restored, each time with a fresh request from
   * `requestFactory` (e.g. carrying the last sequence number the app has seen).
   *
   * @param method - The method descriptor; MUST be server-streaming only
   */
  resilientStream<TRequest, TResponse>(
    service: ServiceDefinition,
    method: MethodDescriptor<TRequest, TResponse>,
    requestFactory: (ctx: ResilientStreamContext) => TRequest,
    options?: ResilientStreamOptions
  ): Observable<TResponse> {
    if (method.requestStream || !method.responseStream) {
      throw new Error(`${service.fullName}/${method.name} is not server-streaming: resilientStream() re-issues server streams only.`);
    }
    return this.client
      .resilientStream(
        service.fullName,
        method.name,
        (ctx) => method.requestType.encode(requestFactory(ctx)).finish(),
        options
      )
      .pipe(map((responseData: Uint8Array) => method.responseType.decode(responseData)));
  }

  private encodeAll<TRequest>(method: MethodDescriptor<TRequest, unknown>, requests: Observable<TRequest>): Observable<Uint8Array> {
    return requests.pipe(map((message) => method.requestType.encode(message).finish()));
  }

  /**
   * Makes an RPC request and returns the response as an Angular Signal.
   * This method automatically encodes the request and decodes the response.
   *
   * @param service - The service definition
   * @param method - The method descriptor from the service definition
   * @param data - The request data (optional, will use empty message if not provided)
   * @param options - Options for toSignal conversion (optional)
   * @returns A Signal that emits the decoded response
   */
  requestSignal<TRequest, TResponse>(
    service: ServiceDefinition,
    method: MethodDescriptor<TRequest, TResponse>,
    data?: TRequest,
    // Deliberately the narrow overload: this method always returns `TResponse | undefined`, so it
    // cannot accept `requireSync`/`initialValue` — those change toSignal's return type to a
    // non-undefined `Signal<TResponse>` and the old `ToSignalOptions<unknown>` signature let a
    // caller pass them and be handed a lying type.
    options?: ToSignalOptions<TResponse | undefined> & { initialValue?: undefined; requireSync?: false }
  ): Signal<TResponse | undefined> {
    const observable = this.request(service, method, data);
    return options ? toSignal(observable, options) : toSignal(observable);
  }
}
