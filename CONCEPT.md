# NgGoRPC Architecture

How NgGoRPC carries gRPC between Angular frontends and Go backends, and why it is built this way.
The wire format is specified in [PROTOCOL.md](PROTOCOL.md); transport choices and hardening are
discussed in [docs/TRANSPORT-RESEARCH.md](docs/TRANSPORT-RESEARCH.md).

---

## 1. Why a custom transport

Browsers do not expose HTTP/2 framing or trailers, so standard gRPC cannot run in them. gRPC-Web
works around that by translating calls into HTTP requests through a proxy such as Envoy[^3]. It
handles unary and server-streaming calls, but `fetch` cannot stream a request body in full duplex
in every browser, so client-streaming and bidirectional calls are not available[^4].

NgGoRPC treats a persistent, full-duplex connection — a WebSocket, or WebTransport where possible —
as a **transparent transport for gRPC**[^1]. The `.proto` files stay the single source of truth,
generated code on both sides stays standard, and no proxy is required.

Design requirements:

- **Multiplexing.** Many concurrent unary and streaming calls share one connection, and one slow
  or busy stream does not hold up the others.
- **Zoneless Angular.** Messages reach templates through signals; the transport never drives
  change detection itself.
- **Resilience.** Reconnection with exponential backoff, keep-alive, and honest failure: a call
  that was cut off fails with `UNAVAILABLE` so the caller can retry.
- **Standard tooling.** `protoc`, `ts-proto` and `protoc-gen-go-grpc`, used unchanged[^8].
- **Bounded resources.** A slow or malicious peer cannot make either side buffer without bound.

---

## 2. Wire format

Every frame has a 9-byte header — flags, stream ID, payload length — followed by the payload: a
Protobuf message, a header or trailer block, or a flow-control credit. A rigid binary layout
matches the binary nature of Protobuf and keeps parsing to a few `DataView` reads[^9].

An RPC is a stream with an odd, never reused ID, as in HTTP/2[^11]:

1. The client sends `HEADERS` (method path and metadata), then one `DATA` frame per request
   message. It ends its half of the stream with `EOS`: on the last `DATA` frame, or as a bare
   `EOS` frame when the messages come from an Observable that completes later (or not at all).
2. The server routes the path to its handler and sends one `DATA` frame per response.
3. The server ends the stream with `TRAILERS | EOS` carrying `grpc-status`. On the client this
   completes (or errors) the RxJS Observable[^13].

`RST_STREAM` cancels a stream in either direction. Stream `0` carries connection control:
`PING`/`PONG` keep-alive, and the hello and settings that negotiate flow control.

**Flow control.** HTTP/2 uses per-stream windows so one stream cannot starve the others[^12];
NgGoRPC does the same. Each stream has a credit window per direction, and the receiver returns
credit with `WINDOW_UPDATE` as it consumes. Underneath, both sides bound what a whole connection
may buffer, so memory stays bounded even with peers that do not negotiate windows.

---

## 3. Angular client

The client library is transport-agnostic toward generated code and zoneless toward Angular.

### 3.1 `NgGoRpcClient`

One client owns one connection. It keeps a map from stream ID to an RxJS `Subject`, encodes
outbound frames, and dispatches inbound frames to their stream.

- **Transport selection.** The client connects over WebSocket. If the server advertised a
  WebTransport endpoint and the app opted in, the next connection tries WebTransport first and
  falls back to WebSocket at once if it does not open. Both transports sit behind the same
  socket-shaped interface, so the rest of the client does not know which one is in use.
- **Reconnection.** On close the state becomes `Reconnecting` and the next attempt waits
  `min(cap, base × 2^attempt)` (1 s base, 30 s cap by default)[^15]. A stream cannot survive a
  reconnect — the server-side handler and its context are gone — so active streams fail with
  `UNAVAILABLE` and requests issued while reconnecting wait in a queue until the socket opens.
  `resilientStream()` re-issues a server stream after the reconnect with a fresh request, so the
  server can resume from the last sequence number the client saw. A close that a retry cannot fix
  (`1008` revocation, a refused credential) enters `AuthFailed` instead, and calls fail at once
  until the app connects again after a new login; so do calls after `disconnect()`.
- **Authentication.** A `subprotocols` callback runs on every attempt and may fetch a fresh
  single-use ticket; throwing an `AuthenticationError` there (the ticket endpoint answered 401)
  enters `AuthFailed`. Per-call metadata (`setAuthToken`, interceptors) goes into each `HEADERS`
  frame.
- **Flow control.** The client announces its window when the connection opens, grants credit as
  messages arrive, and queues outbound `DATA` per stream until the server grants credit.
