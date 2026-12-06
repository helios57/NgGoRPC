# Security Policy

## Supported versions

| Package                                    | Supported |
|:-------------------------------------------|:----------|
| `nggorpc` 2.x (npm)                        | yes       |
| `github.com/helios57/NgGoRPC/wsgrpc/v2`    | yes       |
| 1.x of either                              | no        |

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on
<https://github.com/helios57/NgGoRPC/security/advisories/new>. Do not open a public issue.
Include the affected version, a description, and a reproduction if you have one. You will get an
answer within a week; fixes are released as patch versions of both packages and announced in a
GitHub security advisory.

## Threat model

NgGoRPC carries gRPC calls between a browser and a Go server over one long-lived WebSocket (or
WebTransport session). The design assumes:

- **The network is hostile.** Production uses `wss://` / HTTPS only (WebTransport is always TLS
  1.3). Intermediaries (reverse proxies, load balancers) are trusted to forward traffic but **not**
  to keep secrets: they log URLs and handshake headers, including `Sec-WebSocket-Protocol`.
- **Other websites are hostile.** Browsers do not apply the same-origin policy to WebSockets, and a
  socket opened by any page carries the user's cookies (Cross-Site WebSocket Hijacking).
- **Clients are untrusted.** Every frame is validated; limits bound memory, streams and time per
  connection, so a malicious or broken client can only exhaust its own budget.
- **Authorisation changes during a connection's lifetime** (logout, role change, suspension), and
  the handshake is the only point where WebSocket authenticates.

## Deployment checklist

Server (`wsgrpc.ServerOption`):

| Setting | Recommendation |
|:--------|:---------------|
| `AllowedOrigins` | Exact `scheme://host[:port]` list of your frontends. Without it only same-host origins pass. Refusals are answered with HTTP 403 before the upgrade. |
| `Authenticate` | `wsgrpc.TicketAuthenticator(store, prefix)`, or your own function of the full `*http.Request` (cookie sessions work too). It runs **after** the Origin check. |
| Tickets | `TicketStore.Issue` from an authenticated HTTP endpoint, 30 s lifetime (`MaxTicketTTL` caps it at 2 min), single use, bound to session and tenant. Use a shared store (Redis `SET NX EX` / `GETDEL`) when you run more than one instance. |
| Revocation | On logout / role change: discard the session's unused tickets (`MemoryTicketStore.RevokeWhere`, or the equivalent in your shared store), then `CloseConnectionsWhere(match, websocket.StatusPolicyViolation, reason)`. |
| `MaxPayloadSize`, `MaxConcurrentStreams` | Keep the defaults (4 MiB, 100) unless your messages need more. |
| `MaxSendQueueBytes`, `MaxRecvQueueBytes`, `StreamWindowBytes`, `WriteTimeout` | Bound memory per connection and per stream; the defaults (8 MiB, 8 MiB, 64 KiB, 30 s) suit most applications. |
| `SlowConsumerPolicy` | `SlowConsumerCloseConnection` (default) or `SlowConsumerResetStream` (reset only the stalled stream with `RESOURCE_EXHAUSTED`). |
| `KeepAliveInterval`, `KeepAliveTimeout` | Detect dead peers and close their connections with `1001`; the defaults are 30 s and 10 s. |
| `IdleTimeout` | Ends streams without activity (default 5 min); the connection stays open. |
| `EnableCompression` | Leave **off** (the default). permessage-deflate costs memory per connection, and compressing secrets together with attacker-influenced data in one context opens compression side channels (CRIME/BREACH class). |
| `EnableLogging` | Off in production. Credentials, tickets and offered subprotocol values are never logged either way. |

Client (`provideNgGoRpc`):

