# Changelog

Notable changes to the Angular client (`nggorpc` on npm) and the Go server module
(`github.com/helios57/NgGoRPC/wsgrpc/v2`, tagged `wsgrpc/vX.Y.Z`). The wire protocol has its own
version in `PROTOCOL.md`.

## 2.0.0 (2026-12-06): protocol 1.2

Changes relative to 1.x. The *Breaking* sections list what callers must change;
`docs/TRANSPORT-RESEARCH.md` explains the reasoning.

### Protocol

- **1.1:** documents `PING`/`PONG`; specifies bounded queues, slow-consumer handling, the Origin
  allowlist, handshake tickets, revocation and HEADERS integrity. Wire-compatible with 1.0.
- **1.2:** negotiated extensions, so 1.2 peers work with 1.0 peers:
  - Per-stream flow control: a stream-0 hello and settings, `WINDOW_UPDATE` = `0x80`.
  - The client sends a hello on every connection, also with `streamWindowSize: 0`, and a server
    answers every first hello with settings, even an empty hello and even with flow control
    disabled.
  - Bare `EOS` (flags exactly `0x10`, empty payload) half-closes a request stream, including one
    with no messages. A client sends it only after the server's settings arrived.
  - Anything after a client's `EOS` on a stream, and a bare `EOS` with a payload, is answered
    with `RST_STREAM(PROTOCOL_ERROR)`.
  - `RST_STREAM` codes `RESOURCE_EXHAUSTED` (slow consumer) and `UNAVAILABLE` (server shutdown).
  - WebTransport as an optional transport (close codes `4400`, `4401`).
  - The trailer format is specified as implemented (`key: value` lines).

### Breaking (client)

- **Zoneless.** All `NgZone` code is removed; the constructor is `new NgGoRpcClient(config?)`.
  `provideNgGoRpc()` users change nothing.
- **Angular and RxJS versions.** The peer dependencies are `@angular/core >= 20` and `rxjs >= 7.4`;
  `tslib` is no longer a dependency.
- **`ConnectionState` values** are `'connecting' | 'connected' | 'reconnecting' | 'disconnected'
  | 'auth_failed'` (1.x: `'Connected' | 'Reconnecting' | 'Disconnected'`). Code comparing against
  the enum members needs no change; code comparing strings does.
- **Auth failures are not retried.** A close with a code in `nonRetryableCloseCodes` (default
  `[1008, 4401]`) enters `AuthFailed` instead of reconnecting; running and queued calls fail with
  `UNAUTHENTICATED`. Pass `nonRetryableCloseCodes: []` for 1.x behaviour.
- **Fail fast.** After `disconnect()`, after a loss with reconnection off, and in `AuthFailed`,
  calls fail at once (`UNAVAILABLE`, or the auth status) instead of waiting in the queue.
- **Calls are cold.** Nothing is sent until the Observable is subscribed; each subscription is
  its own call.
- **Validation.** These throw instead of corrupting the HEADERS frame or misbehaving:
  - `GrpcError(INVALID_ARGUMENT)` for metadata values or auth tokens containing CR or LF, the
    metadata key `path`, keys that are not tokens, and service, method or path names that do not
    form `/package.Service/Method`;
  - `RangeError` from the constructor for numeric options that are not finite or out of range.
- **`maxFrameSize`** is enforced on received frames too: an oversized frame fails its call with
  `RESOURCE_EXHAUSTED` (WebSocket) or closes the session with `1009` (WebTransport).
- **`NG_GO_RPC_CLIENT`** is typed as `NgGoRpcClientApi` (implemented by `NgGoRpcClient` and
  `MultiTabRpcClient`) instead of `NgGoRpcClient`.
- **`subprotocols` callback.** It may return a Promise. A callback that throws is retried with
  backoff instead of failing the connection permanently; throwing an `AuthenticationError` enters
  `AuthFailed`.

### Breaking (server)

