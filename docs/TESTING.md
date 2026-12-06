# Testing and coverage

Four suites, two coverage reports. Every command below runs from the repository root unless it
says otherwise.

| Suite | Runs | Coverage of |
|---|---|---|
| Go unit tests | `wsgrpc/`, race detector on | `wsgrpc` and `wsgrpc/webtransport` |
| Client unit tests | Vitest browser mode in headless Chromium, via `@angular/build:unit-test` | the library sources the specs load, all entry points |
| E2E | Playwright (Chromium) against the Docker Compose stack: demo app + example server | `wsgrpc` and `wsgrpc/webtransport` from the running server; `frontend/projects/client/src/lib` from the running app |
| Network chaos | `tests/chaos`: the Go server behind Toxiproxy, race detector on | none |

CI merges unit and E2E coverage per language, uploads the merged reports to Codecov (flags `go`
and `angular`) and gates on them. The merged client report covers the main entry point
(`frontend/projects/client/src/lib`) only; the `signals`, `ngrx` and `multi-tab` entry points are
measured by the unit tests alone.

## Prerequisites

- Go 1.27, Node 26 (npm 12), Docker with Compose.
- Chromium for the client unit tests, once per machine:

  ```bash
  cd frontend && npm ci && npx playwright install chromium
  ```

  The browser version belongs to the `playwright` devDependency. The E2E suite does not need a
  local browser; it runs inside the `mcr.microsoft.com/playwright` image.

## Unit tests

```bash
# Go: race detector, coverage data to coverage/go/unit
scripts/coverage/go-unit.sh coverage/go/unit
scripts/coverage/go-report.sh 0 coverage/go/unit-report coverage/go/unit   # per-file table + total

# Client library
cd frontend
npm test                # once, headless Chromium
npm run test:watch      # watch mode
npm run test:coverage   # V8 coverage -> frontend/coverage/client/
```

`go-unit.sh` measures every wsgrpc package from every test binary (`-coverpkg`), so a test in
`webtransport` that exercises `wsgrpc` counts for `wsgrpc`. Plain `go test ./...` in `wsgrpc/` works
too; it just writes no coverage data.

`npm run test:coverage` writes `coverage-final.json` (Istanbul, used for merging),
`coverage-summary.json`, `lcov.info` and an HTML report, and prints uncovered lines per file.

## E2E tests

```bash
scripts/e2e.sh                     # whole suite
scripts/e2e.sh tests/auth.spec.ts  # arguments go to `playwright test`
```

The script builds the images with `COVERAGE=1`, starts the stack, runs Playwright in
`mcr.microsoft.com/playwright:v1.65.2-noble` (host network, Docker socket mounted because the
network-resilience specs stop and start the backend), then stops the backend and copies its
coverage data out. The compose containers have fixed names, so only one run per Docker host.

`COVERAGE=1` changes two build args (see `docker-compose.yml`):

- `example/Dockerfile` builds the server with `go build -cover` over the wsgrpc packages and sets
  `GOCOVERDIR=/coverage`. The server shuts down gracefully on SIGTERM, which is when it writes its
  counters; `docker stop` sends SIGTERM. Restarts during the run each add their own counter file.
- `demo-app/Dockerfile` builds the demo with `--configuration production,coverage`, the production
  build plus script source maps.

Without `COVERAGE`, `docker compose build` produces the regular images: no instrumentation, no
source maps.

