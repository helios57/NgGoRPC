package wsgrpc

import (
	"context"
	"encoding/binary"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// fcService: Firehose streams 300-character messages until cancelled;
// Collect<delay> sleeps, then counts uploaded messages and answers.
func fcService(slow time.Duration) *grpc.ServiceDesc {
	collect := func(delay time.Duration) func(any, grpc.ServerStream) error {
		return func(_ any, stream grpc.ServerStream) error {
			time.Sleep(delay)
			n := 0
			for {
				var req pb.HelloRequest
				if err := stream.RecvMsg(&req); err != nil {
					if errors.Is(err, context.Canceled) {
						return err
					}
					break
				}
				n++
			}
			return stream.SendMsg(&pb.HelloResponse{Message: strings.Repeat("x", n)})
		}
	}
	return &grpc.ServiceDesc{
		ServiceName: "fc.Test",
		HandlerType: (*any)(nil),
		Streams: []grpc.StreamDesc{
			{StreamName: "Firehose", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
				msg := &pb.HelloResponse{Message: strings.Repeat("y", 300)}
				for {
					if err := stream.SendMsg(msg); err != nil {
						return err
					}
				}
			}},
			{StreamName: "Slow", ClientStreams: true, Handler: collect(slow)},
			{StreamName: "Fast", ClientStreams: true, Handler: collect(0)},
		},
	}
}

// fcPeer is a raw protocol client. A background goroutine reads every frame,
// because coder/websocket closes the connection when a Read times out. Once
// the connection ends, frames is closed and readErr holds the reason.
type fcPeer struct {
	t       *testing.T
	conn    *websocket.Conn
	frames  chan *Frame
	readErr error
}

func dialFC(t *testing.T, opt ServerOption, slow time.Duration) *fcPeer {
	t.Helper()
	opt.InsecureSkipVerify = true
	if opt.KeepAliveInterval == 0 {
		opt.KeepAliveInterval = time.Hour
	}
	srv := NewServer(opt)
	srv.RegisterService(fcService(slow), nil)
	conn, _, err := websocket.Dial(context.Background(), startServer(t, srv), nil)
	if err != nil {
		t.Fatal(err)
	}
	return newFCPeer(t, conn)
}

func newFCPeer(t *testing.T, conn *websocket.Conn) *fcPeer {
	t.Helper()
	conn.SetReadLimit(8 << 20)
	p := &fcPeer{t: t, conn: conn, frames: make(chan *Frame, 1<<16)}
	go func() {
		defer close(p.frames)
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				p.readErr = err
				return
			}
			f, err := decodeFrame(data, 8<<20)
			if err != nil {
				p.readErr = err
				return
			}
			p.frames <- f
		}
	}()
	t.Cleanup(func() { _ = conn.CloseNow() })
	return p
}

// closed waits up to wait for the connection to end and returns its close
// status (-1 if it ended without one, 0 if it is still open).
func (p *fcPeer) closed(wait time.Duration) websocket.StatusCode {
	p.t.Helper()
	deadline := time.After(wait)
	for {
		select {
		case _, ok := <-p.frames:
			if !ok {
				return websocket.CloseStatus(p.readErr)
			}
		case <-deadline:
			return 0
		}
	}
}

func (p *fcPeer) write(streamID uint32, flags uint8, payload []byte) {
	p.t.Helper()
	writeFrame(p.t, p.conn, streamID, flags, payload)
}

// next returns the next frame on streamID matching mask, or nil after wait.
func (p *fcPeer) next(streamID uint32, mask uint8, wait time.Duration) *Frame {
	p.t.Helper()
	deadline := time.After(wait)
	for {
		select {
		case f, ok := <-p.frames:
			if !ok {
				p.t.Fatal("connection closed")
			}
			if f.StreamID == streamID && f.Flags&mask != 0 {
				return f
			}
		case <-deadline:
			return nil
		}
	}
}

func (p *fcPeer) must(streamID uint32, mask uint8) *Frame {
	p.t.Helper()
	f := p.next(streamID, mask, 3*time.Second)
	if f == nil {
		p.t.Fatalf("no frame with flags 0x%02x on stream %d", mask, streamID)
	}
	return f
}

