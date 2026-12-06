# NgGoRPC Client

Angular client library for NgGoRPC: gRPC over WebSocket, or over WebTransport where available.

## Overview

This library provides the client-side implementation of the NgGoRPC protocol. It handles:
- Connection management (reconnection, keep-alive) over WebSocket, with optional WebTransport
- Protocol framing (serialization/deserialization)
- Stream multiplexing with per-stream flow control
- Integration with `ts-proto` generated code

## Installation

```bash
npm i nggorpc
```

Peer dependencies: `@angular/core` 20 or later and `rxjs` 7.4 or later; `@ngrx/signals` 22 or later
only if you import `nggorpc/ngrx`.

```typescript
import { NgGoRpcClient } from 'nggorpc';
```

Inside the NgGoRPC workspace the demo app imports the same specifier, resolved to the library
source by a path alias in `frontend/tsconfig.json`.

## Usage

### 1. Configuration

The client can be configured with `NgGoRpcConfig`:

```typescript
export interface NgGoRpcConfig {
    /** Keep-alive ping interval in milliseconds (default: 30000) */
    pingInterval?: number;
    /** How long to wait for the PONG to a PING before closing the connection, in ms (default: 5000) */
    pongTimeout?: number;
    /** How long a WebSocket handshake may take before the attempt is abandoned and retried, in ms (default: 10000) */
    connectTimeout?: number;
    /** Base delay for reconnection backoff in milliseconds (default: 1000) */
    baseReconnectDelay?: number;
    /** Maximum delay for reconnection backoff in milliseconds (default: 30000) */
    maxReconnectDelay?: number;
    /** Largest frame payload sent or accepted, in bytes (default: 4194304 = 4MB) */
    maxFrameSize?: number;
    /** Enable debug logging (default: false) */
    enableLogging?: boolean;
    /** Close codes that end in AuthFailed instead of a reconnect (default: [1008, 4401]) */
    nonRetryableCloseCodes?: readonly number[];
    /** Called once each time the client enters AuthFailed. */
    onAuthFailure?: (error: ConnectionError) => void;
    /** Wrap every call, outermost first (default: none). */
    interceptors?: readonly RpcInterceptor[];
    /** Returns the subprotocols to offer (may be async), or null to offer none. */
    subprotocols?: () => readonly string[] | null | PromiseLike<readonly string[] | null>;
    /** Per-stream receive window in bytes (default: 262144); 0 disables per-stream flow control. */
    streamWindowSize?: number;
    /** Use the server's advertised WebTransport endpoint, with WebSocket fallback (default: false). */
    webTransport?: boolean;
    /** Server render: never connect, fail every call UNAVAILABLE (default: false; set by the providers). */
    server?: boolean;
}
```

The numeric options must be finite numbers (`pingInterval`, `pongTimeout`, `connectTimeout` and `maxFrameSize`
at least 1, the others at least 0); anything else makes the constructor throw a `RangeError`.

`maxFrameSize` applies in both directions. A request message larger than it fails its call with
`RESOURCE_EXHAUSTED` before anything is sent. A received frame larger than it is dropped: on
WebSocket the call it belongs to is reset with `FRAME_SIZE_ERROR` (RST code 5) and fails with
`RESOURCE_EXHAUSTED` (a browser cannot close a WebSocket with `1009`); on WebTransport the
session is closed with `1009`.

On every connection the client first sends its hello (`nggorpc-window: N`, or an empty one when
`streamWindowSize` is `0`). Until the server's settings answer it, the client holds back the
end-of-stream of each client stream — it is sent on the stream's last message, or as a bare
end-of-stream frame once the settings have arrived — because a server that has not answered the
hello may not understand a bare end-of-stream (PROTOCOL.md §3.1).

`subprotocols` is a **function**, not an array, because it is evaluated on every connection
attempt — reconnects included. That is what lets a caller offer a rotating credential in the
subprotocol list (the bearer-token-over-WebSocket pattern: a constant the server selects back,
plus a short-lived session id it reads out of the offer). Returning `null` — or omitting the
option, which is what almost every consumer does — offers nothing.

A browser never shows the page the HTTP status of a refused WebSocket handshake: a `401` there
arrives as close code `1006`, indistinguishable from an unreachable server, and is retried. The
place to detect a rejected login is the endpoint that issues the ticket, inside the callback.
Throw (or reject with) an `AuthenticationError` there and the client enters `AuthFailed` instead
of retrying:

