# NgGoRPC E2E Tests

End-to-end tests for NgGoRPC using Playwright and Docker Compose.

## Prerequisites

- Docker and Docker Compose
- For running Playwright on the host instead of in its image: Node.js 26 and
  `npx playwright install chromium`

## Running Tests

### Full E2E Test Suite, as CI runs it

From the repository root:

```bash
scripts/e2e.sh
```

It builds coverage-enabled images, runs the suite inside the official Playwright image, and
collects Go and client-library coverage. See [`docs/TESTING.md`](../docs/TESTING.md).

### Writing specs

Import `test` and `expect` from `../fixtures/test`, not from `@playwright/test`: that `test` records
client-library coverage when `COVERAGE` is set. The config refuses to start if a spec imports
`@playwright/test` directly.

### On the host

With Node.js 26 and Chromium installed (`npm ci && npx playwright install chromium` in
`e2e-tests/`). These runs collect no coverage unless `COVERAGE=1` is set for both the image build
and Playwright.

Start the stack, run every spec and tear it down again:

```bash
npm run test:e2e
```

Or drive the stack yourself:

```bash
npm run docker:up      # docker compose up -d --build (backend :8080, WebTransport :8443/udp, frontend :8352)
npm test               # playwright test; BASE_URL defaults to http://localhost:8352
npm run test:headed    # the same with a visible browser (test:ui, test:debug also exist)
npm run docker:logs
npm run docker:down
```

The network-resilience specs run `docker stop`, `docker kill` and `docker start` on the
`nggorpc-backend` container, so the runner needs the Docker CLI and socket.

## Test Scenarios

Specs run one at a time (one worker). The `z-` prefix sorts the specs that restart the backend
after the others.

| Spec | What it covers |
|---|---|
| `unary-rpc.spec.ts` | `SayHello` with default, custom, empty and special-character names; sequential calls |
| `long-stream.spec.ts` | `InfiniteTicker`: counter increments, stopping cancels the stream on the server (`RST_STREAM`), repeated start/stop |
| `concurrent-streams.spec.ts` | two streams multiplexed on one connection, independent counters, stopping and restarting one while the other runs |
| `error-scenarios.spec.ts` | the connection survives an error in one stream, rapid successive calls, cancellation mid-transmission, mixed unary and streaming calls |
| `large-payload.spec.ts` | 1 MB and 3 MB payloads in both directions, several in a row |
| `large-metadata.spec.ts` | 15 KB of metadata, just under the 16 KiB HEADERS limit |
| `resource-exhaustion.spec.ts` | 50 and 100 concurrent streams, 105 against the limit of 100 (the excess fails with `RESOURCE_EXHAUSTED`), recovery afterwards |
| `auth.spec.ts` | `setAuthToken()`: the server receives `authorization`, calls with and without a token, changing the token between calls |
| `subprotocol.spec.ts` | handshake credentials in `Sec-WebSocket-Protocol`: the server selects only the constant, a server that selects nothing never yields a socket (backed-off retries), reconnects offer the current credential, an unknown session connects but is not authenticated, offering nothing sends no header |
| `incremental-streams.spec.ts` | the demo's Streaming Lab: client streaming with one `DATA` frame per emission and a bare `EOS` (flags `0x10`, empty payload) on completion, including zero messages; bidi request and response interleaved, then half-close and `TRAILERS`; cancelling a bidi stream sends `RST_STREAM CANCEL` and the connection keeps working |
| `ticket-auth.spec.ts` | the demo's Ticket Lab (a second client on `/ws-secure`, a ticket per attempt from `/api/ws-ticket`): logout revokes the session (close `1008`) → `auth_failed`, no new socket or ticket, and a fresh login plus `connect()` connects again; a `401` from the ticket endpoint → `AuthenticationError`, `auth_failed`, no socket, no retry |
| `webtransport.spec.ts` | WebTransport is learned over WebSocket and used on the next page load; an unreachable endpoint falls back to WebSocket |
| `z-network-resilience.spec.ts` | backend stopped and restarted (`docker stop`/`start`): the client shows the outage, reconnects automatically, and new streams work |
| `z-resilient-stream.spec.ts` | `resilientStream()` over the example server's resumable `SayHelloStream` across a backend crash (`docker kill`): one re-issue, from the last value seen, no duplicates or gaps (checked on the server through `GET /demo/seq-streams`), and the `nggorpc/signals` reconnect attempt counts the outage. The same with a graceful restart (`docker stop`): the server resets running streams with `RST_STREAM UNAVAILABLE`, and the stream resumes the same way |

## Debug Logs

Tests output debug logs prefixed with `[DEBUG_LOG]` to help diagnose issues:

```bash
npm test 2>&1 | grep DEBUG_LOG
```

## Test Architecture

- **Backend**: the example server (`example/server`) in Docker, built from `example/Dockerfile`
- **Frontend**: the Angular demo app served by nginx (`demo-app/Dockerfile`), which proxies `/ws`
  (including `/ws-secure`) and `/api/` to the backend
- **Tests**: Playwright tests that drive Chromium and, for the outage specs, the backend container
- **Coverage**: with `COVERAGE` set, `fixtures/test.ts` records V8 coverage of the client library
  per test (see [`docs/TESTING.md`](../docs/TESTING.md))

## Troubleshooting

### Tests Fail with "Cannot connect"

Ensure Docker services are running:
```bash
npm run docker:up
docker ps
```

### Tests Fail with "Timeout"

Increase timeouts in `playwright.config.ts` or wait longer in tests.

### Backend Logs Not Found

Run the npm scripts from the `e2e-tests` directory; they use `../docker-compose.yml`.

### Clean Up Docker Resources

```bash
npm run docker:down
docker compose -f ../docker-compose.yml down -v
```