- **Module path `github.com/helios57/NgGoRPC/wsgrpc/v2`.** Update imports (`…/wsgrpc/v2`,
  `…/wsgrpc/v2/webtransport`) and run `go get github.com/helios57/NgGoRPC/wsgrpc/v2@v2.0.0`.
  Releases are tagged `wsgrpc/v2.x.y`. Requires Go 1.27.
- **Exact Origin matching.** `AllowedOrigins` matches `scheme://host[:port]` exactly. Globs and
  bare hosts do not match, and the check runs before the upgrade (HTTP 403).
- **Keep-alive close code.** A keep-alive timeout closes with `1001` instead of `1008`, which is
  reserved for revocation.
- **Duplicate `path`.** A HEADERS block with more than one `path` line is rejected with
  `RST_STREAM(PROTOCOL_ERROR)`.
- **`ListenAndServe`** serves its own `http.Server` instead of registering `/` on
  `http.DefaultServeMux`. Servers that combined it with `http.HandleFunc` routes mount
  `HandleWebSocket` on their mux themselves (see the example server).
- **`Shutdown(ctx)`** resets running streams with `RST_STREAM(UNAVAILABLE)` instead of
  `NO_ERROR` (no trailers), so clients fail those calls with `UNAVAILABLE` and resilient streams
  resume; connections close with `1001` after a flush of at most 200 ms.
- **`SetHeader`** metadata is sent before the first response message (or the trailers), as in
  grpc-go.
- **Slow consumers.** A WebSocket whose write exceeds `WriteTimeout` is dropped without a close
  frame; browsers observe `1006`.
- **Logs.** Refused connections are logged as `Refused connection from …` for both transports.

### Added

- **Per-stream flow control** (on by default). A slow receiver on one stream no longer delays the
  other streams of its connection, in either direction. Each DATA frame is charged its size
  including the 9-byte header, capped at one window.
  - Server: `ServerOption.StreamWindowBytes` (64 KiB, at most `MaxRecvQueueBytes /
    MaxConcurrentStreams`; negative disables).
  - Client: `NgGoRpcConfig.streamWindowSize` (256 KiB; `0` disables).
- **WebTransport** (opt-in, with WebSocket fallback).
  - Server: package `wsgrpc/v2/webtransport` (HTTP/3 via quic-go), `SelfSignedCertificate`, and
    `ServerOption.WebTransportURL` / `WebTransportCertHash` to advertise the endpoint.
  - Client: `NgGoRpcConfig.webTransport`, the `transport` signal and `webTransportFallback$`.
  - Example server: `WEBTRANSPORT_ADDR` / `WEBTRANSPORT_URL`; docker-compose publishes `8443/udp`.
- **Server transport API:** `FrameConn`, `StreamFrameConn`, `Server.ServeConn`, the admission
  steps `CheckOrigin`, `Authenticate` and `SelectSubprotocol`, and `ConnectionInfo.AuthenticatedAt`.
- **Server limits and policies:**
  - Byte-bounded send and receive queues: `MaxSendQueueBytes`, `MaxRecvQueueBytes` (8 MiB each).
  - `WriteTimeout` (30 s) and `SlowConsumerPolicy`: `SlowConsumerCloseConnection` (default) or
    `SlowConsumerResetStream`, which resets only the stalled stream with
    `RST_STREAM(RESOURCE_EXHAUSTED)`.
  - `EnableCompression`: permessage-deflate without context takeover, off by default.
  - A negative `KeepAliveInterval` disables server pings.
- **Server authentication:** `ServerOption.Authenticate` (pre-upgrade, 401 on failure),
  `PrincipalFromContext`, single-use handshake tickets (`TicketStore`, `MemoryTicketStore` with
  `RevokeWhere`, `TicketAuthenticator`).
- **Server revocation:** `Server.CloseConnectionsWhere`, for example with `1008`; it also reaches
  connections still being admitted.
- **Server shutdown:** `Shutdown` refuses new connections with HTTP 503 before authenticating
  (`Authenticate` returns `ErrShuttingDown`), is bounded by its context, and also stops the
  `http.Server` started by `ListenAndServe`.