```typescript
import { AuthenticationError, GrpcStatus, NgGoRpcClient } from 'nggorpc';

const client = new NgGoRpcClient({
  subprotocols: async () => {
    const res = await fetch('/api/ws-ticket', { method: 'POST', credentials: 'include' });
    if (res.status === 401) throw new AuthenticationError();
    if (res.status === 403) throw new AuthenticationError('Forbidden', GrpcStatus.PERMISSION_DENIED);
    if (!res.ok) throw new Error('ticket endpoint unavailable'); // retried with backoff
    return ['nggorpc.v1', `nggorpc.ticket.${(await res.json()).ticket}`];
  },
  onAuthFailure: () => router.navigate(['/login']),
});
```

Any other error from the callback is retried with backoff. The error's message is never logged
or exposed, so it may mention the ticket.

If the callback offers subprotocols and the server selects **none** of them, a conforming host
fails the handshake itself and the socket never opens: Chromium reports *"Sent non-empty
'Sec-WebSocket-Protocol' header but no response was received"*, `ws` *"Server sent no
subprotocol"*. NgGoRPC retries that with the configured backoff, because from
the page it is indistinguishable from an unreachable server or a rejected credential; it logs
`handshake failed while offering N subprotocol(s)` per attempt (the count, never the values).
**So deploy the server side first:** a client that offers before the server understands the
subprotocol does not fall back to anonymous, it fails to connect.

Should a socket nevertheless open with a selection that was not offered — impossible in a
conforming host, possible in a runtime that skips that step — NgGoRPC fails the connection
permanently instead of handing back an unauthenticated socket: `connectionState$` goes
`Disconnected` (never `Reconnecting`), queued requests fail `UNAVAILABLE`, and the socket is
closed with code `4001`.

`negotiatedSubprotocol()` returns the server's selection while a socket is open, `''` when it
selected nothing, and `null` when no socket is open. The library enforces only that the selection
is one of the offered values; if it matters that the server echoed the *constant* and not the
credential, assert that with this accessor — the client is the only party that can see it.

The offered values are never logged, at any `enableLogging` setting.

### 2. Providing the client

`provideNgGoRpc(config?)` registers one client for an injector: `NG_GO_RPC_CLIENT` resolves to
an `NgGoRpcClient` built with `config` (also available as `NG_GO_RPC_CONFIG`), and the client is
disconnected when that injector is destroyed. `provideNgGoRpcMultiTab(config?, options?)` from
`nggorpc/multi-tab` registers a `MultiTabRpcClient` under the same token instead (see below).

```typescript
// app.config.ts
import { ApplicationConfig } from '@angular/core';
import { provideNgGoRpc } from 'nggorpc';

export const appConfig: ApplicationConfig = {
  providers: [provideNgGoRpc({ pingInterval: 15000 })],
};

// any component or service
import { inject } from '@angular/core';
import { NG_GO_RPC_CLIENT } from 'nggorpc';

export class AppComponent {
  private readonly client = inject(NG_GO_RPC_CLIENT);

  constructor() {
    this.client.connect('wss://example.com/rpc');
  }
}
```

**Server-side rendering:** when `PLATFORM_ID` is `'server'`, both providers create a client in
server mode (the `server: true` config option does the same outside Angular): `connect()` and
`reconnect()` do nothing, the state stays `Disconnected`, and every call fails at once with
`UNAVAILABLE` (*Not available during server rendering*). No socket is opened on the server, even
on Node versions that have a global `WebSocket`.

You can also create a client yourself, for example to own its lifecycle in a service. It never
touches `NgZone`; bind results through signals (`toSignal`, `rxResource`, or `patchState` in an
`@ngrx/signals` store).

```typescript
import { Injectable } from '@angular/core';
import { NgGoRpcClient } from 'nggorpc';

@Injectable({ providedIn: 'root' })
export class GrpcService {
  public client: NgGoRpcClient;

  constructor() {
    this.client = new NgGoRpcClient({
      enableLogging: true,
      pingInterval: 15000
    });
    
    // Connect to backend
    this.client.connect('ws://localhost:8080/rpc');
  }
}
```

### 3. Making Requests

Use the client to create a transport for `ts-proto` generated services.

The client is zoneless: nothing it emits triggers change detection on its own, so bind results
to the view through signals.

