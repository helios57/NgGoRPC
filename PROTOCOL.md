# NgGoRPC Protocol Specification

## Version 1.2

This document defines the wire protocol for NgGoRPC, a transport for gRPC between Angular
frontends and Go backends. It runs over a WebSocket or, optionally, over WebTransport (§8).

---

## 1. Overview

NgGoRPC carries gRPC semantics over one ordered, reliable, bidirectional connection using a
lightweight binary framing protocol. Many RPCs are multiplexed on that connection as streams. The
protocol preserves gRPC's metadata, status codes and cancellation, and adds per-stream flow
control so one stream cannot hold up the others.

---

## 2. Binary Frame Format

Everything NgGoRPC sends is a sequence of **frames** with the following structure. On a WebSocket,
each binary message is exactly one frame. On a WebTransport stream, frames follow each other back
to back; the length field delimits them.

### 2.1 Frame Layout

| Offset (Bytes) | Field         | Type      | Size    | Description                                                |
|:---------------|:--------------|:----------|:--------|:-----------------------------------------------------------|
| `0`            | **Flags**     | `uint8`   | 1 byte  | Control bits indicating frame type and state               |
| `1-4`          | **Stream ID** | `uint32`  | 4 bytes | Identifier of the logical gRPC stream (Big Endian)         |
| `5-8`          | **Length**    | `uint32`  | 4 bytes | Length of the payload in bytes (Big Endian)                |
| `9...N`        | **Payload**   | `byte[]`  | N bytes | The Protobuf message, header block, trailer block or credit |

**Total Header Size**: 9 bytes

### 2.2 Byte Order

All multi-byte fields are encoded in **Big Endian** (network byte order).

---

## 3. Flag Definitions

The `Flags` field (byte 0) is a bitmask. Multiple flags can be combined using bitwise OR.

| Flag Name       | Bit | Hex    | Description                                                             |
|:----------------|:----|:-------|:------------------------------------------------------------------------|
| `HEADERS`       | 0   | `0x01` | RPC metadata (method path, auth, …); on stream `0`: hello or settings (§7.1) |
| `DATA`          | 1   | `0x02` | One serialized Protobuf message                                         |
| `TRAILERS`      | 2   | `0x04` | Final RPC status (`grpc-status`, `grpc-message`)                        |
| `RST_STREAM`    | 3   | `0x08` | Terminates a stream abnormally                                          |
| `EOS`           | 4   | `0x10` | End of stream: the sender sends no further frames on this stream        |
| `PING`          | 5   | `0x20` | Keep-alive ping (stream ID `0`, empty payload)                          |
| `PONG`          | 6   | `0x40` | Keep-alive response (stream ID `0`, empty payload)                      |
| `WINDOW_UPDATE` | 7   | `0x80` | Per-stream flow-control credit (§7.2)                                   |

### 3.1 Flag Combinations

- `DATA | EOS (0x12)`: Final data frame of the sender's half of a stream
- `EOS (0x10)` alone, empty payload (**bare EOS**): ends the sender's half of a stream without a
  message — after the last `DATA`, or right after `HEADERS` for a call with no request messages.
  A client sends it only to a server that answered its hello (§7.1)
- `TRAILERS | EOS (0x14)`: Standard completion signal with status

Receivers ignore frames whose flags they do not handle.

---

## 4. Stream Identifier Semantics

The `Stream ID` field multiplexes concurrent RPC calls over a single connection.

### 4.1 Stream ID Assignment

- **Client-Initiated Streams**: **odd-numbered** IDs (1, 3, 5, 7, ...)
- **Even-numbered IDs**: reserved
- **Stream ID `0`**: connection-level control frames — `PING`, `PONG`, the hello and the settings
  (§7.1). Stream `0` never carries an RPC.

### 4.2 Stream ID Lifecycle

- Stream IDs **MUST NOT** be reused within the lifespan of a single connection
- Stream IDs **MUST** be monotonically increasing for client-initiated streams
- A server **MUST** answer a `HEADERS` frame whose stream ID is even, or not greater than every
  stream ID the client opened before, with `RST_STREAM` `PROTOCOL_ERROR` and **MUST NOT** start a
  call for it
- The maximum Stream ID is `2^32 - 1` (`4,294,967,295`)

