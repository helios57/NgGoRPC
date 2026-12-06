# Transport and hardening design

How NgGoRPC handles backpressure, handshake security, zoneless Angular and transport choice, and
why. The deployment target is a school platform handling children's and financial data: many
tablets on school networks, long-lived connections, and proxies and firewalls nobody controls.

## 1. Backpressure and flow control

Two layers bound what a connection can buffer and how much one stream can take from the others.

### 1.1 Per-stream windows

Each stream has a credit window in each direction (PROTOCOL.md §7). The client announces its
window in a hello; the server answers with its own. A sender keeps at most a window's worth of a
stream's bytes unacknowledged; the receiver grants credit back with `WINDOW_UPDATE` as it consumes.

| Direction | What waits when the window is empty | Option (default) |
|---|---|---|
| Server → client | The handler's `SendMsg` on that stream | client `streamWindowSize` (256 KiB) |
| Client → server | The client's queued DATA frames of that stream | server `StreamWindowBytes` (64 KiB) |

What this buys:

* A fast server stream (a firehose) occupies at most its window of the shared outbound queue, so
  a unary call on the same socket is not stuck behind megabytes of someone else's data.
* An upload whose handler reads slowly is buffered within its window. The server's read loop
  never waits for that handler, so the other streams keep being served.

Design choices:

* **A message is never split.** A frame costs `min(frame length, window)`, header included (so a
  flood of empty messages is paced like any other data), and a message larger than the
  window is still sent — alone, once the whole window is free.
* **Credit cannot deadlock.** A receiver may batch credit but releases it as soon as it has
  nothing left to deliver. The browser always delivers at once (it cannot leave a WebSocket
  message unread), so it grants at half a window or at the end of the current task.
* **Windows fit the connection budget.** The server announces at most
  `MaxRecvQueueBytes / MaxConcurrentStreams`, so every stream at its full window still fits the
  receive budget and the read loop never waits for a client that respects its windows. A read
  loop that waited would also hold up the `WINDOW_UPDATE` and `RST_STREAM` frames of every other
  stream. The default 64 KiB matches grpc-go's initial HTTP/2 window; raise `StreamWindowBytes`
  together with `MaxRecvQueueBytes` for faster uploads over long round trips.
* **Negotiated, not versioned.** A server without flow control ignores the hello; a client without
  it never sends one. No subprotocol bump, and both halves can be deployed in either order.
* **Browser backpressure is coarse.** A browser cannot stop reading one stream, so the client
  window protects the *server's* queue and the other streams, not the page's memory. Pages that
  consume large streams should process or drop messages as they arrive.

### 1.2 Connection-level bounds

| Mechanism | Option (default) | Behaviour |
|---|---|---|
| Byte-bounded outbound queue | `MaxSendQueueBytes` (8 MiB) | `SendMsg` blocks when the queue is full, bounded by the stream context. A FIFO semaphore stops small frames from starving large ones. |
| Write deadline | `WriteTimeout` (30 s) | A frame that does not reach the transport in time drops the connection, counted in `SlowConsumerDisconnects`; every blocked handler is released. No close frame gets past the stalled write, so a browser observes `1006`. |
| Slow-consumer policy | `SlowConsumerPolicy` (`SlowConsumerCloseConnection`) | `SlowConsumerResetStream` gives each outbound frame of a stream `WriteTimeout` to obtain credit and queue space; a stream that misses it while the connection still drains is reset alone with `RST_STREAM RESOURCE_EXHAUSTED` (`StreamsDroppedSlowConsumer`). Under the default the stream waits as long as the connection lives. |
| Byte-bounded inbound buffers | `MaxRecvQueueBytes` (8 MiB) | Once spent, the server stops reading and the transport throttles the client. With per-stream windows it is reached only by a client that ignores its windows, by messages larger than a window, or by streams opened before the settings arrived. |
| EOS as its own signal | — | The per-stream receive channel is never closed; a separate `eos` channel signals end of stream (on a `DATA` frame flagged `EOS`, or a bare `EOS`). Anything the client sends on a stream after its `EOS` resets that stream with `RST_STREAM PROTOCOL_ERROR`. |
| Compression | `EnableCompression` (off) | permessage-deflate without context takeover, opt-in: it costs CPU and pooled memory per message, and mixing secrets with attacker-influenced data in one compressed message leaks them through sizes (CRIME/BREACH). |

### 1.3 Application layer

A fan-out publisher must never block on one subscriber. Give each subscriber its own bounded
queue and pick a policy: coalescing (latest state per key) for state, disconnect-and-resubscribe
for event logs. The README has the pattern.

## 2. Handshake authentication, CSWSH and revocation

Constraints:

* `Sec-WebSocket-Protocol` and URLs are logged by intermediaries.
* RFC 6455 authenticates only at the handshake.
* Browsers do not apply the same-origin policy to WebSockets or WebTransport.

What NgGoRPC does:

* **Exact `AllowedOrigins`.** `scheme://host[:port]`, case-insensitive, no globs, no same-host
  shortcut, checked before the upgrade (403). `coder/websocket`'s own `OriginPatterns` is a host
  glob that ignores the scheme, so it is not used for this. A missing `Origin` passes to
  authentication: only browsers can carry out CSWSH, and browsers always send `Origin`.