```typescript
import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { rxResource, takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { MyServiceDefinition, Event } from './generated/myservice'; // Generated by ts-proto
import { GrpcService } from './grpc.service';

@Component({ /* ... */ changeDetection: ChangeDetectionStrategy.OnPush })
export class UserComponent {
  private readonly transport = inject(GrpcService).client.createTransport();
  private readonly destroyRef = inject(DestroyRef);

  readonly userId = signal('123');

  // Unary call that re-runs whenever userId() changes; the previous call is cancelled.
  readonly user = rxResource({
    params: () => ({ userId: this.userId() }),
    stream: ({ params }) =>
      this.transport.request(MyServiceDefinition, MyServiceDefinition.methods.getUser, params),
  });

  // Server-streaming call: latest value as a signal, unsubscribed on destroy.
  readonly lastEvent = toSignal(
    this.transport.request(MyServiceDefinition, MyServiceDefinition.methods.streamEvents, { topic: 'updates' }),
  );

  upload(firstChunk: Uint8Array, secondChunk: Uint8Array): void {

    // Client-streaming call: every message is sent as its own DATA frame and the
    // last one carries EOS (the half-close the server's RecvMsg loop waits for).
    // request() REFUSES a client-streaming method rather than sending a single
    // frame the server would reject at the application layer.
    this.transport.clientStream(
      MyServiceDefinition,
      MyServiceDefinition.methods.uploadFile,
      [{ header: { name: 'a.png' } }, { chunk: firstChunk }, { chunk: secondChunk }]
    ).pipe(takeUntilDestroyed(this.destroyRef))
     .subscribe(summary => console.log('Uploaded:', summary));
  }
}
```

`transport.requestSignal(...)` is a shorthand for `toSignal(transport.request(...))`. Like
`toSignal`, it needs an injection context: call it in a field initializer or constructor, or pass
`{ injector }` when calling it from an event handler.

Every call is cold: nothing is sent until it is subscribed, and each subscription is a new call.
Unsubscribing a running call cancels it on the server (`RST_STREAM` with `CANCEL`). Calls made
while the connection is down are queued and sent, in subscription order, once it is up.

#### Streaming requests incrementally

`clientStream()` also takes an `Observable` of requests, and `bidiStream()` takes one for
bidirectional methods:

```typescript
const outgoing = new Subject<ChatMessage>();
const replies = this.transport.bidiStream(ChatDefinition, ChatDefinition.methods.chat, outgoing);
replies.subscribe((reply) => console.log(reply.text));
outgoing.next({ text: 'hello' });
outgoing.complete(); // half-close: the server's Recv() returns io.EOF
```

On the wire (the untyped form is `client.requestStream(service, method, requests$, metadata?)`):

- `HEADERS` goes out on subscription, after any calls already queued.
- Each emission is one `DATA` frame, paced by per-stream flow control. Emissions made before the
  call could be sent are buffered and sent in order.
- Completion sends a bare `EOS` frame (flags `0x10`, empty payload). Requests that complete
  synchronously put `EOS` on their last `DATA` frame instead.
- An error from the requests cancels the call with `RST_STREAM` (`CANCEL`) and fails the result
  with that error. Unsubscribing the result cancels the call and unsubscribes the requests.
- A lost connection fails the result with `UNAVAILABLE` and unsubscribes the requests.

#### Server streams that survive reconnects

`resilientStream()` re-issues a server-streaming call when it fails with a retryable status
(by default only `UNAVAILABLE`, i.e. a lost connection) while the client is connecting,
reconnecting or connected. It stops, and passes the error on, after `disconnect()`, in
`AuthFailed`, or on any other status. The request is built by a factory each time, so it can
resume where the last call left off. With a server that accepts the last sequence number seen:

```typescript
let lastSeenSeq = 0;
this.transport.resilientStream(
  FeedDefinition,
  FeedDefinition.methods.watch,
  ({ attempt }) => ({ topic: 'orders', lastSeenSeq }), // attempt: 0, then 1, 2, … per re-issue
).subscribe((event) => {
  lastSeenSeq = event.seq;
  apply(event);
});
```

The first re-issue after a failure is immediate (and queues until the connection is back);
repeated failures without a message in between back off like reconnects. A server that shuts
down gracefully resets its streams with `UNAVAILABLE` just before it closes the connection, so
the immediate re-issue can reach the closing server and be refused; the next one follows the
reconnect. Every re-issue builds its request from the factory, so it starts from the latest
position. Unsubscribing cancels the running call and any pending re-issue.