- **Server metrics (`Stats()`):** gauges `ActiveConnections`, `ActiveStreams`; counters
  `ConnectionsRejected` (Origin refusals only), `AuthRejected`, `ConnectionsClosedByServer`,
  `SlowConsumerDisconnects`, `StreamsDroppedSlowConsumer`, `FramesRejectedTooLarge`,
  `StreamsRejectedProtocolError`. `StreamsCompleted` counts only streams whose trailers were
  queued.
- **Client connection state:** `connectionState` signal; `reconnectAttempt` and `lastError`
  (`ConnectionError`) signals; `closeEvents$` for every close; `pongTimeout` (5 s) and
  `connectTimeout` (WebSocket handshake timeout, 10 s) options.
- **Client auth failure handling:** `ConnectionState.AuthFailed`, `nonRetryableCloseCodes`,
  `onAuthFailure`, `authFailure$` and `AuthenticationError`.
- **Client streaming:** `requestStream()` (Observable of requests for client and bidi calls) and
  the typed `clientStream()` (array or Observable) and `bidiStream()`.
- **Resilient streams:** `resilientStream()` on the client and transport, and
  `createResilientStream()` for any `RpcClient`, re-issue a server stream with a fresh request
  after a reconnect (resume from a last-seen sequence number).
- **Interceptors:** `NgGoRpcConfig.interceptors`, `RpcInterceptor`, and the development-only
  `debugInterceptor()`.
- **Client interfaces:** `RpcClient` (calls and state) and `NgGoRpcClientApi` (everything a
  provided client offers).
- **SSR:** the providers read `PLATFORM_ID`; in a server render (`server` option) the client never
  connects and calls fail with `UNAVAILABLE`.
- **`provideNgGoRpc()`** disconnects the client when its injector is destroyed.
- **Entry points:**
  - `nggorpc/signals`: `injectConnection()` and `rpcSignal()`.
  - `nggorpc/ngrx`: `withRpcConnection()` and `withRpcStream()` for `@ngrx/signals` stores
    (`@ngrx/signals` is an optional peer dependency).
  - `nggorpc/multi-tab`: `MultiTabRpcClient` and `provideNgGoRpcMultiTab()`, one connection
    shared by all tabs (Web Locks leader election, `BroadcastChannel` proxy).
- **Example server and demo:** ticket endpoint (`/api/ws-ticket`), secured socket
  (`/ws-secure`), logout that revokes the session's sockets (`/api/logout`), client-streaming,
  bidi and resumable streaming methods (`example/server/streaming_demo.go`), graceful shutdown on
  SIGTERM/SIGINT; the demo app has a Streaming Lab and a Ticket Lab; nginx proxies `/api/`.

### Fixed

- **DATA after EOS.** A client that sent DATA after its own `DATA|EOS` triggered a send on a closed
  channel, which panicked in the read pump and dropped the connection. Such a frame resets the
  stream with `RST_STREAM(PROTOCOL_ERROR)`.
- **Unbounded buffering.** Per-connection buffering had no real bound (about 400 MiB outbound and
  4 GiB inbound at the default settings). Both directions are bounded in bytes.
- **One slow upload stalled the connection.** A handler that did not read its client stream
  blocked the server's read loop once ten messages were buffered, freezing every stream on the
  socket. Flow-controlled streams are buffered within their window without blocking.
- **Shutdown blocking.** `Shutdown` waited up to 100 ms per stream on a full send queue. It is
  bounded by its context and also covers connections still being admitted.
- **Hung handshakes.** A WebSocket handshake that never completed (a proxy waiting on an
  unreachable upstream) stalled reconnection; `connectTimeout` abandons it.
- **Queued calls on final close** stayed pending forever; they fail with `UNAVAILABLE`.
- **Needless cancels.** The client sent `RST_STREAM(CANCEL)` when a caller unsubscribed from a
  stream that had already completed.
- **`ListenAndServe` twice** in one process panicked on a duplicate `/` route.
- **Normal closes were logged as errors** (`Connection error … read error`), and so was every
  slow-consumer drop; the drop is now counted before the connection is torn down.
