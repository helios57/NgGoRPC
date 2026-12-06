package wsgrpc

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// startServer serves srv over httptest and returns its ws:// URL.
func startServer(t *testing.T, srv *Server) string {
	t.Helper()
	hs := httptest.NewServer(http.HandlerFunc(srv.HandleWebSocket))
	t.Cleanup(hs.Close)
	return "ws" + strings.TrimPrefix(hs.URL, "http")
}

func mustMarshal(t *testing.T, m proto.Message) []byte {
	t.Helper()
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func writeFrame(t *testing.T, conn *websocket.Conn, streamID uint32, flags uint8, payload []byte) {
	t.Helper()
	if err := conn.Write(context.Background(), websocket.MessageBinary, encodeFrame(streamID, flags, payload)); err != nil {
		t.Fatalf("write frame (stream %d, flags 0x%02x): %v", streamID, flags, err)
	}
}

// readFrameOn returns the next frame on streamID, skipping others.
func readFrameOn(t *testing.T, conn *websocket.Conn, streamID uint32) *Frame {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read on stream %d: %v", streamID, err)
		}
		f, err := decodeFrame(data, 4*1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		if f.StreamID == streamID {
			return f
		}
	}
}

// collectService counts the client-streamed messages it receives, then
// answers with the count. It sleeps first so a client can get ahead of it.
func collectService(delay time.Duration) *grpc.ServiceDesc {
	return &grpc.ServiceDesc{
		ServiceName: "greeter.Greeter",
		HandlerType: (*interface{})(nil),
		Streams: []grpc.StreamDesc{{
			StreamName:    "Collect",
			ClientStreams: true,
			Handler: func(_ interface{}, stream grpc.ServerStream) error {
				time.Sleep(delay)
				n := 0
				for {
					var req pb.HelloRequest
					if err := stream.RecvMsg(&req); err != nil {
						if errors.Is(err, context.Canceled) {
							return err
						}
						break // io.EOF
					}
					n++
				}
				return stream.SendMsg(&pb.HelloResponse{Message: strings.Repeat("x", n)})
			},
		}},
	}
}

