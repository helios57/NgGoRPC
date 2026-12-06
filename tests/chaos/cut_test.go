package chaos_test

import (
	"context"
	"testing"
	"time"

	toxiclient "github.com/Shopify/toxiproxy/v2/client"

	"github.com/helios57/NgGoRPC/tests/chaos/frameclient"
	"github.com/helios57/NgGoRPC/wsgrpc/v2"
	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// A connection cut while streams are running: the server notices, cancels
// every handler's context and both gauges return to 0.
func TestConnectionCutMidStream(t *testing.T) {
	for _, tc := range []struct {
		name string
		cut  func(*target)
	}{
		// TCP RST towards the client on the next server chunk; Toxiproxy then
		// drops the upstream side too.
		{"reset_peer", func(tg *target) {
			tg.toxic("reset", "reset_peer", "downstream", toxiclient.Attributes{"timeout": 0})
		}},
		// The proxy goes away: both sides of every connection are closed.
		{"proxy_disabled", func(tg *target) {
			if err := tg.proxy.Disable(); err != nil {
				tg.t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newProbe()
			tg := newTarget(t, wsgrpc.ServerOption{KeepAliveInterval: time.Second, KeepAliveTimeout: 5 * time.Second}, p)
			c := tg.dial(frameclient.Options{Window: 64 << 10})

			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			ticker, err := c.Open(ctx, pathTicker, marshal(t, &pb.Empty{}))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := c.Open(ctx, pathHold, marshal(t, &pb.Empty{})); err != nil {
				t.Fatal(err)
			}
			for got := 0; got < 5; {
				f, err := ticker.Recv(ctx)
				if err != nil {
					t.Fatalf("ticker stream: %v", err)
				}
				if f.Flags&frameclient.FlagDATA != 0 {
					got++
				}
			}
			if s := tg.srv.Stats(); s.ActiveStreams != 2 || s.ActiveConnections != 1 {
				t.Fatalf("before the cut: %+v", s)
			}

			tc.cut(tg)
			took := tg.gaugesDrain(5 * time.Second)
			t.Logf("gauges back to 0 %v after the cut", took)
			if n := p.cancelled.Load(); n != 2 {
				t.Fatalf("%d of 2 handler contexts cancelled", n)
			}
			eventually(t, 5*time.Second, "client sees the cut", func() bool { return c.Err() != nil })
		})
	}
}

// Traffic stops without a FIN or RST (Toxiproxy's timeout toxic with timeout
// 0 drops everything, both ways). Only keep-alive can notice: the connection
// is closed within KeepAliveInterval + KeepAliveTimeout, plus the close
// handshake, which coder/websocket bounds at 5 s when the peer never answers.
func TestBlackholeKeepAliveClosesConnection(t *testing.T) {
	const (
		interval       = 300 * time.Millisecond
		timeout        = 300 * time.Millisecond
		closeHandshake = 5 * time.Second
		slack          = 3 * time.Second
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
	pings := c.Pings()
	eventually(t, 5*time.Second, "keep-alive answered before the blackhole", func() bool { return c.Pings() > pings })

	tg.toxic("hole_down", "timeout", "downstream", toxiclient.Attributes{"timeout": 0})
	tg.toxic("hole_up", "timeout", "upstream", toxiclient.Attributes{"timeout": 0})

	bound := interval + timeout + closeHandshake + slack
	took := tg.gaugesDrain(bound)
	t.Logf("blackholed connection released %v after the toxic (bound %v)", took, bound)
	if took < timeout {
		t.Fatalf("released after %v, before KeepAliveTimeout %v could have passed", took, timeout)
	}
	if n := p.cancelled.Load(); n != 1 {
		t.Fatalf("Hold handler context not cancelled (cancelled = %d)", n)
	}
	if s := tg.srv.Stats(); s.SlowConsumerDisconnects != 0 || s.ConnectionsAccepted != 1 {
		t.Fatalf("stats: %+v", s)
	}
}

// A handler that returns after its connection is gone cannot have its
// trailers queued, so its stream must not be counted as completed:
// ServerStats.StreamsCompleted is documented as "streams whose handler
// returned and whose trailers were queued" (README: "Streams that ended with
// trailers").
func TestStreamsCompletedExcludesStreamsOfACutConnection(t *testing.T) {
	p := newProbe()
	tg := newTarget(t, wsgrpc.ServerOption{KeepAliveInterval: time.Second, KeepAliveTimeout: 5 * time.Second}, p)
	c := tg.dial(frameclient.Options{Window: 64 << 10})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if _, err := c.Open(ctx, pathLinger, marshal(t, &pb.Empty{})); err != nil {
		t.Fatal(err)
	}
	eventually(t, 5*time.Second, "Linger handler running", func() bool { return tg.srv.Stats().ActiveStreams == 1 })

	if err := tg.proxy.Disable(); err != nil {
		t.Fatal(err)
	}
	// The connection goes first; the handler returns lingerFor later, into a
	// closed send queue.
	eventually(t, 5*time.Second, "connection released", func() bool { return tg.srv.Stats().ActiveConnections == 0 })
	tg.gaugesDrain(5 * time.Second)
	if n := p.cancelled.Load(); n != 1 {
		t.Fatalf("Linger handler context not cancelled (cancelled = %d)", n)
	}
	if s := tg.srv.Stats(); s.StreamsCompleted != 0 {
		t.Fatalf("StreamsCompleted = %d for a stream whose trailers could not be queued (connection already gone)", s.StreamsCompleted)
	}
}