* **`ServerOption.Authenticate`.** Runs before the upgrade and refuses with 401. The principal it
  returns is attached to the connection (`PrincipalFromContext`).
* **Single-use tickets.** `TicketStore`, `MemoryTicketStore`, `TicketAuthenticator`.
  * 256 bits from `crypto/rand`, base64url so it is a valid RFC 7230 token.
  * TTL 30 s by default, capped at 2 min.
  * Redeemed atomically, exactly once; expired and replayed tickets get the same error.
  * Claims carry subject, session, tenant and roles.
  * Multi-instance deployments implement `TicketStore` on Redis (`SET NX EX` to issue, `GETDEL`
    to redeem).
* **Revocation.** `Server.CloseConnectionsWhere(match, code, reason)`; use `1008` for
  authorisation changes. In-flight RPCs are cancelled. A call is remembered for a minute and also
  applied to connections whose admission began before it and that register after it.
  `MemoryTicketStore.RevokeWhere` discards the session's unused tickets, so a ticket issued before
  the logout cannot open a new connection. The client reconnects only with a new ticket, which a
  revoked session cannot get.
* **Async `subprotocols` callback on the client.** It may return a Promise to fetch a fresh ticket
  per attempt. A rejection is retried with backoff (an offline tablet fails that fetch
  transiently). An `AuthenticationError` (the ticket endpoint answered 401) enters `AuthFailed`
  and stops. The ticket endpoint is where a logged-out session becomes visible: a browser reports
  a 401 on the WebSocket upgrade only as close code `1006`. A generation counter makes sure a
  superseded attempt never opens a socket.
* **`AuthFailed`.** A close code in `nonRetryableCloseCodes` (default `1008` and `4401`) is not
  retried: calls fail with `UNAUTHENTICATED`, `authFailure$` emits and `onAuthFailure` runs, so
  the app can route to login. `closeEvents$` also reports every close code.
* **HEADERS integrity.** The client refuses CR or LF in metadata values and the auth token, and
  refuses `path` or non-token keys. The server refuses a HEADERS block with more than one `path`
  or more than 16 KiB, and turns CR or LF in the metadata and status messages it sends into
  spaces.
* **Close codes.** Keep-alive timeout closes with `1001`; `1008` means only "your authorisation
  changed".
* **WebTransport** applies the same Origin check to the CONNECT request and the same
  `Authenticate` hook to the offer, which travels inside the encrypted session (§4.2).

Out of scope for the library:

* The ticket *endpoint*. It belongs behind the app's own session auth, including CSRF protection
  when the session is a cookie.
* Periodic re-authentication of very long-lived connections. If needed, call
  `CloseConnectionsWhere` on `ConnectionInfo.EstablishedAt` from a ticker.

## 3. Zoneless Angular

Angular 21 and later are zoneless by default: change detection is scheduled by signal writes, not
by zone turns. The client therefore has no `NgZone` code:

* The constructor is `new NgGoRpcClient(config?)`.
* `connectionState`, `reconnectAttempt`, `lastError` and `transport` are signals;
  `connectionState$`, `closeEvents$`, `authFailure$` and `webTransportFallback$` are Observables.
* `nggorpc/signals` (`injectConnection()`, `rpcSignal()`) and `nggorpc/ngrx`
  (`withRpcConnection()`, `withRpcStream()`) bind connections and calls to signals and stores.
* `provideNgGoRpc()` reads `PLATFORM_ID`; in a server render the client never connects.
* `provideNgGoRpc()` disconnects the client when its injector is destroyed.
* The peer dependency is `@angular/core >= 20` (`signal`, `toSignal`, `DestroyRef`).
* The demo app is zoneless.

Consumers bind streams through `toSignal`, `rxResource`, or `rxMethod` with `patchState`. A stream
subscribed by hand and written into a plain field does not update a zoneless view; write into a
signal instead.

## 4. HTTP/2, HTTP/3, QUIC and WebTransport

### 4.1 Options