---

## 5. Error Codes

When a stream is terminated abnormally using `RST_STREAM`, the payload contains a single `uint32`
error code (Big Endian).

### 5.1 Standard Error Codes

| Code | Name                  | Description                                                    |
|:-----|:----------------------|:---------------------------------------------------------------|
| `0`  | `NO_ERROR`            | The stream ends without an error (the receiver completes it)   |
| `1`  | `PROTOCOL_ERROR`      | Malformed frame or invalid protocol usage                      |
| `2`  | `INTERNAL_ERROR`      | Internal server error                                          |
| `3`  | `FLOW_CONTROL_ERROR`  | Flow control protocol violated                                 |
| `4`  | `STREAM_CLOSED`       | Frame received for a closed stream                             |
| `5`  | `FRAME_SIZE_ERROR`    | Frame size exceeds allowed maximum                             |
| `6`  | `REFUSED_STREAM`      | Stream rejected before processing                              |
| `7`  | `CANCEL`              | Stream cancelled by client                                     |
| `8`  | `RESOURCE_EXHAUSTED`  | Maximum concurrent streams exceeded, or the stream's receiver did not keep up (§7.3) |
| `9`  | `UNAVAILABLE`         | Service temporarily unavailable, e.g. the server is shutting down; safe to retry |

### 5.2 gRPC Status

`HEADERS` and `TRAILERS` payloads are UTF-8 text: newline-separated `key: value` lines (§9.5). The
`TRAILERS` frame carries:

- `grpc-status`: integer status code (0 = OK, 1 = CANCELLED, 2 = UNKNOWN, …)
- `grpc-message`: optional human-readable error message

Status codes follow the canonical gRPC specification.

---

## 6. RPC Lifecycle

### 6.1 Unary RPC (Request-Response)

**Client → Server:**
1. `HEADERS` frame: method path (e.g., `path: /mypackage.Greeter/SayHello`) and metadata
2. `DATA | EOS` frame: serialized request message

A unary or server-streaming call takes exactly one request message. A stream that ends without
one fails with `INTERNAL`, as in gRPC.

**Server → Client:**
1. `HEADERS` frame (optional): initial response headers
2. `DATA` frame: serialized response message
3. `TRAILERS | EOS` frame: final status (`grpc-status: 0` for success)

### 6.2 Server-Streaming RPC

**Client → Server:**
1. `HEADERS` frame: method path and metadata
2. `DATA | EOS` frame: request message

**Server → Client:**
1. `HEADERS` frame (optional): initial headers
2. `DATA` frames: one per response message
3. `TRAILERS | EOS` frame: final status

### 6.3 Client-Streaming RPC

**Client → Server:**
1. `HEADERS` frame: method path and metadata
2. `DATA` frames: one per request message
3. `DATA | EOS` frame: final request message — or a bare `EOS` after the last `DATA` frame

A call with no request messages sends `HEADERS` and then a bare `EOS` (§3.1).

**Server → Client:**
1. `HEADERS` frame (optional): initial headers
2. `DATA` frame: single response message
3. `TRAILERS | EOS` frame: final status

### 6.4 Bidirectional Streaming RPC

**Client → Server:**
1. `HEADERS` frame: method path and metadata
2. `DATA` frames: request messages (interleaved with server responses)
3. `DATA | EOS` frame: final request message — or a bare `EOS`, which also ends a call that sent
   no request messages

**Server → Client:**
1. `HEADERS` frame (optional): initial headers
2. `DATA` frames: response messages (interleaved with client requests)
3. `TRAILERS | EOS` frame: final status

### 6.5 Cancellation

A client cancels a stream that is still running by sending `RST_STREAM` with `CANCEL`. A stream
that already ended (`TRAILERS` or `RST_STREAM` received) is not cancelled again.

---

## 7. Flow Control and Backpressure

Flow control works at two levels:

- **Per stream (§7.2).** Credit windows, negotiated by the hello (§7.1), bound how far each stream
  can run ahead of its receiver. A stream whose receiver is slow stalls alone; the other streams on
  the connection keep flowing.
- **Per connection (§7.3).** Bounded queues and TCP (or QUIC) backpressure bound memory for every
  connection, including those that do not use per-stream windows.