// DATA after the client's own EOS is a protocol error on that stream
// (PROTOCOL.md §9.5): the stream is reset with PROTOCOL_ERROR, gets no
// trailers, and the read pump and the other streams carry on.
func TestDataAfterEOSResetsTheStream(t *testing.T) {
	srv := NewServer(ServerOption{InsecureSkipVerify: true})
	srv.RegisterService(collectService(100*time.Millisecond), nil)
	conn, _, err := websocket.Dial(context.Background(), startServer(t, srv), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()

	msg := mustMarshal(t, &pb.HelloRequest{Name: "a"})
	writeFrame(t, conn, 1, FlagHEADERS, []byte("path: /greeter.Greeter/Collect"))
	writeFrame(t, conn, 1, FlagDATA, msg)
	writeFrame(t, conn, 1, FlagDATA|FlagEOS, msg)
	writeFrame(t, conn, 1, FlagDATA, msg) // protocol violation

	f := readFrameOn(t, conn, 1)
	if f.Flags != FlagRST_STREAM || binary.BigEndian.Uint32(f.Payload) != rstProtocolError {
		t.Fatalf("want RST_STREAM(PROTOCOL_ERROR), got flags 0x%02x payload %q", f.Flags, f.Payload)
	}

	// The connection must still be usable.
	writeFrame(t, conn, 3, FlagHEADERS, []byte("path: /greeter.Greeter/Collect"))
	writeFrame(t, conn, 3, FlagDATA|FlagEOS, msg)
	if f := readFrameOn(t, conn, 3); f.Flags&FlagDATA == 0 {
		t.Fatalf("connection unusable after DATA-after-EOS: flags 0x%02x", f.Flags)
	}
}

func TestDuplicatePathIsRefused(t *testing.T) {
	srv := NewServer(ServerOption{InsecureSkipVerify: true})
	srv.RegisterService(collectService(0), nil)
	conn, _, err := websocket.Dial(context.Background(), startServer(t, srv), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()

	writeFrame(t, conn, 1, FlagHEADERS, []byte("path: /greeter.Greeter/Collect\nx-note: a\npath: /admin.Admin/Wipe"))
	f := readFrameOn(t, conn, 1)
	if f.Flags&FlagRST_STREAM == 0 || binary.BigEndian.Uint32(f.Payload) != rstProtocolError {
		t.Fatalf("want RST_STREAM(PROTOCOL_ERROR), got flags 0x%02x payload %v", f.Flags, f.Payload)
	}
}

func TestOriginAllowlistIsExact(t *testing.T) {
	srv := NewServer(ServerOption{AllowedOrigins: []string{"https://app.example.ch", "HTTP://localhost:4200/"}})
	url := startServer(t, srv)
	host := strings.TrimPrefix(url, "ws://")

	cases := []struct {
		origin string
		ok     bool
	}{
		{"https://app.example.ch", true},
		{"https://APP.example.ch", true},
		{"http://localhost:4200", true},
		{"", true},                             // non-browser client
		{"http://app.example.ch", false},       // scheme matters
		{"https://app.example.ch:8443", false}, // port matters
		{"https://evil.example.ch", false},
		{"https://app.example.ch.evil.io", false},
		{"null", false},
		{"http://" + host, false}, // no same-host shortcut once a list is set
	}
	for _, tc := range cases {
		h := http.Header{}
		if tc.origin != "" {
			h.Set("Origin", tc.origin)
		}
		conn, resp, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{HTTPHeader: h})
		if tc.ok {
			if err != nil {
				t.Errorf("origin %q: want accepted, got %v", tc.origin, err)
				continue
			}
			_ = conn.CloseNow()
			continue
		}
		if err == nil {
			_ = conn.CloseNow()
			t.Errorf("origin %q: want refused, was accepted", tc.origin)
			continue
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Errorf("origin %q: want 403, got %v", tc.origin, resp)
		}
	}
	if got := srv.Stats().ConnectionsRejected; got != 6 {
		t.Errorf("ConnectionsRejected = %d, want 6", got)
	}
	if got := srv.Stats().AuthRejected; got != 0 {
		t.Errorf("AuthRejected = %d, want 0: an Origin refusal is not an authentication failure", got)
	}
}

func TestMemoryTicketStore(t *testing.T) {
	store := NewMemoryTicketStore()
	now := time.Unix(1_800_000_000, 0)
	store.now = func() time.Time { return now }
	ctx := context.Background()

	ticket, err := store.Issue(ctx, TicketClaims{Subject: "u1", SessionID: "s1", Tenant: "t1"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(ticket) != 43 || strings.ContainsAny(ticket, "+/=") {
		t.Fatalf("ticket %q is not 256-bit base64url without padding", ticket)
	}

	claims, err := store.Redeem(ctx, ticket)
	if err != nil || claims.SessionID != "s1" || claims.Tenant != "t1" {
		t.Fatalf("first redeem: %+v, %v", claims, err)
	}
	if !claims.ExpiresAt.Equal(now.Add(DefaultTicketTTL)) {
		t.Errorf("ExpiresAt = %v, want now+DefaultTicketTTL", claims.ExpiresAt)
	}
	if _, err := store.Redeem(ctx, ticket); !errors.Is(err, ErrTicketInvalid) {
		t.Fatalf("second redeem: want ErrTicketInvalid, got %v", err)
	}

	// Expiry, and the TTL cap.
	expiring, _ := store.Issue(ctx, TicketClaims{}, time.Hour)
	now = now.Add(MaxTicketTTL + time.Second)
	if _, err := store.Redeem(ctx, expiring); !errors.Is(err, ErrTicketInvalid) {
		t.Fatalf("a ticket asked for 1h must be capped at MaxTicketTTL; redeem after the cap: %v", err)
	}

	// Exactly one of many concurrent redemptions wins.
	contested, _ := store.Issue(ctx, TicketClaims{}, 0)
	var wins atomic.Int32
	var wg sync.WaitGroup
	for range 64 {
		wg.Go(func() {
			if _, err := store.Redeem(ctx, contested); err == nil {
				wins.Add(1)
			}
		})
	}
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("%d concurrent redemptions succeeded, want exactly 1", wins.Load())
	}
}

// unaryWhoAmI answers with the tenant of the connection's principal.
func whoAmIService() *grpc.ServiceDesc {
	return &grpc.ServiceDesc{
		ServiceName: "greeter.Greeter",
		HandlerType: (*interface{})(nil),
		Methods: []grpc.MethodDesc{{
			MethodName: "WhoAmI",
			Handler: func(_ interface{}, ctx context.Context, dec func(interface{}) error, _ grpc.UnaryServerInterceptor) (interface{}, error) {
				var req pb.HelloRequest
				if err := dec(&req); err != nil {
					return nil, err
				}
				p, ok := PrincipalFromContext(ctx)
				if !ok {
					return &pb.HelloResponse{Message: "anonymous"}, nil
				}
				return &pb.HelloResponse{Message: p.(*TicketClaims).Tenant}, nil
			},
		}},
	}
}

func TestTicketAuthenticatorEndToEnd(t *testing.T) {
	store := NewMemoryTicketStore()
	srv := NewServer(ServerOption{
		InsecureSkipVerify: true,
		Subprotocols:       []string{"nggorpc.v1"},
		Authenticate:       TicketAuthenticator(store, "nggorpc.ticket."),
	})
	srv.RegisterService(whoAmIService(), nil)
	url := startServer(t, srv)
	ticket, _ := store.Issue(context.Background(), TicketClaims{Tenant: "school-42", SessionID: "s"}, 0)
	offer := []string{"nggorpc.v1", "nggorpc.ticket." + ticket}

	conn, _, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{Subprotocols: offer})
	if err != nil {
		t.Fatalf("dial with a fresh ticket: %v", err)
	}
	defer func() { _ = conn.CloseNow() }()
	if conn.Subprotocol() != "nggorpc.v1" {
		t.Fatalf("selected %q: the server must select the constant, never echo the ticket", conn.Subprotocol())
	}
	writeFrame(t, conn, 1, FlagHEADERS, []byte("path: /greeter.Greeter/WhoAmI"))
	writeFrame(t, conn, 1, FlagDATA|FlagEOS, mustMarshal(t, &pb.HelloRequest{}))
	var resp pb.HelloResponse
	if err := proto.Unmarshal(readFrameOn(t, conn, 1).Payload, &resp); err != nil || resp.Message != "school-42" {
		t.Fatalf("principal not visible to the handler: %q, %v", resp.Message, err)
	}

	// Replay of the same ticket, and no ticket at all, are refused pre-upgrade.
	for _, o := range [][]string{offer, {"nggorpc.v1"}} {
		_, r, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{Subprotocols: o})
		if err == nil || r == nil || r.StatusCode != http.StatusUnauthorized {
			t.Errorf("offer %d items: want 401, got %v / %v", len(o), r, err)
		}
	}
	if got := srv.Stats().AuthRejected; got != 2 {
		t.Errorf("AuthRejected = %d, want 2", got)
	}
	if got := srv.Stats().ConnectionsRejected; got != 0 {
		t.Errorf("ConnectionsRejected = %d, want 0: it counts Origin refusals only", got)
	}
}

