package chaos_test

import (
	"context"
	"errors"
	"testing"
	"time"

	toxiclient "github.com/Shopify/toxiproxy/v2/client"

	"github.com/helios57/NgGoRPC/tests/chaos/frameclient"
	"github.com/helios57/NgGoRPC/wsgrpc/v2"
	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// The slicer toxic cuts the byte stream, both ways, into pieces of 1 to 13
// bytes, so frame headers (9 bytes) and WebSocket headers arrive split across
// reads. Every frame must come out whole and every payload byte-identical.
func TestSlicedDeliveryReassemblesFrames(t *testing.T) {
	p := newProbe()
	// PINGs every 200 ms, so keep-alive runs over the sliced connection, but
	// a timeout as long as the test: a PONG queues behind up to ~200 KB of
	// sliced data, which takes seconds on a slow runner.
	tg := newTarget(t, wsgrpc.ServerOption{KeepAliveInterval: 200 * time.Millisecond, KeepAliveTimeout: time.Minute}, p)
	slices := toxiclient.Attributes{"average_size": 7, "size_variation": 6, "delay": 10}
	tg.toxic("slice_down", "slicer", "downstream", slices)
	tg.toxic("slice_up", "slicer", "upstream", slices)
	c := tg.dial(frameclient.Options{Window: 64 << 10})

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// Client to server and back: a bidi stream echoing messages whose sizes
	// straddle the header and slice sizes. One message in flight at a time
	// keeps the upload within the server's window (this client does not pace
	// its uploads).
	echo, err := c.Open(ctx, pathEchoStream, nil)
	if err != nil {
		t.Fatal(err)
	}
	sizes := []int{0, 1, 6, 7, 8, 9, 10, 13, 100, 1000, 4095, 4096, 16384, 30000}
	for i, size := range sizes {
		want := pattern(i, size)
		if err := echo.Send(ctx, marshal(t, &pb.HelloRequest{Name: want}), false); err != nil {
			t.Fatal(err)
		}
		f, err := echo.Recv(ctx)
		for err == nil && f.Flags == frameclient.FlagWindowUpdate { // credit for the upload
			f, err = echo.Recv(ctx)
		}
		if err != nil {
			t.Fatalf("echo %d: %v", i, err)
		}
		if f.Flags&frameclient.FlagDATA == 0 || responseText(t, f.Payload) != want {
			t.Fatalf("echo %d (%d bytes): flags 0x%02x, payload corrupted", i, size, f.Flags)
		}
	}
	if err := c.Send(ctx, echo.ID, frameclient.FlagEOS, nil); err != nil {
		t.Fatal(err)
	}
	if r, err := echo.Collect(ctx, nil); err != nil || r.Status != 0 {
		t.Fatalf("echo stream end: %v, status %d", err, r.Status)
	}

	// Server to client: a server stream, every message checked.
	const n, size = 60, 3000
	r, err := c.Call(ctx, pathCount, marshal(t, &pb.Tick{Count: n, Timestamp: size}))
	if err != nil {
		t.Fatal(err)
	}
	if r.Status != 0 || len(r.Messages) != n {
		t.Fatalf("server stream: status %d, %d of %d messages", r.Status, len(r.Messages), n)
	}
	for i, m := range r.Messages {
		if responseText(t, m) != pattern(i, size) {
			t.Fatalf("server stream message %d is corrupted", i)
		}
	}

	// A unary call with a large request.
	big := pattern(99, 20000)
	if r, err := c.Call(ctx, pathEcho, marshal(t, &pb.HelloRequest{Name: big})); err != nil || r.Status != 0 ||
		len(r.Messages) != 1 || responseText(t, r.Messages[0]) != big {
		t.Fatalf("unary: %v, status %d", err, r.Status)
	}

	if c.Pings() == 0 {
		t.Fatal("no keep-alive round over the sliced connection")
	}
	s := tg.srv.Stats()
	if s.StreamsCompleted != 3 || s.FramesRejectedTooLarge != 0 || s.ActiveConnections != 1 || s.SlowConsumerDisconnects != 0 {
		t.Fatalf("stats: %+v", s)
	}
	c.Close()
	tg.gaugesDrain(5 * time.Second)
}

// The limit_data toxic closes the connection after a fixed number of bytes
// towards the client, so the last frame is cut in the middle. Every frame the
// client did get is whole and correct, nothing half-received is passed on, and
// the server releases the connection and the stream.
func TestTruncatedDeliveryMidFrame(t *testing.T) {
	p := newProbe()
	tg := newTarget(t, wsgrpc.ServerOption{KeepAliveInterval: time.Second, KeepAliveTimeout: 5 * time.Second}, p)
	c := tg.dial(frameclient.Options{Window: 64 << 10})
	// Counted from the toxic's creation: the upgrade and settings are past.
	tg.toxic("limit", "limit_data", "downstream", toxiclient.Attributes{"bytes": 50_000})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	const n, size = 100, 3000
	r, err := c.Call(ctx, pathCount, marshal(t, &pb.Tick{Count: n, Timestamp: size}))
	if !errors.Is(err, frameclient.ErrConnectionEnded) {
		t.Fatalf("server stream over a truncated connection: err %v, status %d, %d messages", err, r.Status, len(r.Messages))
	}
	// 50 000 bytes hold 16 whole 3 KB frames and part of the 17th.
	if len(r.Messages) == 0 || len(r.Messages) >= n {
		t.Fatalf("%d messages before the cut", len(r.Messages))
	}
	for i, m := range r.Messages {
		if responseText(t, m) != pattern(i, size) {
			t.Fatalf("message %d is corrupted", i)
		}
	}
	t.Logf("%d whole messages before the cut; client error: %v", len(r.Messages), err)

	took := tg.gaugesDrain(10 * time.Second)
	t.Logf("gauges back to 0 %v after the client saw the cut", took)
	if s := tg.srv.Stats(); s.ConnectionsAccepted != 1 || s.SlowConsumerDisconnects != 0 {
		t.Fatalf("stats: %+v", s)
	}
	if n := p.cancelled.Load(); n != 1 {
		t.Fatalf("Count handler context not cancelled (cancelled = %d)", n)
	}
}