| Setting | Recommendation |
|:--------|:---------------|
| `subprotocols` | An async function that fetches a fresh ticket for **every** attempt and returns `['nggorpc.v1', 'nggorpc.ticket.' + ticket]`. Never put a session token or JWT there. |
| Ticket endpoint 401 | Throw `AuthenticationError` from `subprotocols`: the client enters `auth_failed` and stops reconnecting. A browser reports an HTTP 401 on the WebSocket handshake itself only as close code `1006`, so the ticket endpoint is where a rejected login becomes visible. |
| `nonRetryableCloseCodes` | Defaults to `[1008, 4401]`. Add the codes your server uses for application-level refusals (see below). |
| `onAuthFailure` / `authFailure$` / `connectionState()` | Route to the login page on `auth_failed`; call `connect()` again after a fresh login. |
| `maxFrameSize` | Defaults to 4 MiB; keep it no larger than the server's `MaxPayloadSize`. A larger request message fails `RESOURCE_EXHAUSTED` before it is sent; a larger received frame resets its call (WebSocket) or closes the session with `1009` (WebTransport). |
| `debugInterceptor()` | Development only; it is a pass-through in production builds and never logs metadata values or payloads. |

## Close codes

| Code | Sent by | Meaning | Client behaviour |
|:-----|:--------|:--------|:-----------------|
| `1000` | either | Normal closure | reconnect with backoff (unless `disconnect()` was called) |
| `1001` | server | Going away: shutdown (including a connection admitted while it runs), keep-alive timeout; on WebTransport also a slow consumer dropped after `WriteTimeout` | reconnect with backoff |
| `1006` | browser | Abnormal closure, no close frame: network drop, refused handshake (403, 401, 503 during shutdown), or a slow consumer dropped after `WriteTimeout` | reconnect with backoff |
| `1008` | server | Policy violation: authorisation revoked (`CloseConnectionsWhere`) | **no reconnect**, state `auth_failed` |
| `1009` | server | A frame far over `MaxPayloadSize` | reconnect with backoff |
| `1011` | server | Internal error (generic reason; details stay in the server log) | reconnect with backoff |
| `4000` | client | No PONG within `pongTimeout`, or stream IDs exhausted on this connection | reconnect with backoff |
| `4001` | client | Subprotocol negotiation failed: the socket opened with a selection that was not offered | **no reconnect**, state `disconnected`, `lastError.kind` `'negotiation'`; queued calls fail `UNAVAILABLE` |
| `4400` | server (WebTransport) | The opening exchange failed | fall back to WebSocket |
| `4401` | server (WebTransport) | Authentication refused the offer | **no reconnect**, state `auth_failed` |
| `3000`–`4999` | application | Your own refusals through `CloseConnectionsWhere` (`3000`–`3999` are IANA-registered codes such as `3000` "unauthorized" and `3003` "forbidden"; `4000`–`4999` are private) | as configured in `nonRetryableCloseCodes`: a listed code ends in `auth_failed`, and calls fail with `PERMISSION_DENIED` for `4403` and `UNAUTHENTICATED` for every other code |

Stream-level failures never close the connection: an oversized frame up to 1 KiB over the limit,
a refused stream, a protocol violation on one stream, or a slow consumer under
`SlowConsumerResetStream` reset only that stream (`RST_STREAM`, see `PROTOCOL.md` §5 and §10).

## Monitoring

`Server.Stats()` exposes what to alert on:

- `ConnectionsRejected` (Origin refusals) and `AuthRejected` (authentication refusals): spikes
  indicate CSWSH attempts or a broken ticket flow.
- `FramesRejectedTooLarge`, `StreamsRefused`: clients probing the limits.
- `StreamsRejectedProtocolError` (invalid stream IDs, duplicate `path`): broken or hostile clients;
  `StreamsRejectedUnknownMethod`: calls to methods this server does not serve.
- `SlowConsumerDisconnects`, `StreamsDroppedSlowConsumer`: clients that cannot keep up.
- `ActiveConnections`, `ActiveStreams`: capacity.
- `ConnectionsClosedByServer`: connections closed through `CloseConnectionsWhere` (revocations).

## Further reading

- `PROTOCOL.md` §7 (flow control), §8 (transports and close codes), §9 (security considerations),
  §10 (limits).
- `README.md`, sections *Security hardening* and *Backpressure and slow consumers*: the complete
  setup with code.