- **Calls.** Every call is a cold Observable: subscribing sends it, unsubscribing cancels it with
  `RST_STREAM`. Client and bidi calls take an Observable of requests and send each emission as
  it arrives. Interceptors wrap every call.

### 3.2 Zoneless integration

Angular is zoneless by default since version 21: change detection is scheduled by signal writes,
not by intercepted browser events[^17]. A high-frequency stream therefore costs nothing until a
signal changes. The client exposes its state as signals (`connectionState`, `reconnectAttempt`,
`lastError`, `transport`) and its results as Observables, which applications bind with
`toSignal`, `rxResource`, `rpcSignal()` (`nggorpc/signals`), or the `withRpcStream()` store
feature (`nggorpc/ngrx`). Frame parsing, pings and credit never touch a signal, so protocol
chatter is invisible to rendering[^19].

Several tabs of one app can share a single connection (`nggorpc/multi-tab`): one tab is elected
leader through the Web Locks API and owns the socket, the others proxy their calls to it over a
`BroadcastChannel`.

### 3.3 Integration with `ts-proto`

`ts-proto` generates services as generic definitions (`outputServices=generic-definitions`)[^8].
`WebSocketRpcTransport` takes a definition and a method and returns an Observable of the decoded
response type:

```typescript
const transport = new WebSocketRpcTransport(client);
transport.request(GreeterDefinition, GreeterDefinition.methods.sayHello, { name: 'Ada' })
  .subscribe(reply => console.log(reply.message));
```

The application works with strongly typed Observables; framing, encoding and transport are
hidden.

---

## 4. Go server

The `wsgrpc` package lets standard gRPC handlers run unchanged over NgGoRPC.

### 4.1 Service registry

`wsgrpc.Server` implements `grpc.ServiceRegistrar`, so generated code registers with it exactly as
with a `grpc.Server`[^25]:

```go
s := wsgrpc.NewServer(wsgrpc.ServerOption{})
pb.RegisterGreeterServer(s, &greeter{})
```

Internally it maps each full method name to its handler. Unary and stream interceptors are
supported.

### 4.2 Connections

A connection is anything that implements `FrameConn` (read a frame, write a frame, close): a
WebSocket from `coder/websocket`, or a WebTransport stream through `StreamFrameConn`. Admission —
the Origin allowlist, the `Authenticate` hook, subprotocol selection — happens before a connection
reaches `ServeConn`, the same way for both transports.

Per connection:

- **One read loop** decodes frames. `HEADERS` on a new stream looks up the method, enforces
  `MaxConcurrentStreams`, and starts the handler in its own goroutine. `DATA` goes to that
  stream's buffer; `RST_STREAM` cancels its context; stream-`0` frames are keep-alive and
  settings.
- **One writer goroutine** owns the transport's write side. Handlers enqueue frames into a queue
  bounded in bytes, so `SendMsg` blocks when the client is slow — gRPC's own backpressure
  contract — and a frame that cannot be written within `WriteTimeout` drops the connection.
- **Inbound buffering** is bounded per stream by the negotiated window and per connection by
  `MaxRecvQueueBytes`. The read loop never waits for a handler of a flow-controlled stream.
- **Keep-alive and idle streams.** The server pings at `KeepAliveInterval` and closes the
  connection if no pong arrives within `KeepAliveTimeout`; streams idle longer than `IdleTimeout`
  are closed.
- **Slow consumers.** `SlowConsumerPolicy` decides whether a stream that cannot get its frames
  out is reset alone (`RST_STREAM RESOURCE_EXHAUSTED`) or waits as long as its connection lives.
- **Shutdown.** `Shutdown` refuses new connections, resets running streams with
  `RST_STREAM UNAVAILABLE` so clients can retry elsewhere or later, and closes every connection
  with `1001`, all bounded by its context.
- **Metrics.** `Stats()` exposes counters and gauges (active connections and streams, refusals by
  cause, slow consumers, oversized frames) independent of logging.

### 4.3 The `grpc.ServerStream` adapter

Each RPC gets a `WebSocketServerStream` that implements `grpc.ServerStream`. `SendMsg` marshals the
message, waits for stream credit and queue space, and enqueues a `DATA` frame. `RecvMsg` takes the
next buffered message (returning credit to the client), `io.EOF` after the client's `EOS`, or the
context's error after a cancel. Because handlers and interceptors see the standard interface,
existing gRPC middleware for logging, authentication and validation works unchanged[^24].

---

## 5. Security

- **Transport security.** Production uses `wss://`; WebTransport is always TLS 1.3.
- **Origin allowlist.** Browsers apply no same-origin policy to WebSockets, so the server checks
  `Origin` exactly against `AllowedOrigins` before accepting (Cross-Site WebSocket Hijacking).