### 7.1 Hello and settings

Right after the connection opens, before any RPC, a client sends a **hello**: a `HEADERS` frame on
stream `0`. A client that supports per-stream flow control puts its window in it; a client that
only wants the server's settings may send it empty.

```
nggorpc-window: <client receive window in bytes>
```

A protocol 1.2 server answers the first hello with **settings**, a `HEADERS` frame on stream `0`
whose lines are all optional:

```
nggorpc-window: <server receive window in bytes>
nggorpc-webtransport: <URL>                      (§8.2)
nggorpc-webtransport-cert-hash: <base64 SHA-256> (§8.2)
```

Windows are decimal integers in `[1, 2^31 - 1]`. Receivers ignore keys they do not know. Only the
first hello on a connection counts; later ones are ignored.

- **Window.** Per-stream flow control is on when both sides announce a window. A server without
  per-stream flow control, or answering a hello without a valid window, leaves its window out
  and paces nothing; the connection then works with connection-level flow control only (§7.3).
- **Capabilities.** Settings, even empty ones, tell the client that the server speaks protocol
  1.2 and accepts a bare `EOS` (§3.1). A client that sent no hello, or received no settings (the
  server predates 1.2), **MUST** end its request streams with `DATA | EOS`, which rules out calls
  with no request messages.

### 7.2 Per-stream windows

Every `DATA` frame is charged against the stream's window with `min(frame length, window)`, where the
frame length includes the 9-byte header, so even an empty message consumes credit. Charging an
oversized message the whole window means it can still be sent — alone, once the window is fully
open — because a message is never split across frames. Only `DATA` frames are charged; `HEADERS`,
`TRAILERS`, `RST_STREAM` and stream-`0` frames never wait for credit.