#### Interceptors

An interceptor wraps every call, including each re-issue of a resilient stream. It sees the
service, method, path, call kind (`'unary' | 'server_streaming' | 'client_streaming' |
'bidi_streaming'`), the re-issue `attempt`, the outgoing `requests` and a copy of the metadata,
which it may change:

```typescript
const tenant: RpcInterceptor = (call, next) => {
  call.metadata['x-tenant'] = currentTenant();
  return next(call);
};
const client = new NgGoRpcClient({ interceptors: [tenant, debugInterceptor()] });
```

`debugInterceptor()` logs each call's start, kind, metadata keys, final status, duration and the
message counts and bytes in both directions to `console.debug`. It never logs metadata values or
payloads, and in production builds (`ngDevMode` off) it is a pass-through.

#### `RpcClient`

`RpcClient` is the call and state surface that `NgGoRpcClient` implements: `request`,
`requestClientStream`, `requestStream`, `resilientStream`, `connectionState`, `connectionState$`,
`reconnectAttempt`, `lastError` and `authFailure$`. `WebSocketRpcTransport` accepts any
`RpcClient`, so another implementation (for example one that proxies calls to a shared
connection in another tab) works with the generated clients unchanged.

`NgGoRpcClientApi` is the interface of everything a provided client offers: `RpcClient` plus
`connect`, `disconnect`, `reconnect`, `isConnected`, `negotiatedSubprotocol`, `setAuthToken`,
`createTransport`, `closeEvents$`, `transport` and `webTransportFallback$`. `NG_GO_RPC_CLIENT` is
typed with it, and both `NgGoRpcClient` and `MultiTabRpcClient` implement it.
`createResilientStream(client, service, method, requestFactory, options, delay?)` implements
`resilientStream()` for any `RpcClient`: `options` is `{ metadata?, retryOn? }` or `undefined`,
and `delay(n)` is the wait before the `n`-th re-issue of a run of failures (default
`min(30000, 1000 * 2^(n-1))`).

### 4. Authentication

You can set an authentication token (e.g., JWT) to be sent with every request:

```typescript
this.client.setAuthToken('your-jwt-token');
```

The token will be sent in the `authorization` header as `Bearer <token>`.

## Connection Management

- **connect(url, enableReconnection?)**: Connects to the WebSocket server. Also the way out of
  `AuthFailed` after a new login; it resets the attempt counter.
- **disconnect()**: Closes the connection and stops reconnection attempts.
- **reconnect()**: Gracefully reopens the socket (re-evaluating `subprotocols`); also leaves
  `AuthFailed`.
- **isConnected()**: Returns the current connection status.
- **connectionState**: Signal of the `ConnectionState`: `Connecting` (`'connecting'`, the first
  attempt), `Connected` (`'connected'`), `Reconnecting` (`'reconnecting'`), `Disconnected`
  (`'disconnected'`) or `AuthFailed` (`'auth_failed'`).
- **connectionState$**: The same state as an Observable.
- **reconnectAttempt**: Signal of the number of failed attempts since the last successful
  connection (`0` while connected).
- **lastError**: Signal of the last `ConnectionError` — `{ kind, code, reason, status?, timestamp }`
  with `kind` one of `'closed' | 'auth' | 'subprotocols' | 'negotiation'` — or `null`. It never
  contains credentials or offered subprotocols. `connect()` and `reconnect()` clear it.
- **authFailure$**: Emits the `ConnectionError` each time the client enters `AuthFailed`.
- **closeEvents$**: Every socket close with `{ code, reason, wasClean }`, including the ones the
  client starts (`disconnect()`, `reconnect()`, a failed negotiation with `4001`, a WebTransport
  attempt that falls back).
- **negotiatedSubprotocol()**: The server's subprotocol selection while connected.
- **transport**: Signal of the transport in use (`'websocket'`, `'webtransport'`, or `null` when
  not connected).
- **webTransportFallback$**: Every WebTransport attempt that failed and fell back to WebSocket,
  with `{ url, code }`.
- **setAuthToken(token, { reconnect? })**: Per-request `authorization` metadata.