// hello sends the client hello and returns the server's settings payload.
func (p *fcPeer) hello(window int) string {
	p.t.Helper()
	p.write(0, FlagHEADERS, []byte("nggorpc-window: "+strconv.Itoa(window)))
	return string(p.must(0, FlagHEADERS).Payload)
}

func (p *fcPeer) windowUpdate(streamID uint32, inc uint32) {
	p.t.Helper()
	b := make([]byte, 4)
	binary.BigEndian.PutUint32(b, inc)
	p.write(streamID, FlagWINDOW_UPDATE, b)
}

// count counts DATA frames on streamID until none arrives for quiet, or max.
func (p *fcPeer) count(streamID uint32, quiet time.Duration, max int) int {
	p.t.Helper()
	n := 0
	for n < max && p.next(streamID, FlagDATA, quiet) != nil {
		n++
	}
	return n
}

func TestHelloIsAnsweredWithSettings(t *testing.T) {
	p := dialFC(t, ServerOption{
		StreamWindowBytes:    4096,
		WebTransportURL:      "https://rpc.example.test:443/wt",
		WebTransportCertHash: "abc=",
	}, 0)
	got := p.hello(1000)
	for _, want := range []string{
		"nggorpc-window: 4096",
		"nggorpc-webtransport: https://rpc.example.test:443/wt",
		"nggorpc-webtransport-cert-hash: abc=",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("settings %q lack %q", got, want)
		}
	}
}

// A server with flow control disabled still answers the hello — settings
// mean "this server speaks 1.2" — but announces no window, and paces nothing.
func TestHelloWithoutFlowControlGetsSettingsWithoutWindow(t *testing.T) {
	p := dialFC(t, ServerOption{StreamWindowBytes: -1}, 0)
	if got := p.hello(1000); got != "" {
		t.Fatalf("settings %q: want empty, no window", got)
	}
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(1, FlagDATA|FlagEOS, nil)
	if n := p.count(1, time.Second, 20); n < 20 {
		t.Fatalf("only %d messages without flow control", n)
	}
}

// A hello without a usable window is answered too, without the server's
// window: the server would otherwise expect credit pacing the client never
// agreed to. A second hello is ignored.
func TestHelloWithoutWindowAndRepeatedHello(t *testing.T) {
	p := dialFC(t, ServerOption{WebTransportURL: "https://rpc.example.test/wt"}, 0)
	p.write(0, FlagHEADERS, []byte("x-other: 1\nnggorpc-window: 0\nnot a line"))
	if got := string(p.must(0, FlagHEADERS).Payload); got != "nggorpc-webtransport: https://rpc.example.test/wt" {
		t.Fatalf("settings %q", got)
	}
	p.write(0, FlagHEADERS, []byte("nggorpc-window: 1000"))
	if f := p.next(0, FlagHEADERS, 200*time.Millisecond); f != nil {
		t.Fatalf("a second hello was answered: %q", f.Payload)
	}
	// Not flow controlled: more than a 1000-byte window arrives.
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(1, FlagDATA|FlagEOS, nil)
	if n := p.count(1, time.Second, 20); n < 20 {
		t.Fatalf("only %d messages: the second hello enabled flow control", n)
	}
}

// The point of per-stream windows: a stream the client does not grant credit
// to stops at its window, and other streams on the socket keep flowing.
func TestSendWindowStallsOnlyItsStream(t *testing.T) {
	p := dialFC(t, ServerOption{}, 0)
	p.hello(1000) // each Firehose message is ~303 bytes: 3 fit

	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(1, FlagDATA|FlagEOS, nil)
	if n := p.count(1, 300*time.Millisecond, 100); n != 3 {
		t.Fatalf("got %d messages inside a 1000-byte window, want 3", n)
	}

	p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast"))
	p.write(3, FlagDATA|FlagEOS, mustMarshal(t, &pb.HelloRequest{Name: "a"}))
	p.must(3, FlagDATA)

	p.windowUpdate(1, 606) // two more messages' worth
	if n := p.count(1, 300*time.Millisecond, 100); n != 2 {
		t.Fatalf("got %d messages after a 606-byte grant, want 2", n)
	}
}

