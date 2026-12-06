package chaos_test

import (
	"context"
	"testing"
	"time"

	toxiclient "github.com/Shopify/toxiproxy/v2/client"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/helios57/NgGoRPC/tests/chaos/frameclient"
	"github.com/helios57/NgGoRPC/wsgrpc/v2"
	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// A link too slow for a flooding stream, under SlowConsumerResetStream: the
// client reads and grants credit at once, but the bandwidth toxic delivers
// 16 KB/s, so a 16 KiB frame's credit comes back only after about a second,
// more than WriteTimeout. The flooding stream is reset with RESOURCE_EXHAUSTED;
// a small stream on the same connection, running at the same time, completes,
// and so does a call after the reset.
func TestBandwidthResetStreamDropsOnlyTheFloodingStream(t *testing.T) {
	const (
		window    = 32 << 10
		floodSize = 16 << 10
	)
	p := newProbe()
	tg := newTarget(t, wsgrpc.ServerOption{
		SlowConsumerPolicy: wsgrpc.SlowConsumerResetStream,
		WriteTimeout:       300 * time.Millisecond,
		KeepAliveInterval:  500 * time.Millisecond,
		KeepAliveTimeout:   10 * time.Second, // PONGs queue behind a window of data at 16 KB/s
	}, p)
	tg.toxic("bw_down", "bandwidth", "downstream", toxiclient.Attributes{"rate": 16})
	c := tg.dial(frameclient.Options{Window: window})

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	flood, err := c.Open(ctx, pathFlood, marshal(t, &pb.Tick{Timestamp: floodSize}))
	if err != nil {
		t.Fatal(err)
	}
	small, err := c.Open(ctx, pathCount, marshal(t, &pb.Tick{Count: 20, Timestamp: 100}))
	if err != nil {
		t.Fatal(err)
	}

	floodDone := make(chan frameclient.Result, 1)
	go func() {
		r, err := flood.Collect(ctx, nil)
		if err != nil {
			t.Errorf("flood stream: %v", err)
		}
		floodDone <- r
	}()
	sr, err := small.Collect(ctx, nil)
	if err != nil {
		t.Fatalf("small stream: %v", err)
	}
	if sr.Status != 0 || len(sr.Messages) != 20 {
		t.Fatalf("small stream: status %d, rst %d, %d of 20 messages", sr.Status, sr.RST, len(sr.Messages))
	}
	for i, m := range sr.Messages {
		if responseText(t, m) != pattern(i, 100) {
			t.Fatalf("small stream message %d is corrupted", i)
		}
	}

	fr := <-floodDone
	if fr.RST != frameclient.RSTResourceExhausted || fr.Status != -1 {
		t.Fatalf("flood stream ended with rst %d, status %d; want RST_STREAM RESOURCE_EXHAUSTED and no trailers", fr.RST, fr.Status)
	}
	select {
	case err := <-p.floodErr:
		if status.Code(err) != codes.ResourceExhausted {
			t.Fatalf("flood SendMsg error %v, want ResourceExhausted", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("flood handler's SendMsg did not fail")
	}

	// Bounded: what the handler got accepted but the client never saw is
	// within the stream's window (frames are charged with their header, so
	// payload bytes are an upper bound).
	sent, got := p.floodSent.Load(), int64(len(fr.Messages))*floodSize
	t.Logf("flood: %d bytes accepted by SendMsg, %d delivered", sent, got)
	if sent-got > window {
		t.Fatalf("server held %d flood bytes beyond what was delivered, more than the %d-byte window", sent-got, window)
	}

	if r, err := c.Call(ctx, pathEcho, marshal(t, &pb.HelloRequest{Name: "after"})); err != nil || r.Status != 0 {
		t.Fatalf("call after the reset: %v, status %d", err, r.Status)
	}
	s := tg.srv.Stats()
	if s.StreamsDroppedSlowConsumer != 1 || s.SlowConsumerDisconnects != 0 || s.ActiveConnections != 1 {
		t.Fatalf("stats: %+v", s)
	}
	if c.Err() != nil {
		t.Fatalf("connection ended: %v", c.Err())
	}

	c.Close()
	tg.gaugesDrain(5 * time.Second)
}

// The same slow link under SlowConsumerCloseConnection and without per-stream
// flow control: the flood fills every buffer up to the proxy, one transport
// write then takes longer than WriteTimeout, and the whole connection is
// dropped with every stream on it — without a close frame.
func TestBandwidthCloseConnectionDropsTheConnection(t *testing.T) {
	const (
		floodSize  = 256 << 10
		queueBytes = 256 << 10
	)
	p := newProbe()
	tg := newTarget(t, wsgrpc.ServerOption{
		SlowConsumerPolicy: wsgrpc.SlowConsumerCloseConnection,
		WriteTimeout:       500 * time.Millisecond,
		MaxSendQueueBytes:  queueBytes,
		KeepAliveInterval:  time.Second,
		KeepAliveTimeout:   10 * time.Second,
	}, p)
	tg.toxic("bw_down", "bandwidth", "downstream", toxiclient.Attributes{"rate": 32})
	c := tg.dial(frameclient.Options{})

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := c.Open(ctx, pathHold, marshal(t, &pb.Empty{})); err != nil {
		t.Fatal(err)
	}
	flood, err := c.Open(ctx, pathFlood, marshal(t, &pb.Tick{Timestamp: floodSize}))
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = flood.Collect(ctx, nil) }()

	select {
	case err := <-p.floodErr:
		t.Logf("flood handler stopped after %d bytes: %v", p.floodSent.Load(), err)
	case <-time.After(20 * time.Second):
		t.Fatalf("flood handler still sending after 20 s (%d bytes accepted)", p.floodSent.Load())
	}
	tg.gaugesDrain(10 * time.Second)
	s := tg.srv.Stats()
	if s.SlowConsumerDisconnects != 1 || s.StreamsDroppedSlowConsumer != 0 {
		t.Fatalf("stats: %+v", s)
	}
	if p.cancelled.Load() != 2 {
		t.Fatalf("%d of 2 handler contexts cancelled", p.cancelled.Load())
	}
	// Bounded: SendMsg blocked once the send queue and the transport's
	// buffers were full, instead of the server buffering the endless flood.
	if sent := p.floodSent.Load(); sent > 64<<20 {
		t.Fatalf("server accepted %d flood bytes over a 32 KB/s link before giving up", sent)
	}
	// What the buffers already hold still trickles out at 32 KB/s ahead of the
	// FIN; lift the limit so the client sees the end now.
	if err := tg.proxy.RemoveToxic("bw_down"); err != nil {
		t.Fatal(err)
	}
	eventually(t, 10*time.Second, "client sees the connection end", func() bool { return c.Err() != nil })
	// The writer that gave up is the only path to the client, so no close
	// frame can follow it: the TCP connection is dropped, which a browser
	// reports as 1006 (PROTOCOL.md §7.3).
	if code := c.CloseStatus(); code != -1 {
		t.Fatalf("client saw close code %d, want none (a dropped connection)", code)
	}
}