| Option | Browsers (Dec 2026) | Go server | Proxies | Verdict |
|---|---|---|---|---|
| **WebSocket over HTTP/1.1** | all | `coder/websocket` | all | **Default transport.** The only bidirectional transport that works in every browser and through every proxy. |
| **WebSocket over HTTP/2** (RFC 8441) | Chrome 91+; Safari 26+ (with handshake quirks); Firefox: pref enabled in source, release not verified | `net/http` behind `GODEBUG=http2xconnect=1` (1.24–1.27); `HTTP2Config.EnableConnectProtocol` in Go 1.28 | Caddy, Envoy, HAProxy: yes. nginx, AWS ALB, GCP LB: no | **Not used.** Neither `coder/websocket` (v1.8.15) nor gorilla can accept an HTTP/2 WebSocket (coder PR #539 is open), so enabling `http2xconnect` would make browsers send handshakes that fail. The gain is one TLS handshake per page; TCP head-of-line blocking stays. Revisit when Go 1.28 ships and coder merges HTTP/2 support. |
| **WebSocket over HTTP/3** (RFC 9220) | Safari 26 only | none | Caddy | **No.** |
| **WebTransport over HTTP/3** | Chrome 97+, Edge 98+, Firefox 114+, Safari/iOS 26.4+ | `quic-go/webtransport-go` v0.14 (pre-1.0, draft-16) | UDP pass-through only | **Supported, opt-in, with WebSocket fallback** (§4.2). |
| **Connect / gRPC-Web over fetch** | Request-body streaming (`duplex: 'half'`) in Chromium only, never full duplex | mature | any | **No.** No bidirectional streaming in Safari or Firefox. |

### 4.2 WebTransport as built

* **Mapping.** One session is one NgGoRPC connection; the client opens one bidirectional stream
  and the ordinary frames travel on it back to back. Everything above the framing — streams,
  per-stream flow control, keep-alive, limits, revocation — is shared with the WebSocket path
  through the `FrameConn` interface, so behaviour is identical.
* **Handshake.** The subprotocol offer (and so the ticket) is the first frame inside the session,
  never in the URL. The server runs the same Origin check and `Authenticate` hook. A refused
  ticket closes the session with `4401`.
* **Discovery.** The server advertises the endpoint, and a certificate hash for a self-signed
  certificate, in the settings of a WebSocket connection. The client stores it per WebSocket URL
  in `localStorage` and uses it for its next connection.
* **Fallback.** A session that has not opened after 2 s, or fails before opening, makes the client
  connect over WebSocket immediately and skip the endpoint for an hour. Apart from that delay, a
  network that blocks UDP behaves exactly like a WebSocket-only deployment. Each fallback is
  emitted on `webTransportFallback$`, and the `transport` signal shows what a connection uses.
* **Why one stream and not one QUIC stream per RPC.** Mapping each RPC to its own QUIC stream
  would give per-stream flow control from QUIC itself, but it would also be a second protocol
  with its own framing, cancellation and limits. With per-stream windows in NgGoRPC itself, the
  single-stream mapping keeps one implementation of everything; it keeps QUIC's other gains
  (connection migration between Wi-Fi access points, 0-RTT resumption, no TCP slow-start after a
  loss) and accepts head-of-line blocking inside one QUIC stream after packet loss.

### 4.3 Deploying WebTransport

* **Network path.** UDP (usually 443) must reach the Go process end to end: a layer-4 UDP
  pass-through load balancer (for example AWS NLB in QUIC pass-through mode) or none.
  HTTP-only reverse proxies (nginx, most ingress controllers) and TLS-terminating layer-7 load
  balancers do not carry it.
* **Certificate.** A CA-issued certificate for the advertised host needs no hash. For internal or
  test deployments, `webtransport.SelfSignedCertificate` creates an ECDSA certificate valid for
  less than 14 days, as `serverCertificateHashes` requires; restart (or rotate) before it expires.
  A changed hash is re-advertised over WebSocket and clears the client's cooldown.
* **School networks.** Many block UDP or QUIC. Enable WebTransport on one or two schools first and
  count `webTransportFallback$` per network before enabling it widely; iPads below iPadOS 26.4
  stay on WebSocket automatically.

### Sources

* RFC 8441 in Chromium: https://blog.chromium.org/2021/04/
* Go extended CONNECT: https://github.com/golang/go/issues/71128, https://github.com/golang/go/issues/53208, https://tip.golang.org/doc/go1.28
* coder/websocket HTTP/2: https://github.com/coder/websocket/issues/4, https://github.com/coder/websocket/pull/539
* Safari 26 release notes: https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes
* Firefox: https://bugzilla.mozilla.org/show_bug.cgi?id=1867006
* nginx: https://github.com/nginx/nginx/issues/1428
* Caddy: https://github.com/caddyserver/caddy/pull/6567
* Envoy upgrades: https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades
* WebTransport support: https://caniuse.com/webtransport, https://webkit.org/?p=17862, https://developer.mozilla.org/en-US/docs/Web/API/WebTransport
* serverCertificateHashes: https://w3c.github.io/webtransport/#dom-webtransportoptions-servercertificatehashes
* webtransport-go: https://github.com/quic-go/webtransport-go/releases
* IETF draft: https://datatracker.ietf.org/doc/html/draft-ietf-webtrans-http3-17
* Go 1.27 release notes: https://go.dev/doc/go1.27
* QUIC flow control: https://www.rfc-editor.org/rfc/rfc9000#section-4
* HTTP/2 flow control: https://www.rfc-editor.org/rfc/rfc9113#section-5.2
* UDP blocking rates: https://arxiv.org/pdf/1612.07816, https://mailarchive.ietf.org/arch/msg/quic/TiZmaZcDVgW1agEsucfiSko17Uc/
* AWS NLB QUIC passthrough: https://aws.amazon.com/about-aws/whats-new/2025/11/aws-network-load-balancer-quic-passthrough-mode
* Fetch request streaming: https://developer.chrome.com/docs/capabilities/web-apis/fetch-streaming-requests