- **Handshake authentication.** The browser `WebSocket` API cannot set an `Authorization`
  header[^26], and URLs and `Sec-WebSocket-Protocol` are logged by intermediaries. The client
  therefore offers a single-use ticket with a 30-second lifetime as a subprotocol; the server
  redeems it once before accepting and binds the resulting principal to the connection. On
  WebTransport the offer travels inside the encrypted session.
- **Per-call authorisation.** Metadata in each `HEADERS` frame reaches handlers as gRPC
  `metadata.MD`, as with any gRPC call[^27].
- **Revocation.** `CloseConnectionsWhere` closes matching connections with `1008` when a session
  is logged out or its rights change; the client enters `AuthFailed` instead of reconnecting.
- **Resource limits.** Concurrent streams per connection (`MaxConcurrentStreams`, default 100,
  refused with `RST_STREAM`), frame size (4 MiB), header size (16 KiB), byte-bounded queues in both
  directions, per-stream windows, the slow-consumer write timeout and idle-stream timeouts.

---

## 6. Comparison with existing solutions

| Feature                    | NgGoRPC                                  | gRPC-Web (official)    | Improbable gRPC-Web     |
| :------------------------- | :--------------------------------------- | :--------------------- | :---------------------- |
| **Transport**              | WebSocket; WebTransport when available   | HTTP/1.1 or HTTP/2     | HTTP/1.1 or WebSocket   |
| **Bidirectional streaming**| Full duplex from the browser             | Not supported          | Experimental            |
| **Multiplexing**           | One connection, per-stream flow control  | Relies on HTTP/2       | One socket per stream   |
| **Connection overhead**    | One handshake per connection             | One request per RPC    | One handshake per RPC   |
| **Angular integration**    | Zoneless, signals                        | Manual                 | Manual                  |
| **Proxy requirement**      | None                                     | Required (Envoy)       | Optional (Go wrapper)   |
| **Reconnection**           | Built in                                 | N/A (stateless)        | Manual                  |

Improbable's WebSocket transport opens one socket per call, which multiplies handshakes and runs
into connection limits and firewalls[^29]; NgGoRPC multiplexes all calls on one connection.

---

## 7. References

[^1]: [HTTP, WebSocket, gRPC or WebRTC: Which Communication Protocol is Best For Your App?](https://getstream.io/blog/communication-protocols/)
[^3]: [Can gRPC replace REST and WebSockets for Web Application Communication?](https://grpc.io/blog/postman-grpcweb/)
[^4]: [improbable-eng/grpc-web: gRPC Web implementation for Golang and TypeScript](https://github.com/improbable-eng/grpc-web)
[^8]: [stephenh/ts-proto: An idiomatic protobuf generator for TypeScript](https://github.com/stephenh/ts-proto)
[^9]: [Encoding | Protocol Buffers Documentation](https://protobuf.dev/programming-guides/encoding/)
[^11]: [Does HTTP/2 make websockets obsolete? - Stack Overflow](https://stackoverflow.com/questions/28582935/does-http-2-make-websockets-obsolete)
[^12]: [Why gRPC Uses HTTP2 - Arpit Bhayani](https://arpitbhayani.me/blogs/grpc-http2/)
[^13]: [Why Does gRPC Insist on Trailers? : r/programming - Reddit](https://www.reddit.com/r/programming/comments/wiuf2f/why_does_grpc_insist_on_trailers/)
[^15]: [RxJS: retry with exponential backoff - DEV Community](https://dev.to/this-is-learning/rxjs-retry-with-exponential-backoff-dpe)
[^17]: [Zoneless - Angular](https://angular.dev/guide/zoneless)
[^19]: [Terrible performance issues with websocket - every message triggering Angular change detection - Stack Overflow](https://stackoverflow.com/questions/44371180/terrible-performance-issues-with-websocket-every-message-triggering-angular-ch)
[^24]: [grpc-ecosystem/go-grpc-middleware: Golang gRPC Middlewares](https://github.com/grpc-ecosystem/go-grpc-middleware)
[^25]: [Basics tutorial | Go - gRPC](https://grpc.io/docs/languages/go/basics/)
[^26]: [How we use gRPC to build a client/server system in Go : r/golang - Reddit](https://www.reddit.com/r/golang/comments/75ahl6/how_we_use_grpc_to_build_a_clientserver_system_in/)
[^27]: [gRPC with Bidirectional Streaming for Real-Time Updates - Medium](https://medium.com/@rahul.jindal57/grpc-with-bidirectional-streaming-for-real-time-updates-df07e44e209c)
[^29]: [Multiplexed websocket support · Issue #198 · improbable-eng/grpc-web](https://github.com/improbable-eng/grpc-web/issues/198)
