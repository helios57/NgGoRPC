package wsgrpc

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// pipePeer serves srv over one end of a net.Pipe through a StreamFrameConn —
// the byte-stream transport WebTransport uses — and is the client on the
// other end. closes receives every close code the server sends; done closes
// when ServeConn returns.
type pipePeer struct {
	client net.Conn
	closes chan websocket.StatusCode
	done   chan struct{}
}

func servePipe(t *testing.T, srv *Server, info ConnectionInfo) *pipePeer {
	t.Helper()
	server, client := net.Pipe()
	p := &pipePeer{client: client, closes: make(chan websocket.StatusCode, 8), done: make(chan struct{})}
	conn := NewStreamFrameConn(server, 4<<20, func(code websocket.StatusCode, _ string) error {
		select {
		case p.closes <- code:
		default:
		}
		return server.Close()
	})
	go func() {
		defer close(p.done)
		srv.ServeConn(context.Background(), conn, info, nil)
	}()
	t.Cleanup(func() { _ = client.Close(); _ = server.Close() })
	return p
}

func (p *pipePeer) write(t *testing.T, streamID uint32, flags uint8, payload []byte) {
	t.Helper()
	if _, err := p.client.Write(encodeFrame(streamID, flags, payload)); err != nil {
		t.Fatal(err)
	}
}

func (p *pipePeer) waitDone(t *testing.T) {
	t.Helper()
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		t.Fatal("ServeConn still running: the transport was not closed")
	}
}

// A writer that times out must close a byte-stream transport itself: unlike a
// WebSocket library, nothing underneath closes it, and the read loop would
// otherwise keep the connection — and its full send queue — alive.
func TestWriterTimeoutClosesStreamTransport(t *testing.T) {
	srv := NewServer(ServerOption{
		InsecureSkipVerify: true,
		MaxSendQueueBytes:  64 * 1024,
		WriteTimeout:       200 * time.Millisecond,
		KeepAliveInterval:  time.Hour,
	})
	srv.RegisterService(fcService(0), nil)
	p := servePipe(t, srv, ConnectionInfo{})

	p.write(t, 1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(t, 1, FlagDATA|FlagEOS, mustMarshal(t, &pb.Empty{}))
	// ...and never read.

	p.waitDone(t)
	if code := <-p.closes; code != websocket.StatusGoingAway {
		t.Fatalf("closed with %d, want 1001", code)
	}
	if n := srv.Stats().SlowConsumerDisconnects; n != 1 {
		t.Fatalf("SlowConsumerDisconnects = %d, want 1", n)
	}
}

// Shutdown must end connections on byte-stream transports too.
func TestShutdownClosesStreamTransport(t *testing.T) {
	srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: time.Hour})
	p := servePipe(t, srv, ConnectionInfo{})
	p.write(t, 0, FlagPING, nil) // make sure the connection is registered
	if _, err := io.ReadFull(p.client, make([]byte, 9)); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	p.waitDone(t)
}

// A revocation that runs while a connection is still being admitted — after
// its ticket was redeemed, before it is registered — still reaches it.
func TestRevocationDuringAdmissionReachesTheConnection(t *testing.T) {
	srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: time.Hour})
	match := func(ci ConnectionInfo) bool { return ci.Principal == "alice" }

	admitted := time.Now()
	if n := srv.CloseConnectionsWhere(match, websocket.StatusPolicyViolation, "revoked"); n != 0 {
		t.Fatalf("closed %d live connections, want 0", n)
	}
	p := servePipe(t, srv, ConnectionInfo{Principal: "alice", AuthenticatedAt: admitted})
	p.waitDone(t)
	if code := <-p.closes; code != websocket.StatusPolicyViolation {
		t.Fatalf("closed with %d, want 1008", code)
	}

	// Negative control: admitted after the revocation, so not affected.
	q := servePipe(t, srv, ConnectionInfo{Principal: "alice", AuthenticatedAt: time.Now()})
	select {
	case <-q.done:
		t.Fatal("a connection admitted after the revocation was closed")
	case <-time.After(300 * time.Millisecond):
	}
	_ = q.client.Close()
	q.waitDone(t)
}