Specs import `test` and `expect` from `e2e-tests/fixtures/test.ts`, not from `@playwright/test`
(the config refuses to start otherwise). With `COVERAGE` set, its `page` fixture records V8
coverage for each test and hands it to [monocart-coverage-reports](https://github.com/cenfun/monocart-coverage-reports),
which maps the bundles back to the library sources through the source maps.

Outputs: `coverage/go/e2e/` (Go coverage data), `e2e-tests/coverage/e2e/` (client: Istanbul
JSON, lcov, summary, and a V8 HTML report in `index.html`).

## Network chaos tests

`tests/chaos` runs the wsgrpc server in-process behind a [Toxiproxy](https://github.com/Shopify/toxiproxy)
container and drives it with a frame-level client (`tests/chaos/frameclient`) through the proxy,
so the connection can be damaged in ways a loopback socket never shows. It is a separate Go module
(on the root `go.work`, reaching `wsgrpc` through a `replace`), so Testcontainers stays out of the
library's dependency graph. It contributes no coverage.

```bash
cd tests/chaos && GOWORK=off go test -race -count=1 ./...
```

It needs Docker. Without it the tests skip, unless `CI` is set (as on GitHub Actions), where they
fail. The container reaches the host's test server through Testcontainers' host port exposure
(`host.testcontainers.internal`). The suite takes about 30 s, mostly container start-up. Each test
holds one of 16 proxies and returns it with its toxics removed, so `-count=N` reuses them.

| Test | Toxic | Asserts |
|---|---|---|
| `TestLatencyJitterCallsCompleteAndKeepAliveHolds` | `latency` + jitter, both ways | unary and server-streaming calls complete byte for byte; keep-alive rounds pass with RTT below `KeepAliveTimeout`; connection stays up |
| `TestLatencyAboveKeepAliveTimeoutClosesConnection` | `latency` above `KeepAliveTimeout` | keep-alive closes with 1001, handler cancelled, gauges to 0 |
| `TestBandwidthResetStreamDropsOnlyTheFloodingStream` | `bandwidth` downstream | `SlowConsumerResetStream`: the flood gets `RST_STREAM RESOURCE_EXHAUSTED` (`StreamsDroppedSlowConsumer` 1), a concurrent stream and a later call complete, undelivered flood bytes stay within the window |
| `TestBandwidthCloseConnectionDropsTheConnection` | `bandwidth` downstream | `SlowConsumerCloseConnection`: connection dropped without a close frame (a browser sees 1006; `SlowConsumerDisconnects` 1), every handler cancelled, the flooding handler held back by the bounded queue |
| `TestConnectionCutMidStream` | `reset_peer`; proxy disabled | gauges to 0, every handler cancelled |
| `TestBlackholeKeepAliveClosesConnection` | `timeout` (0), both ways | keep-alive releases the connection within `KeepAliveInterval + KeepAliveTimeout` plus the 5 s close handshake coder/websocket allows a silent peer |
| `TestSlicedDeliveryReassemblesFrames` | `slicer` (1–13 byte pieces), both ways | bidi, server-streaming and unary payloads arrive whole and identical |
| `TestTruncatedDeliveryMidFrame` | `limit_data` downstream | frames before the cut are whole and correct, the cut frame is not delivered, gauges to 0 |
| `TestStreamsCompletedExcludesStreamsOfACutConnection` | proxy disabled | a stream whose trailers could not be queued is not counted in `StreamsCompleted` |

After each test, no goroutine may still run wsgrpc or frameclient code, and the `goroutineleak`
profile may report none in NgGoRPC code (the library's `internal/leakcheck` is not importable from
another module, so the suite has the same check of its own). CI runs the suite and golangci-lint
in the `chaos` job.

## Merged reports

After the unit tests (with coverage) and `scripts/e2e.sh`:

```bash
# Go: unit + E2E -> coverage/go/merged/coverage.out
scripts/coverage/go-report.sh 0 coverage/go/merged coverage/go/unit coverage/go/e2e
(cd wsgrpc && go tool cover -html=../coverage/go/merged/coverage.out)

# Client: unit + E2E -> coverage/ts/ (lcov.info, coverage-summary.json, index.html)
node e2e-tests/scripts/merge-coverage.mjs
```

The first argument of `go-report.sh` and `--min-lines` of `merge-coverage.mjs` are the gates;
both print coverage per file (Go lowest first; the client table lists uncovered lines).

The client merge combines two Istanbul reports produced by different V8 converters (Vitest's and
monocart's). Their line sets agree, so merged line coverage is meaningful and is what the gate
uses. Their statement, branch and function maps only partly coincide, so in the merged report
those three are a union that counts some items twice; read them from the unit report instead.

## Coverage gates

The gates are the `*_COVERAGE_MIN_*` variables at the top of `.github/workflows/ci.yml`:

| Variable | Measures | Checked in job |
|---|---|---|
| `GO_COVERAGE_MIN_UNIT` | Go statements, unit tests | Go - Build & Test |
| `TS_COVERAGE_MIN_UNIT` | client lines, unit tests | Angular - Build & Test |
| `GO_COVERAGE_MIN_MERGED` | Go statements, unit + E2E | E2E Tests & Coverage |
| `TS_COVERAGE_MIN_MERGED` | client lines, unit + E2E | E2E Tests & Coverage |

They ratchet: when a change raises coverage, raise the gate to the new value rounded down in the
same change. Never lower one. The target for all four is 100.
