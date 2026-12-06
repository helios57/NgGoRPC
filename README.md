# NgGoRPC

**High-Performance, Bidirectional gRPC over WebSockets for Angular and Go**

---

## The Problem

Standard gRPC is built on HTTP/2, which is not fully available in browser environments. The common solution, gRPC-Web, is a compromise that translates gRPC into HTTP/1.1 requests. This approach has two major drawbacks:

1.  **No True Bidirectional Streaming**: Client-side and full-duplex streaming are not supported, limiting real-time applications.
2.  **Proxy Requirement**: It requires an intermediate proxy (like Envoy) to translate requests, adding operational complexity and a potential point of failure.

## The Solution: NgGoRPC

**NgGoRPC** is a bespoke RPC library that tunnels the full gRPC protocol over a single, persistent WebSocket connection. This approach bypasses browser limitations and eliminates the need for a proxy, enabling a direct, high-performance connection between an Angular frontend and a Go backend.

It is designed to provide the rich, type-safe developer experience of gRPC without compromise.

## Core Features

-   **All four RPC kinds**: unary, server streaming, client streaming and bidirectional streaming.
    Client and bidi calls take an `Observable` of requests, sent one message at a time as they are
    emitted (`transport.clientStream(...)`, `transport.bidiStream(...)`). See
    [Streaming API](#streaming-api).
-   **Multiplexing over a Single Connection**: Run multiple concurrent RPCs over one WebSocket.
    Per-stream flow-control windows keep one busy or slow stream from delaying the others.
-   **WebTransport (opt-in)**: Over HTTP/3 where the browser, the network and the server allow
    it, with automatic, immediate fallback to WebSocket everywhere else. See
    [WebTransport](#webtransport).
-   **Zero Dependencies on Proxies**: Simplifies your architecture by allowing your Angular application to connect directly to your Go service.
-   **Zoneless Angular**: The client never touches `NgZone`. Results are RxJS
    observables you bind through signals — `toSignal()`, `rxResource()`, or `patchState()` in an
    `@ngrx/signals` store — and the connection state is itself a signal (`client.connectionState`).
    See [Zoneless integration](#zoneless-integration).
-   **Bounded memory under slow clients**: per-stream windows plus per-connection send and receive
    queues bounded in bytes; `SendMsg` blocks (gRPC-style backpressure) when the client cannot keep
    up, and `SlowConsumerPolicy` decides whether a stalled stream is reset alone or its connection
    is dropped. See [Backpressure and slow consumers](#backpressure-and-slow-consumers).
-   **Hardened handshake**: exact Origin allowlist (CSWSH), single-use WebSocket tickets
    (`TicketAuthenticator`), and server-side revocation of live sockets with close code `1008`
    (`CloseConnectionsWhere`). See [Security hardening](#security-hardening) and
    [SECURITY.md](SECURITY.md).
-   **Seamless Tooling**: Works with the standard Protobuf toolchain (`protoc`, `ts-proto`, `protoc-gen-go-grpc`). Your `.proto` files are your single source of truth.
-   **Built-in Resilience**: Reconnects with a configurable exponential backoff, fails calls fast
    once reconnecting is pointless (`disconnect()`, a refused credential), and re-issues server
    streams after a reconnect with `resilientStream()`. See
    [Connection states and auth failures](#connection-states-and-auth-failures).
-   **Angular integration**: signal helpers (`nggorpc/signals`), `@ngrx/signals` store features
    (`nggorpc/ngrx`), one connection shared across browser tabs (`nggorpc/multi-tab`),
    interceptors, and SSR support. See [Entry points](#entry-points).
-   **Handshake-time Authentication**: Credentials can be offered as WebSocket subprotocols
    (`config.subprotocols`) instead of per-request headers, keeping them out of URLs, response
    headers and cookies. The client re-evaluates the offer on every attempt and refuses to keep a
    socket the server declined to negotiate. See
    [Subprotocol authentication](#subprotocol-authentication).
-   **Observable Without Debug Logging**: The server keeps process-lifetime transport counters
    (`Server.Stats()`) that are independent of `EnableLogging`, so the events that matter in
    production — refused streams, unknown methods, orphaned `RST_STREAM`s — can be scraped as
    metrics instead of being reconstructed from a debug log. See
    [Server Observability](#server-observability).

## How It Works

NgGoRPC implements a lightweight binary framing protocol on top of WebSockets. This protocol re-implements the core concepts of HTTP/2 streams, allowing gRPC payloads, metadata, and control signals to be multiplexed and demultiplexed at the application layer.

-   **Frontend**: An Angular service manages the WebSocket, handles the binary framing, and exposes strongly-typed RxJS `Observables` for each RPC call.
-   **Backend**: A Go library wraps your standard gRPC service implementation, translating WebSocket frames into the `grpc.ServerStream` interface your handlers expect.

## Project Status

Published to npm as [`nggorpc`](https://www.npmjs.com/package/nggorpc) and as the Go module
`github.com/helios57/NgGoRPC/wsgrpc/v2`. On pushes and pull requests to `main` and `develop`, CI
runs the Go unit tests (race detector), the client unit tests in headless Chromium, a Playwright
end-to-end suite against the Dockerised demo stack and a network chaos suite, and gates on unit
and on merged unit + E2E coverage (see [docs/TESTING.md](docs/TESTING.md)). Changes are listed in [CHANGELOG.md](CHANGELOG.md). The design
rationale lives in [CONCEPT.md](CONCEPT.md) and
[docs/TRANSPORT-RESEARCH.md](docs/TRANSPORT-RESEARCH.md); the wire format is specified in
[PROTOCOL.md](PROTOCOL.md).

## Repository Layout

| Path | What it is |
|---|---|
| `proto/` | the `.proto` contracts — the single source of truth for both sides |
| `wsgrpc/` | the Go server library (published as `github.com/helios57/NgGoRPC/wsgrpc/v2`) |
| `frontend/projects/client/` | the Angular client library (published to npm as `nggorpc`), with the entry points `nggorpc`, `nggorpc/signals`, `nggorpc/ngrx` and `nggorpc/multi-tab` |
| `frontend/projects/demo-app/` | the demo application the E2E suite drives |
| `example/server/` | a runnable Go server used by the demo and the E2E suite |
| `demo-app/` | Dockerfile and nginx config that serve the demo app and proxy `/ws` and `/api/` to the server |
| `e2e-tests/` | the Playwright suite |
| `tests/chaos/` | the network chaos suite (Toxiproxy, separate Go module) |
| `scripts/` | `e2e.sh` (E2E run as in CI) and the Go coverage scripts |
| `docs/` | testing and coverage guide, transport design notes |

> Inside this repo the demo imports the client as `nggorpc`, resolved by a tsconfig path alias
> (`frontend/tsconfig.json`) to the library source — the same specifier external consumers use.

---

## Getting Started

### Prerequisites

**For the TypeScript client (`frontend/projects/client`):**
- Node.js 22.22.3+, 24.15+ or 26+ (Angular 22 support range; CI uses 26) and npm 12 (the
  workspace's `package.json` uses `allowScripts`)
- Angular 20+ (peer dependency; this repo builds against Angular 22)
- Protocol Buffers compiler (`protoc`)
- `ts-proto` plugin for TypeScript code generation

**For the Go server (`wsgrpc`):**
- Go 1.27+
- Protocol Buffers compiler (`protoc`)
- `protoc-gen-go` and `protoc-gen-go-grpc` plugins

Install the protoc plugins:

```bash
# Install Go plugins
go install google.golang.org/protobuf/cmd/protoc-gen-go@latest
go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest

# ts-proto is a devDependency of the frontend workspace, so installing it
# also installs the protoc-gen-ts_proto plugin binary into node_modules/.bin
cd frontend
npm install
```

---

## Installation

### Installing the Angular Client Library

To use NgGoRPC in your Angular application, install the client library from npm:

```bash
npm i nggorpc --save
```

The package is published at: https://www.npmjs.com/package/nggorpc

Or install from a local build artifact (`npm pack` in `frontend/dist/client` produces
`nggorpc-<version>.tgz`):

```bash
npm install ./path/to/nggorpc-2.0.0.tgz
```

### Installing the Go Server Library

To use NgGoRPC in your Go backend, add the library to your project:

```bash
go get github.com/helios57/NgGoRPC/wsgrpc/v2@latest
```

Or add it to your `go.mod`:

```gomod
require github.com/helios57/NgGoRPC/wsgrpc/v2 v2.0.0
```

Then run:

```bash
go mod download
```

---

## Building the Libraries

### TypeScript Client Library

`frontend/projects/client` provides the Angular integration for gRPC over WebSocket. All commands
below run from `frontend/`.

**1. Generate TypeScript code from `.proto` files:**

```bash
npm run proto:generate
```

This runs `ts-proto` over `../proto/greeter.proto` and writes the generated messages and service
definitions to `projects/demo-app/src/app/generated/`. Only the demo needs generated code — the
client library itself is contract-agnostic and works with any `ts-proto` output.

**2. Build the library:**

```bash
npm run build:lib
```

The `@angular/build:library` builder compiles the library (partial compilation, Angular Package
Format) to `frontend/dist/client`, including type definitions. The entry points are declared in
`projects/client/package.json` `exports`: `nggorpc` (`src/public-api.ts`), `nggorpc/signals`,
`nggorpc/ngrx` and `nggorpc/multi-tab` (each `<name>/public-api.ts`).

**3. Package for deployment:**

```bash
cd dist/client
npm pack
```

This creates `nggorpc-<version>.tgz`, installable in Angular applications or publishable to npm.
Releases are published automatically by CI on a `v*` tag — see [RELEASE.md](RELEASE.md); publishing
by hand is the exception, not the workflow.

---

### Go Server Library

The `wsgrpc` library provides the Go server implementation for gRPC over WebSocket.

**1. Generate Go code from `.proto` files:**

```bash
cd wsgrpc/scripts
bash protoc.sh
```

The script resolves its paths from its own location, so it runs from any directory. It generates Go
code in `wsgrpc/generated/`, including protobuf message definitions and gRPC service interfaces.

**2. Build the library:**

The `wsgrpc` package is a Go module and doesn't require a separate build step. However, you can verify it compiles:

```bash
go build ./...
```

**3. Use in your Go project:**

Add the dependency to your `go.mod`:

```gomod
require github.com/helios57/NgGoRPC/wsgrpc/v2 v2.0.0
```

Then run:

```bash
go mod download
```

**4. Build the example server:**

```bash
cd example/server
go build -o server .
```

Or run directly:

```bash
go run .
```

The server listens on `:8080` and shuts down gracefully on SIGTERM or SIGINT. Set both
`WEBTRANSPORT_ADDR` and `WEBTRANSPORT_URL` to also serve WebTransport.

---

## Running Tests

[docs/TESTING.md](docs/TESTING.md) describes every suite, the coverage reports and the CI gates.
The short version (start each group from the repository root):

```bash
# Go unit tests (race detector)
cd wsgrpc && go test -race ./...

# Client unit tests: Vitest browser mode in headless Chromium
cd frontend
npx playwright install chromium   # once per machine
npm test                          # single run
npm run test:watch                # re-run on change
npm run test:coverage             # single run + frontend/coverage/client/

# E2E suite against the Docker Compose stack, as CI runs it (from the repository root)
scripts/e2e.sh

# Network chaos suite (needs Docker)
cd tests/chaos && GOWORK=off go test -race -count=1 ./...
```

Coverage is gated in CI on the unit tests alone and on unit + E2E merged, per language, by the
`*_COVERAGE_MIN_*` variables at the top of `.github/workflows/ci.yml`. The gates only ratchet up.
For coverage data the way CI collects it, use `scripts/coverage/go-unit.sh` and
`scripts/coverage/go-report.sh` (Go) and `node e2e-tests/scripts/merge-coverage.mjs` (client); see
[docs/TESTING.md](docs/TESTING.md#merged-reports).

---

## End-to-End Testing

E2E tests verify the complete integration between the Angular client and Go server, using
**Playwright** against the Dockerised demo stack (backend on `:8080`, WebTransport on `:8443/udp`,
demo frontend on `:8352`).

```bash
scripts/e2e.sh                     # build the images, run the whole suite, collect coverage
scripts/e2e.sh tests/auth.spec.ts  # arguments go to `playwright test`
```

The script runs Playwright inside the official `mcr.microsoft.com/playwright` image, so no local
browser is needed. To run Playwright on the host instead, see
[e2e-tests/README.md](e2e-tests/README.md). `BASE_URL` defaults to the compose frontend; override it
to point the suite elsewhere.

**Covered scenarios**: unary calls, server streaming, incremental client and bidi streaming,
concurrent multiplexed streams, client cancellation via unsubscribe (asserting the server sees
`RST_STREAM`), automatic reconnection after a network interruption, resilient streams across a
backend crash and a graceful restart, large metadata, large payloads against the frame-size limit,
resource exhaustion, per-call auth tokens, subprotocol authentication, ticket authentication with
revocation and `auth_failed`, and WebTransport (learned over WebSocket and used on the next page
load, plus the fallback when its endpoint is unreachable).

> The network-resilience specs simulate outages by shelling out to `docker stop/start/kill
> nggorpc-backend`. The Playwright runner therefore has to sit **outside** the compose network with
> access to the Docker socket — which is why E2E is not itself a compose service.

---

## Deployment Guide

### Deploying the Go Server

**1. Build for production:**

```bash
cd example/server
CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o server .
```

**2. Docker deployment (recommended):**

This repo already ships a multi-stage build for the example server at
[`example/Dockerfile`](example/Dockerfile) — copy it as your starting point rather than writing one
from scratch. Build and run it directly:

```bash
docker build -t nggorpc-server -f example/Dockerfile .
docker run -p 8080:8080 nggorpc-server
```

**3. TLS/WSS support:**

For production, use `wss://` (WebSocket Secure). Configure your server with TLS certificates or use a reverse proxy like Nginx or Caddy.

**4. Graceful shutdown:**

Call `srv.Shutdown(ctx)` on SIGTERM. It refuses new connections with HTTP 503, resets running
streams with `RST_STREAM UNAVAILABLE` and refuses new ones the same way (clients fail those calls
with `UNAVAILABLE`, and resilient streams resume after the reconnect), closes every connection with `1001` and is bounded by `ctx`.
Shut down your own `http.Server` as well. See [wsgrpc/README.md](wsgrpc/README.md#shutdown) and
`example/server/main.go`.

---

### Deploying the Angular Client

**1. Install the library in your Angular project:**

```bash
npm i nggorpc
```

Or from a local build:

```bash
npm install ../path/to/NgGoRPC/frontend/dist/client/nggorpc-2.0.0.tgz
```

**2. Configure the client:**

The idiomatic way is the provider — it registers a single client for the application injector:

```typescript
import { provideNgGoRpc } from 'nggorpc';

bootstrapApplication(App, {
  providers: [
    provideNgGoRpc({
      pingInterval: 30000,        // 30s keep-alive
      baseReconnectDelay: 1000,   // 1s initial retry delay
      maxReconnectDelay: 30000,   // 30s max retry delay
      maxFrameSize: 4194304       // 4MB max frame size
    })
  ]
});
```

Constructing one by hand works too. Note that the URL is **not** a constructor argument — the
constructor takes only the config, and the connection is opened separately so that reconnection
can be enabled per call site:

```typescript
import { NgGoRpcClient, NgGoRpcConfig, WebSocketRpcTransport } from 'nggorpc';

const config: NgGoRpcConfig = { pingInterval: 30000 };
const client = new NgGoRpcClient(config);
client.connect('wss://your-server.com/ws', true); // true = auto-reconnect

const transport = new WebSocketRpcTransport(client);
```

#### Zoneless integration

The client has no `NgZone` code path: it is written for zoneless Angular (the default since
Angular 21). Nothing it emits schedules change detection by itself, so every stream
has to reach the template through a signal. Pick by shape:

```typescript
// One value (unary): toSignal, or rxResource when it depends on other signals.
readonly greeting = toSignal(this.transport.request(Greeter, Greeter.methods.sayHello, { name: 'Ada' }));

readonly profile = rxResource({
  params: () => ({ id: this.userId() }),
  stream: ({ params }) => this.transport.request(Users, Users.methods.get, params),
});

// A server stream feeding shared state: rxMethod + patchState in an @ngrx/signals store.
export const TicksStore = signalStore(
  withState({ last: undefined as Tick | undefined, count: 0 }),
  withMethods((store, transport = inject(GreeterTransport)) => ({
    follow: rxMethod<void>(pipe(
      switchMap(() => transport.request(Greeter, Greeter.methods.infiniteTicker, {})),
      tap((tick) => patchState(store, (s) => ({ last: tick, count: s.count + 1 }))),
    )),
  })),
);

// Connection state for a banner:
readonly online = computed(() => this.client.connectionState() === ConnectionState.Connected);
```

`connectionState$` (observable) and `connectionState` (signal) always agree. `closeEvents$`
reports every close with its code. `injectConnection()` from `nggorpc/signals` wraps these signals
for templates (see [Entry points](#entry-points)).

#### Connection states and auth failures

`connectionState` is one of:

| `ConnectionState` | value | meaning |
|---|---|---|
| `Connecting` | `'connecting'` | the first attempt after `connect()`, including a ticket fetch in `subprotocols` |
| `Connected` | `'connected'` | the socket is open; calls are sent at once |
| `Reconnecting` | `'reconnecting'` | the connection was lost (or `reconnect()` was called); calls are queued until it opens |
| `Disconnected` | `'disconnected'` | before the first `connect()` (calls are queued), or after `disconnect()` or a loss with reconnection off (calls fail at once with `UNAVAILABLE`) |
| `AuthFailed` | `'auth_failed'` | the credential was refused; nothing is retried until `connect()` or `reconnect()` |

`reconnectAttempt` (signal) counts failed attempts since the last open connection, and `lastError`
(signal) holds the last `ConnectionError` (`{ kind, code, reason, status?, timestamp }`, never a
credential).

The client enters `AuthFailed` in two ways:

-   **A close code in `nonRetryableCloseCodes`** (default `[1008, 4401]`: a revoked session, a
    WebTransport credential refused). Running and queued calls fail with `UNAUTHENTICATED`
    (`PERMISSION_DENIED` for `4403`, if you add it).
-   **The `subprotocols` callback throws (or rejects with) an `AuthenticationError`.** This is the
    only way to detect a rejected login at handshake time: a browser never shows the page the HTTP
    status of a refused WebSocket handshake, so a `401` on the upgrade arrives as close code `1006`,
    indistinguishable from an unreachable server, and is retried with backoff. Fetch the ticket in
    the callback and translate the ticket endpoint's `401` into `AuthenticationError`.

Then `authFailure$` emits and `onAuthFailure` is called — route to the login page there, and call
`connect()` or `reconnect()` after a fresh login:

```typescript
provideNgGoRpc({
  subprotocols: async () => {
    const res = await fetch('/api/ws-ticket', { method: 'POST', credentials: 'include' });
    if (res.status === 401) throw new AuthenticationError();   // -> AuthFailed, no retry
    if (!res.ok) throw new Error('ticket endpoint unavailable'); // retried with backoff
    return ['nggorpc.v1', `nggorpc.ticket.${(await res.json()).ticket}`];
  },
});

// e.g. in the root component:
inject(NG_GO_RPC_CLIENT).authFailure$
  .pipe(takeUntilDestroyed())
  .subscribe(() => router.navigate(['/login']));
```

Calls made after `disconnect()`, or in `AuthFailed`, fail at once instead of waiting for a
connection that is not coming. Details: [client README](frontend/projects/client/README.md#connection-management).

#### Streaming API

Every call is cold: nothing is sent until the Observable is subscribed, each subscription is its
own call, and unsubscribing cancels it on the server (`RST_STREAM CANCEL`).

| Method kind | Typed call (`WebSocketRpcTransport`) |
|---|---|
| unary, server streaming | `transport.request(Service, Service.methods.x, request)` |
| client streaming | `transport.clientStream(Service, Service.methods.x, requestsArrayOrObservable)` |
| bidirectional | `transport.bidiStream(Service, Service.methods.x, requests$)` |
| server streaming, resumed after reconnects | `transport.resilientStream(Service, Service.methods.x, ({ attempt }) => request)` |

With an `Observable` of requests each emission is one `DATA` frame, paced by per-stream flow
control, and completion half-closes the call (a bare `EOS` frame, so a stream with zero messages
works too). The untyped equivalents on `RpcClient` are `request`, `requestClientStream`,
`requestStream` and `resilientStream`.

**Resilient streams.** `resilientStream()` re-issues a server stream when it fails with
`UNAVAILABLE` (the connection was lost, or the server shut down) while the client is connecting,
connected or reconnecting. The request comes from a factory each time, so it can carry the last sequence number the
app has seen and the server can resume from there. It stops after `disconnect()`, in `AuthFailed`,
or on any other status. `createResilientStream()` does the same for any `RpcClient`.

**Interceptors** (`NgGoRpcConfig.interceptors`) wrap every call, including each re-issue of a
resilient stream, and may change its metadata or requests. `debugInterceptor()` logs calls with
metadata keys, status, timing and sizes (never values or payloads) and is a pass-through in
production builds.

See the [client README](frontend/projects/client/README.md#3-making-requests) for the wire-level
details, examples and options.

#### Entry points

| Import | What it adds |
|---|---|
| `nggorpc` | `NgGoRpcClient`, `provideNgGoRpc()`, `WebSocketRpcTransport`, interceptors, errors |
| `nggorpc/signals` | `injectConnection()` (connection state as signals) and `rpcSignal()` (a call as `value`/`status`/`error` signals) |
| `nggorpc/ngrx` | `withRpcConnection()` and `withRpcStream()` features for `@ngrx/signals` stores (optional peer dependency) |
| `nggorpc/multi-tab` | `provideNgGoRpcMultiTab()`: one connection per origin shared by all tabs (Web Locks leader election, `BroadcastChannel` proxy) |

`provideNgGoRpc()` and `provideNgGoRpcMultiTab()` both register `NG_GO_RPC_CLIENT`, typed as
`NgGoRpcClientApi`. In a server render (`PLATFORM_ID` is `'server'`) the provided client never
connects and calls fail with `UNAVAILABLE`. Each entry point is documented in the
[client README](frontend/projects/client/README.md).

#### Subprotocol authentication

> **Production recommendation:** offer a *single-use, seconds-lived ticket*, not a session id or
> token — see [Security hardening](#security-hardening). The mechanics below are the same either way.

`setAuthToken()` puts the credential in every request's `HEADERS` frame. When the credential must
instead be presented **at handshake time** — the bearer-token-over-WebSocket pattern, where the
server authenticates the connection itself — offer it as a WebSocket subprotocol:

```typescript
provideNgGoRpc({
  // A constant the server selects back, plus the credential it reads out of the offer.
  subprotocols: () => (sessionId ? ['myapp.v1', `myapp.sid.${sessionId}`] : null)
});
```

The browser sends these in `Sec-WebSocket-Protocol`, so the credential never appears in the URL,
in a response header, or in a cookie — which is what makes this usable from an embedded context
(an iframe host, a Teams tab) where those are all readable or unavailable.

Four properties are worth knowing:

-   **It is a function, and it is called on every attempt, reconnects included.** A short-lived
    session id may have rotated by the time a reconnect fires; a value captured once at `connect()`
    would keep offering a retired credential, and the symptom — reconnects that silently stop
    authenticating — appears long after the cause.
-   **Returning `null` (or `[]`, or omitting the option) offers nothing**, and the connection is
    then identical to one made by a client that never knew about this option.
-   **A server that selects none of the offered subprotocols never yields a socket at all.** The
    host refuses the handshake itself, as WHATWG Fetch requires — against this repo's demo server
    Chromium reports *"Error during WebSocket handshake: Sent non-empty
    'Sec-WebSocket-Protocol' header but no response was received"*, `ws` reports *"Server
    sent no subprotocol"*. So the dangerous state this pattern invites — a socket that looks
    connected but carries no session — is not reachable from a conforming host. What you get
    instead is a connection that never establishes, and NgGoRPC treats it like any other failed
    attempt: it retries with the configured backoff, because from the browser this is
    **indistinguishable** from an unreachable server or a credential the server rejected
    (`onerror` carries neither a status code nor a reason). It logs
    `handshake failed while offering N subprotocol(s)` once per attempt, with the count only, so
    the cause is at least visible in the console.

    **Deploy the server side first.** A client that starts offering before the server knows the
    subprotocol will not fall back to an anonymous connection — it will fail to connect at all,
    and requests issued in the meantime stay queued rather than erroring.

-   **The callback may return a Promise** (fetch a fresh ticket per attempt). If it throws or
    rejects, the attempt is retried with backoff — a ticket fetch fails transiently whenever the
    device is offline. Throw an `AuthenticationError` instead when the ticket endpoint refused the
    session: the client then enters `AuthFailed` and stops (see
    [Connection states and auth failures](#connection-states-and-auth-failures)).

-   NgGoRPC additionally checks, in `onopen`, that the server's selection is one of the values it
    offered, and fails the connection permanently (state `Disconnected`, queued requests
    `UNAVAILABLE`, close code `4001`, `lastError.kind` `'negotiation'`, no reconnect) if it is not. In a conforming host that check
    can never fire — it is defence in depth for a runtime that does not implement the Fetch rule,
    where the alternative would be handing you an unauthenticated socket in silence.

Read the negotiated value back with **`negotiatedSubprotocol()`**: it returns the server's
selection while a socket is open, `''` if the server selected nothing (only possible when you
offered nothing), and `null` when there is no open socket. The library enforces only the RFC rule
that the selection is one of the offered values — it does not know which of them is your
credential, so if it matters that the server echoed the *constant* and not the id, assert that
yourself. A server echoing the id back would be a credential disclosure, and the client is the only
party positioned to see it.

The offered values are never logged, whatever `enableLogging` is set to.

**3. Build your Angular app:**

```bash
ng build --configuration=production
```

**4. Deploy the Angular app:**

Deploy the `dist/` directory to your web server, CDN, or hosting platform (e.g., Netlify, Vercel, AWS S3 + CloudFront).

---

## Security hardening

[SECURITY.md](SECURITY.md) has the threat model, the deployment checklist for every server and
client option, the close codes and what to monitor. This section is the recommended production
setup as code (a runnable version is in `example/server/main.go`, `registerTicketDemo`):

```go
tickets := wsgrpc.NewMemoryTicketStore() // multi-instance: implement TicketStore on Redis (SET NX EX / GETDEL)
srv := wsgrpc.NewServer(wsgrpc.ServerOption{
    AllowedOrigins: []string{"https://app.example.ch"},             // exact, CSWSH defence
    Subprotocols:   []string{"nggorpc.v1"},                         // the constant the server selects
    Authenticate:   wsgrpc.TicketAuthenticator(tickets, "nggorpc.ticket."),
})

// Behind your normal HTTP session auth (cookie + CSRF, or Authorization header):
mux.Handle("POST /api/ws-ticket", requireSession(func(w http.ResponseWriter, r *http.Request) {
    sess := sessionFrom(r)
    t, _ := tickets.Issue(r.Context(), wsgrpc.TicketClaims{
        Subject: sess.UserID, SessionID: sess.ID, Tenant: sess.SchoolID, Roles: sess.Roles,
    }, 30*time.Second)
    writeJSON(w, map[string]string{"ticket": t})
}))

// On logout / role change / tenant suspension: discard the session's
// outstanding tickets, then close its live connections.
tickets.RevokeWhere(func(c wsgrpc.TicketClaims) bool { return c.SessionID == sess.ID })
srv.CloseConnectionsWhere(func(ci wsgrpc.ConnectionInfo) bool {
    c, ok := ci.Principal.(*wsgrpc.TicketClaims)
    return ok && c.SessionID == sess.ID
}, websocket.StatusPolicyViolation, "session revoked")

// In handlers: the principal is bound to the connection.
claims, _ := wsgrpc.PrincipalFromContext(ctx)
```

```typescript
provideNgGoRpc({
  subprotocols: async () => {
    try {
      const { ticket } = await firstValueFrom(http.post<{ ticket: string }>('/api/ws-ticket', {}));
      return ['nggorpc.v1', `nggorpc.ticket.${ticket}`];
    } catch (err) {
      if (err instanceof HttpErrorResponse && err.status === 401) {
        throw new AuthenticationError('ticket endpoint refused the session'); // -> auth_failed
      }
      throw err; // offline, 5xx: retried with backoff
    }
  },
});
```

Why each piece exists:

-   **Tickets, not tokens, in the handshake.** `Sec-WebSocket-Protocol` (like the URL) is logged by
    reverse proxies and load balancers. A ticket is 256 random bits, valid for 30 s by default
    (`DefaultTicketTTL`; `MaxTicketTTL` caps it at 2 min), redeemed atomically exactly once, and bound to session and
    tenant at issue time — a logged copy is worthless. Long-lived credentials only ever travel on
    the authenticated HTTP request that mints the ticket.
-   **Exact Origin allowlist.** Browsers do not apply the same-origin policy to WebSockets, so
    without it any site the user visits can open a socket with the user's cookies (Cross-Site
    WebSocket Hijacking). `AllowedOrigins` is an exact `scheme://host[:port]` list — no globs, no
    same-host shortcut — checked before the upgrade (403). Requests without an `Origin` header are
    non-browser clients and are let through to authentication.
-   **Revocation.** RFC 6455 authenticates once, at the handshake. `CloseConnectionsWhere` is the
    re-check: it closes matching sockets with `1008`, cancels their in-flight RPCs, and the client
    enters `auth_failed` instead of reconnecting; it comes back only with a fresh ticket after a
    new login.
-   **Per-RPC metadata stays available** (`setAuthToken`, `metadata`) for authorisation that must be
    evaluated per call. HEADERS values containing CR/LF and the reserved key `path` are refused on
    the client, and the server refuses a HEADERS block with more than one `path`.

Watch `Stats().ConnectionsRejected` (Origin refusals), `Stats().AuthRejected` (authentication
refusals) and `Stats().ConnectionsClosedByServer` (revocations) in your metrics.

## Backpressure and slow consumers

| Option | Default | Effect |
|---|---|---|
| `MaxSendQueueBytes` | 8 MiB | Per-connection outbound bytes. When full, `SendMsg` blocks until the writer drains — the same contract as grpc-go over HTTP/2. |
| `MaxRecvQueueBytes` | 8 MiB | Per-connection inbound bytes not yet read by handlers. When full, the server stops reading the socket (TCP backpressure). |
| `WriteTimeout` | 30 s | One frame must reach the transport in this time, or the connection is dropped (under either policy below), counted in `Stats().SlowConsumerDisconnects`. No close frame gets past the stalled write, so a browser observes `1006`. |
| `SlowConsumerPolicy` | `SlowConsumerCloseConnection` | What happens to one stream whose client does not keep up (no flow-control credit, or a full send queue). `SlowConsumerCloseConnection`: the stream waits as long as the connection lives. `SlowConsumerResetStream`: each outbound frame gets `WriteTimeout` to be queued; a stream that misses it while the connection is still writing is reset alone with `RST_STREAM RESOURCE_EXHAUSTED` (its `SendMsg` returns `codes.ResourceExhausted`, counted in `Stats().StreamsDroppedSlowConsumer`), and the other streams continue. |
| `EnableCompression` | `false` | Negotiates WebSocket `permessage-deflate` (without context takeover) with clients that offer it. Leave it off unless you have measured a gain: it costs CPU and pooled memory per message, and compressing secrets next to attacker-influenced data leaks them through sizes (CRIME/BREACH). `MaxPayloadSize` applies to the decompressed message. |
| `KeepAliveInterval` / `KeepAliveTimeout` | 30 s / 10 s | Server PING interval and how long to wait for the PONG before closing with `1001`. A negative `KeepAliveInterval` disables server PINGs; client PINGs are always answered. |

So worst-case transport memory per connection is roughly `MaxSendQueueBytes + MaxRecvQueueBytes`
plus one frame each way, independent of how fast events are produced. The details of each option
are in [wsgrpc/README.md](wsgrpc/README.md#slow-consumers) and
[PROTOCOL.md §7.3](PROTOCOL.md#73-connection-level-bounds).

What the transport cannot do for you is decide **what to drop**. A handler that fans out events
(e.g. a push after an allocation run) must not block its publisher on one slow subscriber:

```go
// One bounded queue per subscriber; the publisher never blocks.
sub := make(chan *pb.Event, 64)
hub.Subscribe(sub); defer hub.Unsubscribe(sub)
for {
    select {
    case ev, ok := <-sub:
        if !ok { // the hub closed it: this subscriber fell too far behind
            return status.Error(codes.ResourceExhausted, "slow consumer, resubscribe")
        }
        if err := stream.SendMsg(ev); err != nil { return err } // blocks = backpressure
    case <-stream.Context().Done():
        return stream.Context().Err()
    }
}
// hub.Publish: select { case sub <- ev: default: close(sub); remove(sub) }
```

Coalescing (send only the latest state per key) is usually better than disconnecting for
state-like data; disconnect-and-resubscribe is right for event logs.

### Per-stream flow control

Within those connection budgets each stream has its own credit window in each direction
([PROTOCOL.md §7](PROTOCOL.md)), negotiated when the connection opens:

| Option | Default | Effect |
|---|---|---|
| `StreamWindowBytes` (server) | 64 KiB | How far a client may run ahead of a handler reading its stream. Messages within the window are buffered without stopping the read loop, so a handler that reads slowly delays only its own stream. Capped at `MaxRecvQueueBytes / MaxConcurrentStreams`, so all windows together fit the receive budget; raise both for faster uploads. Negative disables. |
| `streamWindowSize` (client) | 256 KiB | How far the server may run ahead on one stream before that handler's `SendMsg` waits for the client to grant more. A firehose then cannot fill the shared send queue in front of other calls. `0` disables. |

A message larger than the window is still sent, alone, once the whole window is free. Peers
without per-stream windows (protocol 1.0 and 1.1) don't negotiate them and use the connection-level
bounds above. See [docs/TRANSPORT-RESEARCH.md](docs/TRANSPORT-RESEARCH.md) for
the design.

## Server Observability

`Server.Stats()` returns a `ServerStats` snapshot of process-lifetime transport counters plus two
gauges. It is safe to call concurrently, costs one atomic load per field, and **does not depend on
`EnableLogging`**.

```go
s := srv.Stats()
activeStreams.Set(float64(s.ActiveStreams))              // e.g. Prometheus gauges
transportOrphanedRST.Set(float64(s.RSTStreamOrphaned))
transportUnknownMethod.Set(float64(s.StreamsRejectedUnknownMethod))
```

| field | what it counts |
|---|---|
| `ActiveConnections` (gauge) | connections currently registered |
| `ActiveStreams` (gauge) | RPC handlers currently running |
| `ConnectionsAccepted` | connections that reached frame handling (WebSocket, WebTransport, `ServeConn`) |
| `ConnectionsRejected` | connection requests refused by the Origin policy (HTTP 403) |
| `AuthRejected` | connection requests that passed the Origin check and were refused by `Authenticate` |
| `ConnectionsClosedByServer` | connections closed through `CloseConnectionsWhere` |
| `StreamsOpened` | HEADERS frames that reached a registered method and got a stream |
| `StreamsCompleted` | streams whose handler returned and whose trailers were queued (reset streams are not counted) |
| `StreamsRefused` | streams rejected by `MaxConcurrentStreams`, or during `Shutdown` |
| `StreamsRejectedUnknownMethod` | HEADERS naming a method this server does not serve |
| `StreamsRejectedProtocolError` | HEADERS refused with `PROTOCOL_ERROR`: an even or non-increasing stream ID, or more than one `path` |
| `FramesRejectedTooLarge` | frames over `MaxPayloadSize` or HEADERS over 16 KiB, whether they reset their stream or closed the connection with `1009` |
| `SlowConsumerDisconnects` | connections dropped because a transport write exceeded `WriteTimeout` |
| `StreamsDroppedSlowConsumer` | streams reset with `RESOURCE_EXHAUSTED` under `SlowConsumerResetStream` |
| `RSTStreamOrphaned` | `RST_STREAM` for a stream this server never completed and no longer has |
| `RSTStreamAfterCompletion` | `RST_STREAM` for a stream that already completed (benign client cleanup) |

The HEADERS outcomes on streams other than `0` are **disjoint**: `StreamsOpened + StreamsRefused +
StreamsRejectedUnknownMethod + StreamsRejectedProtocolError` plus the oversized HEADERS counted in
`FramesRejectedTooLarge` is the number of such HEADERS frames the server saw. Likewise
`ConnectionsRejected` and `AuthRejected` never count the same request. Take differences between two
snapshots to get a rate; the counters never reset.

Two of them answer questions nothing else in the library can:

-   **`StreamsRejectedUnknownMethod`** is the only record that a client called an RPC this server has
    no handler for. The server answers `RST_STREAM(REFUSED_STREAM)` and moves on. For a gateway that
    forwards per method, a non-zero value means an RPC reached the edge with no forwarder behind it.
-   **`RSTStreamOrphaned`** rises when clients tear sockets down with RPCs still in flight — one per
    destroyed RPC — so it measures *client-side reconnect churn*, not a fault on the server.

**Counters, not log lines.** Every event above is also printed when `EnableLogging` is on, but those
debug prints are verbose enough to drown a production log. Leave `EnableLogging` at its default
(`false`) in production and scrape `Stats()` instead. [SECURITY.md](SECURITY.md#monitoring) lists
which counters to alert on.

## WebTransport

WebTransport (HTTP/3 over QUIC) survives Wi-Fi roaming and packet loss better than a TCP
WebSocket. NgGoRPC uses it only where everything on the path supports it and keeps the WebSocket
as the always-working fallback.

**Server.** Run the WebTransport listener next to the WebSocket handler and advertise it:

```go
cert, hash, _ := webtransport.SelfSignedCertificate([]string{"rpc.example.ch"}, 13*24*time.Hour) // or a CA certificate (then no hash)
srv := wsgrpc.NewServer(wsgrpc.ServerOption{
    AllowedOrigins:       []string{"https://app.example.ch"},
    WebTransportURL:      "https://rpc.example.ch:443/wt",
    WebTransportCertHash: hash, // omit for a CA-issued certificate
})
wt := webtransport.NewServer(srv, ":443", "/wt", &tls.Config{Certificates: []tls.Certificate{cert}})
go wt.ListenAndServe() // UDP
```

The WebTransport endpoint applies the same `AllowedOrigins`, `Authenticate` (tickets) and
subprotocol selection as the WebSocket one; the ticket travels inside the encrypted session, not
in the URL. The runnable version is `example/server/webtransport.go` (`WEBTRANSPORT_ADDR`,
`WEBTRANSPORT_URL`).

**Client.** Opt in:

```typescript
provideNgGoRpc({ webTransport: true });
// client.transport()             → 'websocket' | 'webtransport' | null
// client.webTransportFallback$   → each failed attempt { url, code } — count these per network
```

The first connection always uses the WebSocket and learns the endpoint from the server; later
connections try WebTransport first. If the session does not open within 2 s or fails before
opening, the client connects over WebSocket immediately and skips WebTransport for an hour.
Browsers without WebTransport (iPadOS below 26.4) never try it.

**Network path.** UDP must reach the Go process end to end: no load balancer, or a layer-4 UDP
pass-through one. HTTP reverse proxies such as nginx do not carry QUIC; there the WebSocket keeps
running through the proxy and WebTransport falls back. A self-signed certificate must be ECDSA and
valid for less than 14 days (`SelfSignedCertificate` does both) — restart or rotate before it
expires. Roll it out per school and watch `webTransportFallback$` before enabling it widely.

## Development Workflow

**Typical development cycle:**

1. **Define your API**: Edit `.proto` files in the `proto/` directory
2. **Generate code**: Run `npm run proto:generate` in `frontend/` and `bash protoc.sh` in `wsgrpc/scripts/`
3. **Implement handlers**: Write gRPC service implementations in Go
4. **Build**: Compile both libraries
5. **Test**: Run unit tests and E2E tests
6. **Deploy**: Package and deploy to your environment

---

## Troubleshooting

### Origin refused (HTTP 403)

WebSockets are not subject to CORS, so CORS headers neither help nor hurt. What refuses a
cross-origin connection is the server's Origin check: an `Origin` that is not in
`AllowedOrigins` is answered with HTTP 403 before the upgrade, and counted in
`Stats().ConnectionsRejected`.

**Symptoms:** the connection never opens and the browser reports close code `1006` (it does not
show the page the 403); the server logs `Refused connection from …`.

**Solution:** list every frontend origin exactly, as `scheme://host[:port]`:

```go
srv := wsgrpc.NewServer(wsgrpc.ServerOption{
    AllowedOrigins: []string{"https://app.example.ch", "http://localhost:4200"},
})
```

Without `AllowedOrigins` only same-host origins pass. `InsecureSkipVerify: true` disables the check
and is for development only.

### WebSocket Closure Codes

The close codes NgGoRPC sends and observes, and how the client reacts to each, are listed in
[SECURITY.md](SECURITY.md#close-codes) (WebSocket and WebTransport codes in
[PROTOCOL.md §8](PROTOCOL.md#8-transports)). The ones you are most likely to see:

**Code 1006 (Abnormal Closure)** — no close frame: a network drop, a refused handshake (403, 401,
or 503 while the server shuts down; the browser never shows the status), a handshake that did not
complete within `connectTimeout`, or the server dropping a slow consumer after `WriteTimeout`.
- **Client reconnects**: normal during network instability; the exponential backoff handles it.
- **Client cannot reconnect**: check server availability, the Origin allowlist, the ticket flow,
  firewall rules and proxy timeouts.

**Code 1001 (Going Away)** — the server shut down, or its keep-alive got no PONG within
`KeepAliveTimeout`. The client reconnects.

**Code 1008 (Policy Violation)** — the server revoked the session (`CloseConnectionsWhere`). The
client enters `auth_failed` and does not reconnect until `connect()` or `reconnect()`.

**Code 1009 (Message Too Big)** and `RESOURCE_EXHAUSTED` calls — a frame over the size limit:
- Increase `maxFrameSize` in the client config if you're sending large messages:
  ```typescript
  const config: NgGoRpcConfig = {
    maxFrameSize: 16 * 1024 * 1024  // 16MB
  };
  ```
- Increase the server's `MaxPayloadSize` to match; keep the client's `maxFrameSize` no larger.

**Code 1011 (Internal Error):**
- Check server logs for panics or unhandled errors in your gRPC service handlers.

**Code 4000** — the client closed the socket itself: no PONG within `pongTimeout`, or stream IDs
exhausted. It reconnects.

### Connection Keeps Dropping

If your WebSocket connection drops repeatedly:

1. **Check keep-alive settings**: Adjust `pingInterval` in the client config:
   ```typescript
   const config: NgGoRpcConfig = {
     pingInterval: 30000  // Send ping every 30 seconds
   };
   ```

2. **Proxy/Load Balancer timeout**: Many proxies (Nginx, ALB, etc.) have default WebSocket idle timeouts (typically 60s). Either:
   - Configure your proxy to allow longer idle times
   - Decrease the client's `pingInterval` to stay below the timeout

3. **Mobile networks**: On cellular connections, NAT gateways often close idle connections aggressively. Use a shorter `pingInterval` (e.g., 15-20 seconds).

### Authentication Not Working

If `setAuthToken()` doesn't work as expected:

1. **Verify the token is sent**: Check browser DevTools → Network → your WebSocket connection → Messages. The first `HEADERS` frame should contain the authorization metadata.

2. **Server-side extraction**: Ensure your Go server extracts metadata correctly:
   ```text
func (s *greeterService) SayHello(ctx context.Context, req *pb.HelloRequest) (*pb.HelloResponse, error) {
    md, ok := metadata.FromIncomingContext(ctx)
    if !ok {
        return nil, status.Error(codes.Unauthenticated, "no metadata")
    }
    
    tokens := md.Get("authorization")
    if len(tokens) == 0 {
        return nil, status.Error(codes.Unauthenticated, "no auth token")
    }
    
    // Validate tokens[0]...
}
```

3. **Token format**: The client sends the token as `authorization: Bearer <token>`. Pass the bare
   token, without a `Bearer ` prefix:
   ```typescript
   client.setAuthToken(token);
   ```

### High CPU Usage in Angular App

If you experience performance issues during high-frequency streaming:

1. **Go zoneless**: the library never enters `NgZone`, so in a zoneless app a stream message costs
   nothing until it updates a signal. Ensure you're not forcing change detection manually on every
   message.

2. **Use OnPush strategy**: In components that display stream data:
   ```typescript
   @Component({
     changeDetection: ChangeDetectionStrategy.OnPush
   })
   ```

3. **Debounce/throttle**: For rapid updates (e.g., price tickers), use RxJS operators:
   ```typescript
   service.streamPrices(request).pipe(
     throttleTime(100)  // Max 10 updates/second
   ).subscribe(() => {
     // handle values here
   });
   ```

---

## License

MIT — see [LICENSE](LICENSE).

---

*For detailed architectural information, see [CONCEPT.md](CONCEPT.md).*
