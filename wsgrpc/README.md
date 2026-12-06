# wsgrpc

Go server library for NgGoRPC: gRPC over WebSocket, and optionally over WebTransport.

## Overview

This library provides a WebSocket-based transport adapter for standard gRPC services in Go. It enables:

- Multiplexed bidirectional streaming over WebSocket, with per-stream flow control
- An optional WebTransport (HTTP/3) endpoint in the `webtransport` subpackage
- Compatibility with standard `grpc.ServerStream` interface
- Support for all gRPC middleware and interceptors
- Seamless integration with `protoc-gen-go-grpc` generated code

## Installation

```bash
go get github.com/helios57/NgGoRPC/wsgrpc/v2
```

## Usage

```go
package main

import (
    "context"
    "log"

    "github.com/helios57/NgGoRPC/wsgrpc/v2"
    pb "yourproject/generated/greeter"
)

type greeterServer struct {
    pb.UnimplementedGreeterServer
}

func (s *greeterServer) SayHello(ctx context.Context, req *pb.HelloRequest) (*pb.HelloResponse, error) {
    return &pb.HelloResponse{
        Message: "Hello " + req.Name,
    }, nil
}

func main() {
    srv := wsgrpc.NewServer(wsgrpc.ServerOption{})
    pb.RegisterGreeterServer(srv, &greeterServer{})
    
    if err := srv.ListenAndServe(":8080"); err != nil {
        log.Fatal(err)
    }
}
```

### Production options

```go
srv := wsgrpc.NewServer(wsgrpc.ServerOption{
    AllowedOrigins:    []string{"https://app.example.ch"},  // exact Origin allowlist (CSWSH)
    Subprotocols:      []string{"nggorpc.v1"},
    Authenticate:      wsgrpc.TicketAuthenticator(tickets, "nggorpc.ticket."), // single-use tickets
    MaxSendQueueBytes: 8 << 20,          // per-connection outbound bound; SendMsg blocks when full
    MaxRecvQueueBytes: 8 << 20,          // per-connection inbound bound; reading pauses when full
    WriteTimeout:      30 * time.Second, // slow-consumer cut-off
    StreamWindowBytes: 64 << 10,         // per-stream receive window (≤ MaxRecvQueueBytes/MaxConcurrentStreams)
})
// Revoke (logout, role change): discard the session's unused tickets, then close
// its live sockets with code 1008 (in-flight RPCs cancelled).
tickets.RevokeWhere(func(c wsgrpc.TicketClaims) bool { return c.SessionID == sessionID })
srv.CloseConnectionsWhere(match, websocket.StatusPolicyViolation, "session revoked")
```

`ListenAndServe` serves only the NgGoRPC endpoint. To combine it with other routes, mount
`srv.HandleWebSocket` on your own mux.

### Shutdown

`srv.Shutdown(ctx)` refuses new connections (HTTP 503 before `Authenticate` runs, so no ticket
is redeemed; `Authenticate` returns `ErrShuttingDown`), ends every running stream with
`RST_STREAM UNAVAILABLE` (the client fails the call with `UNAVAILABLE`, so `resilientStream`
resumes it after the reconnect) behind the frames it already queued, refuses streams opened from
then on with `RST_STREAM UNAVAILABLE` (counted in `StreamsRefused`), gives the writers up to 200 ms to
flush, closes every connection with 1001 and waits until all are released. Every step is bounded
by `ctx`. It also shuts down listeners started by `ListenAndServe`, which then returns
`http.ErrServerClosed`. With your own `http.Server`, shut that down as well.

### Slow consumers

A stream whose client does not read fast enough — no flow-control credit, or a send queue that
stays full — is handled by `SlowConsumerPolicy` (PROTOCOL.md §7.3):

- `SlowConsumerCloseConnection` (default): the stream waits as long as the connection lives (its
  `IdleTimeout` still applies). A transport that absorbs nothing for `WriteTimeout` drops the
  whole connection. No close frame can get past the stalled write, so WebSocket clients see
  1006; a WebTransport session is closed with 1001.
- `SlowConsumerResetStream`: each outbound frame gets `WriteTimeout` to obtain credit and a place in
  the queue. If it misses that while the connection is still writing, only that stream is reset
  with `RST_STREAM RESOURCE_EXHAUSTED`. Its queued frames and their budget are released, its
  context is cancelled, `SendMsg` returns a `codes.ResourceExhausted` status, and no trailers are
  sent. The connection and its other streams continue. A connection that writes nothing at all
  is still closed after `WriteTimeout`.

### Keep-alive

The server sends a PING every `KeepAliveInterval` (default 30 s) and closes the connection with
1001 when no PONG follows within `KeepAliveTimeout` (default 10 s). A negative
`KeepAliveInterval` disables server PINGs, for example when a proxy or the client keeps the
connection alive. Client PINGs are always answered.

### Compression

`EnableCompression: true` negotiates `permessage-deflate` (without context takeover) with clients
that offer it. It is off by default:

- it costs memory and CPU on every connection;
- compressing credentials or personal data in the same message as attacker-influenced data leaks
  them through message sizes (CRIME/BREACH);
