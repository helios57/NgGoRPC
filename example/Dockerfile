# Example server. Build context: the repository root (example/server uses the
# local wsgrpc module through a replace directive).
#
# COVERAGE (build arg, empty by default): when non-empty, the binary is built
# with `go build -cover` over the wsgrpc packages and writes its coverage
# counters to /coverage on a graceful exit (SIGTERM, i.e. `docker stop`).
# Copy them out with `docker cp nggorpc-backend:/coverage/. <dir>`.
FROM golang:1.27-alpine AS builder

ARG COVERAGE=

WORKDIR /build
COPY . .
WORKDIR /build/example/server

RUN go mod download

# The main package has to be in -coverpkg: without it the binary records the
# library's counters but never writes them out.
RUN if [ -n "$COVERAGE" ]; then \
      COVER_FLAGS="-cover -covermode=atomic -coverpkg=github.com/nggorpc/example/server,github.com/helios57/NgGoRPC/wsgrpc/v2,github.com/helios57/NgGoRPC/wsgrpc/v2/webtransport"; \
    fi; \
    CGO_ENABLED=0 GOOS=linux go build $COVER_FLAGS -o server .

FROM alpine:latest

ARG COVERAGE=

RUN apk --no-cache add ca-certificates \
    && if [ -n "$COVERAGE" ]; then mkdir /coverage; fi

# Empty (and ignored by a regular build) unless COVERAGE was set.
ENV GOCOVERDIR=${COVERAGE:+/coverage}

WORKDIR /app
COPY --from=builder /build/example/server/server .

EXPOSE 8080
CMD ["./server"]