- **Server → client.** Every stream the client opens after its hello is flow controlled with the
  client's window. The server keeps at most that many charged bytes of the stream unacknowledged
  and otherwise waits (the handler's `SendMsg` blocks) for credit.
- **Client → server.** Every stream the client opens after receiving the settings is flow
  controlled with the server's window, the same way. Streams opened between the hello and the
  settings are not paced in this direction; the server accepts that.

**Credit.** A receiver returns credit with `WINDOW_UPDATE` on the stream: a 4-byte Big Endian
increment in `[1, 2^31 - 1]`, the total charge of the frames consumed since its last update. It
**MAY** batch credit but **MUST NOT** hold it back while it has nothing left to deliver: a sender
may be waiting for exactly that credit. (The browser client grants at half a window or at the end
of the current task; the Go server at half a window or when the handler has read everything
buffered.) A sender clamps its window at the negotiated size, so over-granting has no effect.

`WINDOW_UPDATE` on stream `0`, for an unknown or finished stream, with a payload that is not 4
bytes or with an increment of `0` is ignored. Credit for a stream ends with the stream.

### 7.3 Connection-level bounds

These apply on every connection, with or without per-stream windows:

- **Server → client.** Outbound frames wait in a per-connection queue bounded in *bytes*
  (`MaxSendQueueBytes`, default 8 MiB). When it is full, `SendMsg` blocks until the writer drains
  it. A transport write that takes longer than `WriteTimeout` (default 30 s) means the peer is
  not reading at all: the connection is dropped, under every policy below. No close frame can
  get past the stalled write, so WebSocket clients observe `1006`; on a byte-stream transport
  (WebTransport) the session is closed with `1001`.
- **Client → server.** DATA payloads not yet read by handlers are bounded per connection
  (`MaxRecvQueueBytes`, default 8 MiB). When the budget is spent the server stops reading, and the
  transport throttles the client. A server that announces windows no larger than this budget
  divided by its stream limit is never throttled by a client that respects the windows, except for
  messages larger than a window.

A frame larger than a whole budget is still accepted, alone. Implementations **MUST NOT** buffer
without bound in either direction.

**Slow consumers.** A stream whose frames cannot leave the server — its window has no credit, or
the queue stays full — is a slow consumer. The Go server's `SlowConsumerPolicy` decides what
happens:

- **Close connection** (default). The stream waits for credit or queue space as long as the
  connection lives; a stalled stream ends only through its idle timeout (§10.3), the client or
  the handler. A transport that stops absorbing frames drops the connection after
  `WriteTimeout`.
- **Reset stream.** Each outbound frame of a stream gets `WriteTimeout` to obtain credit and a
  place in the queue. When that runs out while the connection itself is still writing, only that
  stream ends: the server sends `RST_STREAM` `RESOURCE_EXHAUSTED`, drops its queued frames, frees
  their share of the queue, cancels the handler (whose `SendMsg` fails with `RESOURCE_EXHAUSTED`)
  and sends no `TRAILERS`. The connection and its other streams continue. If the connection is
  not writing at all, a waiting stream is not blamed; the `WriteTimeout` drop above applies.

A client therefore treats `RST_STREAM` `RESOURCE_EXHAUSTED` on a running stream as the call
failing with `RESOURCE_EXHAUSTED`.

---

## 8. Transports

### 8.1 WebSocket

The default transport. One binary WebSocket message carries one frame; text messages are ignored.
The handshake can negotiate a subprotocol (§9.3). Close codes:

| Code   | Meaning                                                        |
|:-------|:---------------------------------------------------------------|
| `1000` | Normal closure                                                 |
| `1001` | Going away (server shutdown, keep-alive timeout)               |
| `1006` | Not sent; what a client observes when the connection ends without a close frame, e.g. the server dropping a connection whose writes stall past `WriteTimeout` (§7.3) |
| `1008` | Policy violation: the connection's authorisation was revoked   |
| `1009` | Message too big: a frame far over the size limit (§10.1)       |
| `1011` | Internal error (the reason is generic, details stay server-side) |

The server does not negotiate `permessage-deflate` unless it is configured to (`EnableCompression`
in the Go server); see §10.4.

### 8.2 WebTransport

An optional second transport over HTTP/3 (QUIC). One WebTransport session is one NgGoRPC
connection: the client opens **one** bidirectional stream and both sides exchange frames on it,
back to back. Everything above the framing — streams, flow control, keep-alive, revocation — is
the same as on a WebSocket.

**Opening exchange.** It replaces the WebSocket subprotocol handshake, so a credential never
appears in the URL:

1. The client sends a stream-`0` `HEADERS` frame `nggorpc-subprotocols: <offer>, <offer>, …`
   (the list may be empty).
2. The server applies its `Origin` check to the CONNECT request (§9.2) and authenticates the
   offer exactly as it would a WebSocket offer (§9.3).
3. On success it answers with a stream-`0` `HEADERS` frame `nggorpc-subprotocol: <selection>`
   (possibly empty). A client that offered values and receives none of them fails the attempt, as
   a browser does for a WebSocket.

Then the hello and settings follow (§7.1) as on a WebSocket.

**Session close codes** are the WebSocket codes of §8.1 plus:

| Code   | Meaning                                                     |
|:-------|:------------------------------------------------------------|
| `4400` | The opening exchange failed (wrong first frame, timeout)    |
| `4401` | Authentication refused the offer                            |

**Discovery and fallback.** A server advertises its WebTransport endpoint in the settings of a
WebSocket connection (§7.1), with a certificate hash when the certificate is self-signed (browsers
accept such certificates via `serverCertificateHashes` only for ECDSA certificates valid for less
than 14 days). A client that opts in remembers the endpoint and uses it for its next connection. A
session that fails before the opening exchange completes — except with `4401` — makes the client
fall back to WebSocket immediately and skip that endpoint for a cooldown period. The WebSocket
endpoint therefore stays mandatory.

---

## 9. Security Considerations

### 9.1 TLS

Production deployments **MUST** use `wss://` with valid TLS certificates. WebTransport always uses
TLS 1.3.

### 9.2 Origin

Browsers do not apply the same-origin policy to WebSockets or WebTransport. Servers **MUST** check
the `Origin` header of the upgrade (or CONNECT) request against an exact allowlist (scheme, host,
port) and refuse others before accepting, or any site the user visits can open an authenticated
connection on their behalf (Cross-Site WebSocket Hijacking).

### 9.3 Authentication

The handshake is authenticated once; nothing on the wire re-authenticates a live connection.

1. **Handshake ticket (recommended).** The client obtains a single-use ticket (≥128 random bits,
   a lifetime of seconds — 30 s is typical — bound to session and tenant) from an authenticated HTTP endpoint and offers it as a
   second subprotocol next to a constant, e.g. `nggorpc.v1, nggorpc.ticket.<ticket>`. The server
   redeems it atomically before accepting and selects **only** the constant. Long-lived tokens
   **MUST NOT** be sent in the handshake (URL or `Sec-WebSocket-Protocol`): intermediaries log both.
   On WebTransport the offer travels inside the encrypted session (§8.2).
2. **Per-RPC metadata.** `authorization` and other metadata in each stream's `HEADERS` frame, for
   checks that must run per call.

### 9.4 Revocation

When authorisation changes (logout, role change, tenant suspension) the server closes affected
connections with close code `1008` (policy violation) and discards the session's outstanding
tickets, so a ticket issued before the change cannot open a new connection. Clients reconnect only
with a fresh ticket.

### 9.5 HEADERS integrity

The `HEADERS` payload is newline-separated `key: value` lines. Keys are token characters; values
**MUST NOT** contain CR or LF. On RPC streams, `path` is reserved and **MUST** appear exactly once;
a receiver **MUST** reject a HEADERS block with more than one `path` (`RST_STREAM`
`PROTOCOL_ERROR`). Once the client has ended its half of a stream (`DATA | EOS` or a bare `EOS`),
any further `DATA` or `EOS` on that stream, and a bare `EOS` with a payload, is a protocol error:
the server answers with `RST_STREAM` `PROTOCOL_ERROR` and ends the call without `TRAILERS`. Frames
for a stream that is unknown or already finished are ignored.

---

## 10. Implementation Guidelines

### 10.1 Frame Size Limits

- **Maximum Frame Size**: 4 MB (4,194,304 bytes) payload
- **Maximum Header Size**: 16 KB for HEADERS frame payload
- Implementations **MUST** reject frames exceeding these limits with `FRAME_SIZE_ERROR`
  (`RST_STREAM` on the frame's stream). A receiver may instead close the connection when a frame
  is so far over the limit that reading it past the limit is not worth it; the Go server does so
  beyond 1 KiB over, with close code `1009`.

### 10.2 Concurrent Stream Limits

- **Default Maximum**: 100 concurrent streams per connection
- Implementations **SHOULD** send `RST_STREAM` with `RESOURCE_EXHAUSTED` when the limit is exceeded

### 10.3 Idle Timeouts

- Streams with no activity for 5 minutes **SHOULD** be closed by the server
- The connection itself **SHOULD NOT** have an idle timeout while keep-alive frames are flowing

### 10.4 Compression

Frames are not compressed by default. `permessage-deflate` costs memory and CPU on every
connection, and compressing secrets (tokens, personal data) in the same message as data an
attacker can influence leaks them through message sizes (the CRIME/BREACH class of attacks). A
server that enables it negotiates it without context takeover, so each message is compressed on
its own. The size limits of §10.1 apply to the decompressed frame.

---

## 11. Keep-Alive Mechanism

To keep idle connections from being terminated by intermediate proxies or load balancers:

- **Ping Frame**: either side sends a frame with Stream ID `0`, the `PING` flag (`0x20`) and an
  empty payload. The browser client pings every 30 s by default; the Go server every
  `KeepAliveInterval` (default 30 s; a negative value disables its pings)
- **Pong Frame**: the receiver answers with Stream ID `0`, the `PONG` flag (`0x40`) and an empty
  payload. A peer always answers a `PING`, whether or not it sends its own
- A server that receives no PONG within `KeepAliveTimeout` (default 10 s) of its PING closes the
  connection with `1001`

---

## 12. Compatibility

- **Generated code.** The frontend uses code generated by `ts-proto` with
  `outputServices=generic-definitions`; the backend uses `protoc-gen-go` and `protoc-gen-go-grpc`.
  The protocol layer is transparent to generated code.
- **Peers.** Every 1.2 extension is negotiated: per-stream flow control starts only when both
  sides announce a window (§7.1), a client sends a bare `EOS` only to a server whose settings show
  it speaks 1.2 (§7.1), and WebTransport is used only when a server advertises it (§8.2). A peer
  that implements none of them speaks the same frames, with connection-level flow control, and
  ends every request stream with `DATA | EOS`.