- **Streams opened during `Shutdown`** ran their handlers on a server going away; they are refused
  with `RST_STREAM(UNAVAILABLE)` and counted in `StreamsRefused`.
- **PONG watchdog.** With `pingInterval` shorter than `pongTimeout` every PING re-armed the
  watchdog, so a dead connection was never detected.
- **No `WebSocket` in the runtime** left the client in `Connecting` forever; it ends in
  `Disconnected` and fails queued calls.
- **The example server logged a prefix of the `Authorization` header**; it logs only whether one
  was sent.
- **Header and trailer injection.** CR or LF in metadata or a status message set by a handler
  could add lines to the HEADERS or TRAILERS block the server sent. Such characters become
  spaces, keys that are not tokens are dropped, and a handler cannot set `grpc-status` as
  metadata.
- **HEADERS over 16 KiB** are refused with `RST_STREAM(FRAME_SIZE_ERROR)` instead of being parsed.
- **Oversized DATA frames** were dropped silently, leaving the call waiting until the idle
  timeout. A frame up to 1 KiB over `MaxPayloadSize` ends its stream with
  `RST_STREAM(FRAME_SIZE_ERROR)`; a larger one closes the connection with `1009`.
- **Reused stream IDs.** A HEADERS frame reusing a live stream ID replaced that stream, running
  handlers outside `MaxConcurrentStreams`. Even or non-increasing IDs are refused with
  `RST_STREAM(PROTOCOL_ERROR)`.

### Tooling and testing

- **Dev server.** `npm start` proxies `/ws` and `/api` to the example server on `:8080`
  (`frontend/projects/demo-app/proxy.conf.json`).
- **Versions.** Angular 22.3, TypeScript 6.0 (Angular 22 does not support 7), Go 1.27, Node 26 in
  CI (supported: Node 22.22.3+, 24.15+, 26+), npm 12 (`allowScripts`), grpc-go 1.85, quic-go 0.66,
  webtransport-go 0.14, Playwright 1.65, golangci-lint pinned to v2.15.0, `actions/setup-go` and
  `actions/setup-node` v7.
- **Library build.** `@angular/build:library`; ng-packagr and `ng-package.json` are removed. The
  secondary entry points are declared in the library's `package.json` `exports`.
- **Unit tests.** Vitest browser mode in headless Chromium (`@angular/build:unit-test` with
  `@vitest/browser-playwright`) instead of Karma/Jasmine; run `npx playwright install chromium`
  once locally.
- **Go tests.** A goroutine-leak harness on the Go 1.27 `goroutineleak` profile
  (`wsgrpc/internal/leakcheck`) and `testing/synctest` tests for timing-dependent behaviour.
- **Coverage.** Go unit and E2E coverage are merged (`go build -cover`, `GOCOVERDIR`,
  `go tool covdata`; `scripts/coverage/`), client unit and E2E coverage are merged with
  monocart (`e2e-tests/scripts/merge-coverage.mjs`), and CI gates both with ratcheting
  `*_COVERAGE_MIN_*` thresholds and uploads to Codecov (`codecov.yml`). The images take a
  `COVERAGE` build arg.
- **E2E.** `scripts/e2e.sh` runs the suite as CI does. Specs import `test` from
  `../fixtures/test`. New specs: `incremental-streams`, `ticket-auth`, `z-resilient-stream`,
  `webtransport`.
- **Network chaos.** A Toxiproxy suite in its own module (`tests/chaos`, testcontainers-go) with
  its own CI job (`Go - Network Chaos`).
- **Demo app.** Follows the Angular 20+ style guide, uses Signal Forms, shows all five connection
  states and the active transport, and reads the connection through `injectConnection()`.
- **ESLint** enforces signal rules.
- **Removed.** `@angular/platform-browser-dynamic`, `@angular-devkit/build-angular`,
  `@angular/router` (unused), the Karma config, `src/test.ts`, and the unused
  `e2e-tests/Dockerfile`.