// Uploads: with flow control the read pump never waits for a slow handler, so
// a stream whose handler has not started reading cannot stall its neighbours.
func TestSlowUploadHandlerDoesNotStallOtherStreams(t *testing.T) {
	p := dialFC(t, ServerOption{StreamWindowBytes: 64 * 1024}, time.Second)
	p.hello(1 << 20)

	msg := mustMarshal(t, &pb.HelloRequest{Name: "abc"})
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Slow"))
	for range 29 { // well past the 10-slot channel
		p.write(1, FlagDATA, msg)
	}
	p.write(1, FlagDATA|FlagEOS, msg)

	start := time.Now()
	p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast"))
	p.write(3, FlagDATA|FlagEOS, msg)
	p.must(3, FlagDATA)
	if d := time.Since(start); d > 500*time.Millisecond {
		t.Fatalf("stream 3 took %v: the pump waited for stream 1's handler", d)
	}

	// Stream 1 still sees all 30 messages, and its credit comes back.
	var granted uint32
	for {
		f := p.must(1, FlagDATA|FlagWINDOW_UPDATE)
		if f.Flags&FlagWINDOW_UPDATE != 0 {
			granted += binary.BigEndian.Uint32(f.Payload)
			continue
		}
		var resp pb.HelloResponse
		if err := proto.Unmarshal(f.Payload, &resp); err != nil {
			t.Fatal(err)
		}
		if len(resp.Message) != 30 {
			t.Fatalf("handler saw %d messages, want 30", len(resp.Message))
		}
		break
	}
	if want := uint32(30 * (len(msg) + frameHeaderSize)); granted != want {
		t.Fatalf("granted %d bytes, want %d", granted, want)
	}
}

func TestStreamsBeforeHelloAreNotFlowControlled(t *testing.T) {
	p := dialFC(t, ServerOption{}, 0)
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(1, FlagDATA|FlagEOS, nil)
	p.must(1, FlagDATA) // HEADERS processed before the hello
	p.write(0, FlagHEADERS, []byte("nggorpc-window: 1000"))
	if n := p.count(1, time.Second, 50); n < 50 {
		t.Fatalf("legacy stream got only %d more messages", n)
	}
}

func TestStreamWindow(t *testing.T) {
	w := newStreamWindow(100)
	if got := w.charge(500); got != 100 {
		t.Fatalf("oversized frame charged %d, want the whole window", got)
	}
	ctx := context.Background()
	if err := w.acquire(ctx, 100); err != nil {
		t.Fatal(err)
	}
	short, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if err := w.acquire(short, 1); err == nil {
		t.Fatal("acquire succeeded on an empty window")
	}
	done := make(chan error, 1)
	go func() { done <- w.acquire(ctx, 60) }()
	w.add(50)
	select {
	case err := <-done:
		t.Fatalf("acquire(60) returned (%v) with 50 available", err)
	case <-time.After(20 * time.Millisecond):
	}
	w.add(1 << 30) // over-grant is clamped to the window
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if w.avail != 40 {
		t.Fatalf("avail %d after clamp and acquire, want 40", w.avail)
	}
}

func TestParseWindow(t *testing.T) {
	for in, want := range map[string]int64{"1": 1, "262144": 262144, "2147483647": maxWindow} {
		if got, ok := parseWindow(in); !ok || got != want {
			t.Errorf("parseWindow(%q) = %d, %v", in, got, ok)
		}
	}
	for _, in := range []string{"", "0", "-1", "2147483648", "1e3", "abc"} {
		if _, ok := parseWindow(in); ok {
			t.Errorf("parseWindow(%q) accepted", in)
		}
	}
}

func TestMalformedWindowUpdateIsIgnored(t *testing.T) {
	p := dialFC(t, ServerOption{}, 0)
	p.hello(1000)
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(1, FlagDATA|FlagEOS, nil)
	if n := p.count(1, 200*time.Millisecond, 100); n != 3 {
		t.Fatalf("got %d, want 3", n)
	}
	p.write(1, FlagWINDOW_UPDATE, []byte{1, 2}) // short
	p.windowUpdate(1, 0)                        // zero
	p.windowUpdate(99, 1000)                    // unknown stream
	p.windowUpdate(0, 1000)                     // connection level: not defined
	if n := p.count(1, 200*time.Millisecond, 100); n != 0 {
		t.Fatalf("malformed updates released %d messages", n)
	}
	p.windowUpdate(1, 303) // and the stream still works
	if n := p.count(1, 300*time.Millisecond, 100); n != 1 {
		t.Fatalf("got %d after a valid grant, want 1", n)
	}
}