func TestOversizedHeadersAreRefused(t *testing.T) {
	p := dialFC(t, ServerOption{}, 0)
	big := "path: /fc.Test/Fast\nx-big: " + strings.Repeat("a", maxHeadersBytes)
	p.write(1, FlagHEADERS, []byte(big))
	f := p.must(1, FlagRST_STREAM)
	if code := binary.BigEndian.Uint32(f.Payload); code != rstFrameSizeError {
		t.Fatalf("RST code %d, want FRAME_SIZE_ERROR", code)
	}
}

// Whatever a handler puts in its metadata or status message, the HEADERS and
// TRAILERS blocks the server emits stay one line per key.
func TestEmittedMetadataCannotAddLines(t *testing.T) {
	srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: time.Hour})
	srv.RegisterService(&grpc.ServiceDesc{
		ServiceName: "inj.Test",
		HandlerType: (*any)(nil),
		Streams: []grpc.StreamDesc{{StreamName: "Echo", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
			_ = stream.SendHeader(metadata.Pairs("x-h", "a\r\npath: /evil", "bad key", "v"))
			stream.SetTrailer(metadata.Pairs("x-t", "b\ngrpc-status: 0", "grpc-status", "0"))
			return status.Error(codes.NotFound, "no user x\ngrpc-status: 0")
		}}},
	}, nil)
	conn, _, err := websocket.Dial(context.Background(), startServer(t, srv), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()
	writeFrame(t, conn, 1, FlagHEADERS, []byte("path: /inj.Test/Echo"))
	writeFrame(t, conn, 1, FlagDATA|FlagEOS, mustMarshal(t, &pb.Empty{}))

	headers := string(readFrameOn(t, conn, 1).Payload)
	if strings.Count(headers, "\n") != 0 || strings.Contains(headers, "bad key") {
		t.Fatalf("headers %q: want exactly the one x-h line", headers)
	}
	trailers := string(readFrameOn(t, conn, 1).Payload)
	for _, line := range strings.Split(trailers, "\n")[1:] {
		if strings.HasPrefix(line, "grpc-status") {
			t.Fatalf("trailers %q: a second grpc-status line", trailers)
		}
	}
	if !strings.HasPrefix(trailers, "grpc-status:5\n") || strings.Count(trailers, "\n") != 2 {
		t.Fatalf("trailers %q: want grpc-status, grpc-message and x-t, one line each", trailers)
	}
}

func TestStreamWindowFitsTheReceiveBudget(t *testing.T) {
	for _, tc := range []struct {
		opt  ServerOption
		want int64
	}{
		{ServerOption{}, 64 * 1024},
		{ServerOption{StreamWindowBytes: 1 << 20, MaxRecvQueueBytes: 1 << 20, MaxConcurrentStreams: 10}, (1 << 20) / 10},
		{ServerOption{StreamWindowBytes: 1 << 40, MaxRecvQueueBytes: 1 << 40, MaxConcurrentStreams: 1}, maxGrantWindow},
		{ServerOption{StreamWindowBytes: -1}, -1},
	} {
		if got := NewServer(tc.opt).options.StreamWindowBytes; got != tc.want {
			t.Errorf("%+v: window %d, want %d", tc.opt, got, tc.want)
		}
	}
}