**Calls and the connection.** A call made while the client is `Connecting` or `Reconnecting`, or
before the first `connect()`, is queued and sent once the socket opens. Once `disconnect()` was
called, or the connection was lost with reconnection off, calls fail at once with `UNAVAILABLE`
(*Not connected*), and the calls still queued at that moment fail the same way. In `AuthFailed`,
calls fail at once with the status that ended the connection (`UNAUTHENTICATED` or
`PERMISSION_DENIED`). A service, method or path that is not of the form `/package.Service/Method`
(letters, digits, `_`, `.` and `-`) fails the call with `INVALID_ARGUMENT` before anything is
sent.

A close with a code in `nonRetryableCloseCodes` (`1008`, a revoked session, and `4401`, a refused
credential, by default) is not retried: running and queued calls fail with `UNAUTHENTICATED`
(`PERMISSION_DENIED` for `4403`, if configured), the state becomes `AuthFailed`, `authFailure$`
emits and `onAuthFailure` is called. The client stays there, through `disconnect()` too, until
`connect()` or `reconnect()`. Pass `nonRetryableCloseCodes: []` to retry every close.

## Signals: `nggorpc/signals`

Signal helpers with no dependency beyond `@angular/core`.

### `injectConnection(client?)`

```typescript
import { injectConnection } from 'nggorpc/signals';

readonly connection = injectConnection(); // NG_GO_RPC_CLIENT, or pass a client
// connection.state, isConnected, isAuthFailed, reconnectAttempt, lastError, transport
```

Returns `RpcConnection`: the client's own `state` (`connectionState`), `reconnectAttempt`,
`lastError` and `transport` signals, plus computed `isConnected` and `isAuthFailed`. Without an
argument it injects `NG_GO_RPC_CLIENT` and needs an injection context; with a client it does not.
For a client without a `transport` signal, `transport` is always `null`.

### `rpcSignal(...)`

Runs a call and exposes it as signals: `value`, `error`, `status` (`'idle' | 'loading' |
'streaming' | 'complete' | 'error'`), `isActive`, plus `reload()` and `cancel()`.

```typescript
import { rpcSignal } from 'nggorpc/signals';

readonly user = rpcSignal({
  request: () => ({ id: this.userId() }),        // reactive; undefined means idle
  call: (req) => this.transport.request(UsersDefinition, UsersDefinition.methods.get, req),
});

readonly events = rpcSignal({
  call: () => this.transport.request(FeedDefinition, FeedDefinition.methods.watch, {}),
  accumulate: (list, event) => [...list, event].slice(-50),
  initialValue: [] as FeedEvent[],
});

readonly ticks = rpcSignal(() => this.transport.request(TickerDefinition, TickerDefinition.methods.watch, {}));
```

- The call is issued from an effect, so it starts on the first change detection, not in the
  constructor. Signals read inside `call` are not tracked; only `request` is.
- When `request` changes, the running call is cancelled and `value` is reset (to `undefined`, or
  `initialValue`). A request of `undefined` cancels the call and goes `idle`.
- `value` is the latest message, or with `accumulate` the fold of all messages of the current
  call, starting from `initialValue` each time. An accumulator that throws fails the call.
- A failed call keeps its last `value` and sets `error` and `status: 'error'`.
- `reload()` cancels and re-issues the call with the current request, keeping `value` until the
  next message (with `accumulate`, `value` restarts from `initialValue`); it returns `false` (and does nothing) while the request is `undefined` or on the
  server. `cancel()` unsubscribes and goes `idle`, keeping `value`.
- The call is cancelled when the injector (the component, usually) is destroyed. Outside an
  injection context pass `{ injector }`.
- In a server render (`PLATFORM_ID` is `'server'`) nothing is issued and the status stays `idle`.

`rxResource()` is not used because it has no status that tells a running stream (`streaming`)
from a finished one (`complete`), and no way to cancel a call without changing its params.

## NgRx Signal Store: `nggorpc/ngrx`

Features for `@ngrx/signals` (22 or later). `@ngrx/signals` is an optional peer dependency: install it
only if you import `nggorpc/ngrx`.

```typescript
import { signalStore, withMethods } from '@ngrx/signals';
import { withRpcConnection, withRpcStream } from 'nggorpc/ngrx';

export const PricesStore = signalStore(
  withRpcConnection(),
  withRpcStream('prices', () => {
    const transport = new WebSocketRpcTransport(inject(NG_GO_RPC_CLIENT));
    return {
      stream: (symbol: string) => transport.request(QuotesDefinition, QuotesDefinition.methods.watch, { symbol }),
      reduce: (history: Quote[], quote) => [...history, quote].slice(-100), // optional
      initialValue: [] as Quote[],
    };
  }),
);
```

