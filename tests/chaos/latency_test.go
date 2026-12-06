package chaos_test

import (
	"context"
	"strconv"
	"sync"
	"testing"
	"time"

	toxiclient "github.com/Shopify/toxiproxy/v2/client"
	"github.com/coder/websocket"

	"github.com/helios57/NgGoRPC/tests/chaos/frameclient"
	"github.com/helios57/NgGoRPC/wsgrpc/v2"
	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// Under latency and jitter, calls complete correctly and keep-alive leaves a
// connection alone as long as its round trip stays below KeepAliveTimeout.
func TestLatencyJitterCallsCompleteAndKeepAliveHolds(t *testing.T) {
	const (
		interval = 200 * time.Millisecond
		timeout  = time.Second
	)
	p := newProbe()
	tg := newTarget(t, wsgrpc.ServerOption{KeepAliveInterval: interval, KeepAliveTimeout: timeout}, p)
	// Round trip 200 ms ± 70 ms: well below the 1 s keep-alive timeout.
	tg.toxic("lat_down", "latency", "downstream", toxiclient.Attributes{"latency": 150, "jitter": 50})
	tg.toxic("lat_up", "latency", "upstream", toxiclient.Attributes{"latency": 50, "jitter": 20})
	c := tg.dial(frameclient.Options{Window: 64 << 10})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Unary calls, concurrently on one connection.
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			name := "caller-" + strconv.Itoa(i)
			r, err := c.Call(ctx, pathEcho, marshal(t, &pb.HelloRequest{Name: name}))
			if err != nil {
				t.Errorf("unary %d: %v", i, err)
				return
			}
			if r.Status != 0 || len(r.Messages) != 1 || responseText(t, r.Messages[0]) != name {
				t.Errorf("unary %d: status %d, %d messages", i, r.Status, len(r.Messages))
			}
		})
	}

	// A server stream: every message, in order, byte for byte.
	const n, size = 200, 1024
	r, err := c.Call(ctx, pathCount, marshal(t, &pb.Tick{Count: n, Timestamp: size}))
	if err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	if r.Status != 0 || len(r.Messages) != n {
		t.Fatalf("server stream: status %d, %d of %d messages", r.Status, len(r.Messages), n)
	}
	for i, m := range r.Messages {
		if responseText(t, m) != pattern(i, size) {
			t.Fatalf("server stream message %d is corrupted", i)
		}
	}

	// Keep-alive: more PING/PONG rounds under the same latency (the server
	// pings at most once per KeepAliveTimeout), and the connection is still
	// there and still serves calls.
	pings := c.Pings()
	eventually(t, 10*time.Second, "3 more keep-alive rounds", func() bool { return c.Pings() >= pings+3 })
	if err := c.Err(); err != nil {
		t.Fatalf("keep-alive closed a connection whose round trip is below KeepAliveTimeout: %v", err)
	}
	if r, err := c.Call(ctx, pathEcho, marshal(t, &pb.HelloRequest{Name: "still here"})); err != nil || r.Status != 0 {
		t.Fatalf("call after the keep-alive rounds: %v, status %d", err, r.Status)
	}
	s := tg.srv.Stats()
	if s.ActiveConnections != 1 || s.StreamsCompleted != 10 || s.SlowConsumerDisconnects != 0 {
		t.Fatalf("stats: %+v", s)
	}

	c.Close()
	tg.gaugesDrain(5 * time.Second)
}

// A connection whose round trip exceeds KeepAliveTimeout is closed by
// keep-alive with 1001, and its streams end with it.
func TestLatencyAboveKeepAliveTimeoutClosesConnection(t *testing.T) {
	const (
		interval = 200 * time.Millisecond
		timeout  = 300 * time.Millisecond
		latency  = 1000 * time.Millisecond
	)
	p := newProbe()
	tg := newTarget(t, wsgrpc.ServerOption{KeepAliveInterval: interval, KeepAliveTimeout: timeout}, p)
	c := tg.dial(frameclient.Options{Window: 64 << 10})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if _, err := c.Open(ctx, pathHold, marshal(t, &pb.Empty{})); err != nil {
		t.Fatal(err)
	}
	eventually(t, 5*time.Second, "Hold handler running", func() bool { return tg.srv.Stats().ActiveStreams == 1 })

	start := time.Now()
	tg.toxic("lat_down", "latency", "downstream", toxiclient.Attributes{"latency": latency.Milliseconds()})

	// The PING sent at the next tick (≤ interval) misses its timeout. The close
	// handshake then takes one more one-way latency.
	bound := interval + timeout + latency + 3*time.Second
	tg.gaugesDrain(bound)
	took := time.Since(start)
	t.Logf("connection closed %v after the latency toxic (bound %v)", took, bound)
	if took < timeout {
		t.Fatalf("closed after %v, before KeepAliveTimeout %v could have passed", took, timeout)
	}
	eventually(t, 5*time.Second, "client sees the close", func() bool { return c.Err() != nil })
	if got := c.CloseStatus(); got != websocket.StatusGoingAway {
		t.Fatalf("close status %v, want 1001 (going away)", got)
	}
	if p.cancelled.Load() != 1 {
		t.Fatalf("Hold handler context not cancelled (cancelled = %d)", p.cancelled.Load())
	}
	if s := tg.srv.Stats(); s.SlowConsumerDisconnects != 0 || s.ConnectionsAccepted != 1 {
		t.Fatalf("stats: %+v", s)
	}
}