func TestCloseConnectionsWhereSends1008(t *testing.T) {
	store := NewMemoryTicketStore()
	handlerDone := make(chan error, 1)
	srv := NewServer(ServerOption{
		InsecureSkipVerify: true,
		Subprotocols:       []string{"nggorpc.v1"},
		Authenticate:       TicketAuthenticator(store, "nggorpc.ticket."),
	})
	srv.RegisterService(&grpc.ServiceDesc{
		ServiceName: "greeter.Greeter",
		HandlerType: (*interface{})(nil),
		Streams: []grpc.StreamDesc{{
			StreamName:    "Wait",
			ServerStreams: true,
			Handler: func(_ interface{}, stream grpc.ServerStream) error {
				<-stream.Context().Done()
				handlerDone <- stream.Context().Err()
				return stream.Context().Err()
			},
		}},
	}, nil)
	url := startServer(t, srv)

	dial := func(session string) *websocket.Conn {
		ticket, _ := store.Issue(context.Background(), TicketClaims{SessionID: session}, 0)
		c, _, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{
			Subprotocols: []string{"nggorpc.v1", "nggorpc.ticket." + ticket},
		})
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	revoked, kept := dial("logged-out"), dial("still-in")
	defer func() { _ = kept.CloseNow() }()
	writeFrame(t, revoked, 1, FlagHEADERS, []byte("path: /greeter.Greeter/Wait"))
	writeFrame(t, revoked, 1, FlagDATA|FlagEOS, mustMarshal(t, &pb.Empty{}))
	waitForStat(t, srv, "StreamsOpened", func(s ServerStats) uint64 { return s.StreamsOpened }, 1)

	n := srv.CloseConnectionsWhere(func(ci ConnectionInfo) bool {
		c, ok := ci.Principal.(*TicketClaims)
		return ok && c.SessionID == "logged-out"
	}, websocket.StatusPolicyViolation, "session revoked")
	if n != 1 {
		t.Fatalf("closed %d connections, want 1", n)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		_, _, err := revoked.Read(ctx)
		if err == nil {
			continue
		}
		var ce websocket.CloseError
		if !errors.As(err, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "session revoked" {
			t.Fatalf("want close 1008 \"session revoked\", got %v", err)
		}
		break
	}
	select {
	case err := <-handlerDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("handler context ended with %v, want Canceled", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight handler was not cancelled by the revocation")
	}

	// The other session is untouched.
	writeFrame(t, kept, 0, FlagPING, nil)
	if f := readFrameOn(t, kept, 0); f.Flags&FlagPONG == 0 {
		t.Fatalf("unrelated connection affected: flags 0x%02x", f.Flags)
	}
	if got := srv.Stats().ConnectionsClosedByServer; got != 1 {
		t.Errorf("ConnectionsClosedByServer = %d, want 1", got)
	}
}

// A client that stops reading must cost the server a bounded amount of memory
// and, after WriteTimeout, its connection — not a goroutine parked forever.
func TestSlowConsumerIsDisconnected(t *testing.T) {
	logs := &syncBuffer{}
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	sendErr := make(chan error, 1)
	srv := NewServer(ServerOption{
		InsecureSkipVerify: true,
		MaxSendQueueBytes:  256 * 1024,
		WriteTimeout:       300 * time.Millisecond,
		KeepAliveInterval:  time.Hour,
	})
	payload := strings.Repeat("x", 128*1024)
	var sent atomic.Int64
	srv.RegisterService(&grpc.ServiceDesc{
		ServiceName: "greeter.Greeter",
		HandlerType: (*interface{})(nil),
		Streams: []grpc.StreamDesc{{
			StreamName:    "Firehose",
			ServerStreams: true,
			Handler: func(_ interface{}, stream grpc.ServerStream) error {
				for {
					if err := stream.SendMsg(&pb.HelloResponse{Message: payload}); err != nil {
						sendErr <- err
						return err
					}
					sent.Add(1)
				}
			},
		}},
	}, nil)
	conn, _, err := websocket.Dial(context.Background(), startServer(t, srv), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()
	writeFrame(t, conn, 1, FlagHEADERS, []byte("path: /greeter.Greeter/Firehose"))
	writeFrame(t, conn, 1, FlagDATA|FlagEOS, mustMarshal(t, &pb.Empty{}))
	// ...and never read again.

	select {
	case err := <-sendErr:
		t.Logf("handler stopped after %d messages: %v", sent.Load(), err)
	case <-time.After(10 * time.Second):
		t.Fatalf("handler still sending after 10s (%d messages): no slow-consumer cut-off", sent.Load())
	}
	// The drop is recorded before the connection is torn down, so the
	// handler can never see the cut-off first.
	if n := srv.Stats().SlowConsumerDisconnects; n != 1 {
		t.Fatalf("SlowConsumerDisconnects = %d when the handler stopped, want 1", n)
	}
	waitForStat(t, srv, "ActiveConnections", func(s ServerStats) uint64 { return uint64(s.ActiveConnections) }, 0)
	if out := logs.String(); strings.Contains(out, "Connection error") {
		t.Fatalf("a slow-consumer drop was logged as a connection error:\n%s", out)
	}
}

// syncBuffer is a bytes.Buffer safe for the concurrent writes of log.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestSendQueueIsBoundedInBytes(t *testing.T) {
	q := newSendQueue(100)
	ctx := context.Background()
	if err := q.push(ctx, make([]byte, 60), nil); err != nil {
		t.Fatal(err)
	}

	// 60 + 60 > 100: the second push must wait for the first to be released.
	pushed := make(chan error, 1)
	go func() { pushed <- q.push(ctx, make([]byte, 60), nil) }()
	select {
	case err := <-pushed:
		t.Fatalf("push did not block on a full queue (%v)", err)
	case <-time.After(50 * time.Millisecond):
	}
	_, w, err := q.pop(ctx)
	if err != nil {
		t.Fatal(err)
	}
	q.release(w)
	if err := <-pushed; err != nil {
		t.Fatal(err)
	}

	// A frame larger than the whole budget is still sendable, on its own.
	_, w, _ = q.pop(ctx)
	q.release(w)
	if err := q.push(ctx, make([]byte, 1000), nil); err != nil {
		t.Fatalf("oversized frame: %v", err)
	}

	// A waiting push gives up with its context.
	short, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if err := q.push(short, make([]byte, 1), nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want DeadlineExceeded, got %v", err)
	}

	// close returns what was queued and refuses the rest.
	q.close()
	if !q.budget.TryAcquire(100) {
		t.Fatal("close did not return the queued frame's budget")
	}
	q.budget.Release(100)
	if err := q.push(ctx, []byte{1}, nil); !errors.Is(err, errSendQueueClosed) {
		t.Fatalf("push after close: %v", err)
	}
}

// Data a stream never read must not leak its connection's receive budget.
func TestRecvBudgetIsReturnedWhenStreamEnds(t *testing.T) {
	conn := &wsConnection{server: NewServer(), recv: newRecvBudget(1000)}
	const size = 300 - recvEntryOverhead // each message weighs 300
	ctx, cancel := context.WithCancel(context.Background())
	stream := &WebSocketServerStream{ctx: ctx, cancel: cancel, conn: conn, recvChan: make(chan []byte, 10), eos: make(chan struct{})}

	for range 3 {
		if !conn.server.deliver(conn, stream, make([]byte, size)) {
			t.Fatal("deliver refused within budget")
		}
	}
	if conn.recv.sem.TryAcquire(101) {
		t.Fatal("budget not charged for buffered data")
	}
	var m pb.HelloRequest
	_ = stream.RecvMsg(&m) // consumes one payload: 300 back
	if !conn.recv.sem.TryAcquire(400) {
		t.Fatal("RecvMsg did not return budget")
	}
	conn.recv.sem.Release(400)

	stream.finishRecv()
	stream.finishRecv() // idempotent
	if !conn.recv.sem.TryAcquire(1000) {
		t.Fatal("finishRecv did not return the budget of unread data")
	}
	conn.recv.sem.Release(1000)

	cancel()
	if conn.server.deliver(conn, stream, []byte{1}) {
		t.Fatal("deliver to a finished stream succeeded")
	}
	if !conn.recv.sem.TryAcquire(1000) {
		t.Fatal("refused delivery leaked budget")
	}
}

// Logout discards the session's unused tickets; other sessions keep theirs.
func TestMemoryTicketStoreRevokeWhere(t *testing.T) {
	store := NewMemoryTicketStore()
	ctx := context.Background()
	a1, _ := store.Issue(ctx, TicketClaims{SessionID: "a"}, 0)
	a2, _ := store.Issue(ctx, TicketClaims{SessionID: "a"}, 0)
	b, _ := store.Issue(ctx, TicketClaims{SessionID: "b"}, 0)

	if n := store.RevokeWhere(func(c TicketClaims) bool { return c.SessionID == "a" }); n != 2 {
		t.Fatalf("revoked %d tickets, want 2", n)
	}
	for _, tk := range []string{a1, a2} {
		if _, err := store.Redeem(ctx, tk); !errors.Is(err, ErrTicketInvalid) {
			t.Fatalf("revoked ticket redeemed: %v", err)
		}
	}
	if _, err := store.Redeem(ctx, b); err != nil {
		t.Fatalf("other session's ticket: %v", err)
	}
}

// Without an allowlist the Origin must name the server's own host — and that
// check runs before Authenticate, so a cross-site request redeems nothing.
func TestDefaultOriginPolicyRunsBeforeAuthenticate(t *testing.T) {
	var calls atomic.Int32
	srv := NewServer(ServerOption{Authenticate: func(*http.Request) (any, error) {
		calls.Add(1)
		return "user", nil
	}})
	url := startServer(t, srv)
	host := strings.TrimPrefix(url, "ws://")

	for _, tc := range []struct {
		origin string
		ok     bool
	}{{"http://" + host, true}, {"https://evil.example", false}} {
		h := http.Header{"Origin": {tc.origin}}
		conn, resp, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{HTTPHeader: h})
		if tc.ok {
			if err != nil {
				t.Fatalf("same-host origin refused: %v", err)
			}
			_ = conn.CloseNow()
			continue
		}
		if err == nil {
			_ = conn.CloseNow()
			t.Fatal("cross-site origin accepted")
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("cross-site origin: want 403, got %v", resp)
		}
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("Authenticate ran %d times, want 1 (the same-host request only)", n)
	}
}