- `withRpcConnection({ client? })` adds the props `connectionState`, `isConnected`,
  `isAuthFailed`, `reconnectAttempt`, `connectionError` and `rpcTransport`, read from
  `NG_GO_RPC_CLIENT` or from the client the `client` factory returns (called in the store's
  injection context).
- `withRpcStream(name, config)` adds the state `<name>`, `<name>Status` (the `rpcSignal` statuses)
  and `<name>Error`, and the methods `start<Name>(input)` and `stop<Name>()`. `config` runs in the
  store's injection context. `start<Name>` is an `rxMethod`: it takes a value, a signal or an
  Observable, and each new input cancels the running call (like `switchMap`) and starts from
  `initialValue` (or `undefined`). A failure, including a `stream` function that throws, sets the
  error status and leaves the method usable. `stop<Name>()` cancels the running call and goes
  `idle`, keeping the value. The running call is cancelled when the store is destroyed.

## Sharing one connection across tabs: `nggorpc/multi-tab`

Opt-in: nothing of it is bundled unless you import `nggorpc/multi-tab`.

```typescript
import { provideNgGoRpcMultiTab } from 'nggorpc/multi-tab';

providers: [provideNgGoRpcMultiTab({ pingInterval: 15000 }, { channelName: 'my-app-rpc' })]
```

`NG_GO_RPC_CLIENT` then resolves to a `MultiTabRpcClient`, which implements `NgGoRpcClientApi`
and is used like `NgGoRpcClient`: every tab calls `connect(url)`. One tab of the origin (per
`channelName`) is elected leader through the Web Locks API and owns the only connection; the
other tabs are followers and send their calls to it over a `BroadcastChannel`. `role()` tells
which (`'single' | 'idle' | 'pending' | 'leader' | 'follower'`).

- **Calls** of every kind work from any tab, with the same ordering and cancellation as on a
  single connection. Calls made before a leader is known wait and are then sent in order.
- **State** (`connectionState`, `reconnectAttempt`, `lastError`, `transport`, `closeEvents$`,
  `webTransportFallback$`, `authFailure$` and `onAuthFailure`) is mirrored to every tab.
  `connect()` or `reconnect()` in a follower asks the leader to reconnect, e.g. to leave
  `AuthFailed`.
- **Handoff**: when the leader tab closes, crashes or calls `disconnect()`, another tab takes
  over and connects. Followers watch the leader's tab through a Web Lock, so they switch to
  `Reconnecting` as soon as it is gone — on its goodbye, or when its tab closes or crashes without
  one — and stay there until the new leader announces itself. Calls that were running through the
  old leader fail with `UNAVAILABLE` at that moment, so `resilientStream()` re-issues through the
  new one. When a follower tab closes, the leader cancels the calls it served for it.
- **Fail-fast**: after `disconnect()` calls fail at once with `UNAVAILABLE`, as on
  `NgGoRpcClient`; before the first `connect()` they wait.
- **Web Locks that fail** (a sandboxed or opaque-origin frame, blocked storage): the tab logs a
  warning with the error's name and runs its own connection with role `'single'`, instead of
  waiting for an election that can never finish.
- **Messages** on the channel are checked field by field for their kind; a malformed one (another
  app using the same channel name, another version) is ignored.
- **Interceptors** run in the tab that makes the call. The metadata they produce, and all other
  call metadata and payloads, are posted on the `BroadcastChannel` and so are readable by every
  same-origin tab using that channel name.
- **The leader's settings apply to the connection**: its URL, its `setAuthToken()` token, its
  subprotocols and its config. A follower's token is never sent to other tabs and is only used if
  that tab becomes leader. `negotiatedSubprotocol()` is `null` in a follower.
- **Fallback**: without `BroadcastChannel` or Web Locks (see `multiTabSupported()`), with
  `{ enabled: false }`, and in a server render, the client is an ordinary single-tab client.
- The client is destroyed with its injector (`destroy()` disconnects and releases its lock and
  channel). Tabs only cooperate with tabs running the same message protocol version.

## Building

From `frontend/`:

```bash
npm run build:lib   # ng build client -> dist/client
npm test            # unit tests in headless Chromium (npx playwright install chromium once)
```

See [docs/TESTING.md](../../../docs/TESTING.md) for coverage and the E2E suite.