- most payloads are already compact Protobuf.

`MaxPayloadSize` limits the decompressed frame.

### Metrics

`srv.Stats()` returns a `ServerStats` snapshot for export to Prometheus or similar.

- **Gauges** (current values): `ActiveConnections` and `ActiveStreams`. Both return to 0 once
  every connection has ended, however it ended.
- **Counters** (monotonic since start):

  | Counter | Counts |
  |:--------|:-------|
  | `ConnectionsAccepted` | Connections accepted (not those refused because the server is shutting down) |
  | `ConnectionsRejected` | Handshakes refused by the Origin policy |
  | `AuthRejected` | Handshakes refused by `Authenticate` |
  | `ConnectionsClosedByServer` | Connections closed through `CloseConnectionsWhere` |
  | `StreamsOpened` | Streams opened. Every other HEADERS frame on a stream other than 0 is counted in exactly one of `StreamsRefused`, `StreamsRejectedUnknownMethod`, `StreamsRejectedProtocolError` or (over 16 KiB) `FramesRejectedTooLarge` |
  | `StreamsCompleted` | Streams that ended with trailers (streams the server reset are not included) |
  | `StreamsRefused` | Streams refused at the concurrent-stream limit, or with `RST_STREAM UNAVAILABLE` during `Shutdown` |
  | `StreamsRejectedUnknownMethod` | Streams for a method this server has no handler for |
  | `StreamsRejectedProtocolError` | Streams refused with `PROTOCOL_ERROR`: an even or non-increasing stream ID, or more than one `path` |
  | `SlowConsumerDisconnects` | Connections dropped because a transport write exceeded `WriteTimeout` |
  | `StreamsDroppedSlowConsumer` | Streams reset under `SlowConsumerResetStream` |
  | `FramesRejectedTooLarge` | Frames over the size limit, whether they reset their stream or closed the connection with 1009 |
  | `RSTStreamOrphaned` | Client `RST_STREAM`s for unknown streams |
  | `RSTStreamAfterCompletion` | Client `RST_STREAM`s for streams that had already completed |

The counters are kept with logging disabled too.

### WebTransport

```go
import "github.com/helios57/NgGoRPC/wsgrpc/v2/webtransport"

cert, hash, _ := webtransport.SelfSignedCertificate([]string{"rpc.example.ch"}, 13*24*time.Hour)
srv := wsgrpc.NewServer(wsgrpc.ServerOption{
    WebTransportURL:      "https://rpc.example.ch:443/wt", // advertised to WebSocket clients
    WebTransportCertHash: hash,                            // only for a self-signed certificate
})
wt := webtransport.NewServer(srv, ":443", "/wt", &tls.Config{Certificates: []tls.Certificate{cert}})
go wt.ListenAndServe() // UDP; keep the WebSocket endpoint running as the fallback
```

It applies the same Origin, `Authenticate` and subprotocol rules as the WebSocket endpoint. UDP
must reach the process directly or through a layer-4 UDP pass-through load balancer.

### Other transports

`Server.ServeConn` serves any `FrameConn` (`ReadFrame`, `WriteFrame`, `Close`);
`NewStreamFrameConn` adapts a byte stream. Run `CheckOrigin`, `Authenticate` and
`SelectSubprotocol` first, as `HandleWebSocket` and the `webtransport` package do.

See the repository README sections *Security hardening*, *Backpressure and slow consumers* and
*WebTransport*, and `docs/TRANSPORT-RESEARCH.md` for the rationale.

## Development

### Generate Protobuf Code

```bash
bash scripts/protoc.sh   # from wsgrpc/; runs from any directory
```

### Tests

```bash
go test -race ./...
```

Coverage the way CI measures it (`../scripts/coverage/go-unit.sh`), the goroutine-leak checks and the
network chaos suite are described in [docs/TESTING.md](../docs/TESTING.md).

## Publishing

1. **Module path**: `module github.com/helios57/NgGoRPC/wsgrpc/v2`. From major version 2 on,
   Go requires the major version as a path suffix; a future v3 changes it to `/v3` (and every
   import with it).

2. **Tag a Version**: the module lives in the `wsgrpc/` subdirectory, so its tags carry that
   prefix:
   ```bash
   git tag -a wsgrpc/v2.0.0 -m "wsgrpc v2.0.0"
   git push origin wsgrpc/v2.0.0
   ```

3. **Semantic Versioning**:
   - `v2.0.x` - Patch releases (bug fixes)
   - `v2.x.0` - Minor releases (new features, backward compatible)
   - `v3.0.0` - Next major release (breaking changes; new `/v3` module path)

4. **Using in Other Projects**:
   ```bash
   go get github.com/helios57/NgGoRPC/wsgrpc/v2@v2.0.0
   ```

5. **For Private Repositories**:
   ```bash
   # Configure Git authentication
   git config --global url."https://${GITHUB_TOKEN}@github.com/".insteadOf "https://github.com/"
   
   # Or use SSH
   git config --global url."git@github.com:".insteadOf "https://github.com/"
   
   # Set GOPRIVATE environment variable
   export GOPRIVATE=github.com/helios57/*
   ```

## License

MIT