func TestStreamFrameConnReadsLargeFramesAsTheyArrive(t *testing.T) {
	payload := bytes.Repeat([]byte("z"), 300_000)
	in := append(encodeFrame(3, FlagDATA, payload), encodeFrame(5, FlagDATA, []byte("next"))...)
	conn := NewStreamFrameConn(&rwBuffer{bytes.NewReader(in)}, 1<<20, nil)
	for _, want := range []int{len(payload), 4} {
		f, err := conn.ReadFrame(context.Background())
		if err != nil || len(f) != 9+want {
			t.Fatalf("frame: len %d err %v, want %d", len(f), err, 9+want)
		}
	}

	// A length field beyond the limit is refused; a truncated frame is an error.
	// Slightly over: skipped, reported with its header, and the next frame
	// is read normally. Far over: refused without a header.
	in = append(encodeFrame(7, FlagDATA, make([]byte, 100)), encodeFrame(9, FlagDATA, []byte("ok"))...)
	conn = NewStreamFrameConn(&rwBuffer{bytes.NewReader(in)}, 1<<20, nil)
	conn.SetMaxPayload(99)
	if f, err := conn.ReadFrame(context.Background()); !errors.Is(err, errFrameTooLarge) || len(f) != 9 || f[4] != 7 {
		t.Fatalf("slightly over limit: %v %v", f, err)
	}
	if f, err := conn.ReadFrame(context.Background()); err != nil || string(f[9:]) != "ok" {
		t.Fatalf("frame after a skipped one: %q %v", f, err)
	}
	conn = NewStreamFrameConn(&rwBuffer{bytes.NewReader(encodeFrame(1, FlagDATA, make([]byte, 2000)))}, 1<<20, nil)
	conn.SetMaxPayload(99)
	if f, err := conn.ReadFrame(context.Background()); !errors.Is(err, errFrameTooLarge) || f != nil {
		t.Fatalf("far over limit: %v %v", f, err)
	}
	conn = NewStreamFrameConn(&rwBuffer{bytes.NewReader(encodeFrame(1, FlagDATA, payload)[:100_000])}, 1<<20, nil)
	if _, err := conn.ReadFrame(context.Background()); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncated: %v", err)
	}
}

type rwBuffer struct{ io.Reader }

func (rwBuffer) Write(p []byte) (int, error) { return len(p), nil }

// A reused or even stream ID is refused: replacing a live stream would run a
// handler outside MaxConcurrentStreams and orphan the old one.
func TestStreamIDsMustBeOddAndIncreasing(t *testing.T) {
	p := dialFC(t, ServerOption{MaxConcurrentStreams: 1}, 0)
	// A small window stops the firehose after a few messages, so the RSTs
	// below never queue behind an unbounded flood of DATA.
	p.hello(1000)
	p.write(3, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(3, FlagDATA|FlagEOS, mustMarshal(t, &pb.Empty{}))
	p.must(3, FlagDATA)
	for _, id := range []uint32{3, 1, 4} {
		p.write(id, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
		f := p.must(id, FlagRST_STREAM)
		if code := binary.BigEndian.Uint32(f.Payload); code != rstProtocolError {
			t.Fatalf("stream %d: RST code %d, want PROTOCOL_ERROR", id, code)
		}
	}
}

// Empty messages cost window credit (their frame header), so a client cannot
// make a stream buffer without bound by sending them to a handler that does
// not read.
func TestEmptyMessagesConsumeWindow(t *testing.T) {
	p := dialFC(t, ServerOption{}, 0)
	p.hello(1000)
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(1, FlagDATA|FlagEOS, mustMarshal(t, &pb.Empty{}))
	// 300-character messages are 303 bytes + 9: three fit in 1000.
	if n := p.count(1, 300*time.Millisecond, 10); n != 3 {
		t.Fatalf("received %d messages in a 1000-byte window, want 3", n)
	}
	if w := (&streamWindow{max: 1000}).charge(0); w != frameHeaderSize {
		t.Fatalf("an empty message costs %d, want %d", w, frameHeaderSize)
	}
}

// A DATA frame over MaxPayloadSize ends its stream with FRAME_SIZE_ERROR
// (PROTOCOL.md §10.1) instead of leaving the call waiting; the connection and
// its other streams carry on.
func TestOversizedDataFrameResetsItsStream(t *testing.T) {
	p := dialFC(t, ServerOption{MaxPayloadSize: 1000}, 0)
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Fast"))
	p.write(1, FlagDATA|FlagEOS, make([]byte, 1010))
	f := p.must(1, FlagRST_STREAM)
	if code := binary.BigEndian.Uint32(f.Payload); code != rstFrameSizeError {
		t.Fatalf("RST code %d, want FRAME_SIZE_ERROR", code)
	}

	p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast"))
	p.write(3, FlagDATA|FlagEOS, mustMarshal(t, &pb.HelloRequest{Name: "x"}))
	p.must(3, FlagDATA)
}
