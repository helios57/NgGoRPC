package wsgrpc

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// The tests in this file run inside synctest bubbles: time is fake and only
// advances when every goroutine of the bubble is blocked, so timeouts of
// seconds or hours are exact and take no wall-clock time. That rules out
// loopback sockets, whose I/O synctest cannot see into; the peers here use
// httptest.NewTestServer's in-memory network (WebSocket) or net.Pipe
// (StreamFrameConn, the WebTransport framing) instead.
//
// A bubble also refuses to end while any goroutine started in it is still
// running, so every test here is a leak check of its own as well; the ones
// about connection lifecycles call verifyNoLeaks afterwards too.

// bubbleDial serves srv on httptest's in-memory network and opens a raw
// protocol peer to it.
func bubbleDial(t *testing.T, srv *Server, opts *websocket.DialOptions) (*fcPeer, *http.Response) {
	t.Helper()
	hs := httptest.NewTestServer(t, http.HandlerFunc(srv.HandleWebSocket))
	if opts == nil {
		opts = &websocket.DialOptions{}
	}
	opts.HTTPClient = hs.Client()
	conn, resp, err := websocket.Dial(context.Background(), "ws://example.com/", opts)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	return newFCPeer(t, conn), resp
}

// read reads one frame from the client end of a pipePeer.
func (p *pipePeer) read() (*Frame, error) {
	header := make([]byte, frameHeaderSize)
	if _, err := io.ReadFull(p.client, header); err != nil {
		return nil, err
	}
	payload := make([]byte, binary.BigEndian.Uint32(header[5:9]))
	if _, err := io.ReadFull(p.client, payload); err != nil {
		return nil, err
	}
	return &Frame{Flags: header[0], StreamID: binary.BigEndian.Uint32(header[1:5]), Payload: payload}, nil
}

// wantGauges checks the Active* gauges once the bubble has settled.
func wantGauges(t *testing.T, srv *Server, conns, streams int64) {
	t.Helper()
	synctest.Wait()
	if st := srv.Stats(); st.ActiveConnections != conns || st.ActiveStreams != streams {
		t.Fatalf("ActiveConnections=%d ActiveStreams=%d, want %d and %d; %+v",
			st.ActiveConnections, st.ActiveStreams, conns, streams, st)
	}
}

func rstCode(t *testing.T, f *Frame) uint32 {
	t.Helper()
	if f == nil || f.Flags != FlagRST_STREAM || len(f.Payload) != 4 {
		t.Fatalf("want an RST_STREAM frame, got %+v", f)
	}
	return binary.BigEndian.Uint32(f.Payload)
}

// Every way a connection can end releases it and every stream on it: the
// gauges return to zero and no goroutine outlives it. Each case opens two
// streams that are parked in the server — one waiting for flow-control credit
// inside SendMsg, one waiting for the client inside RecvMsg — before ending
// the connection.
func TestConnectionLifecycleReleasesEverything(t *testing.T) {
	for _, tc := range []struct {
		name      string
		keepAlive time.Duration
		end       func(t *testing.T, srv *Server, p *fcPeer)
		code      websocket.StatusCode // 0: whatever the client saw
	}{
		{name: "normal close", end: func(t *testing.T, _ *Server, p *fcPeer) {
			if err := p.conn.Close(websocket.StatusNormalClosure, "bye"); err != nil {
				t.Fatalf("close: %v", err)
			}
		}},
		{name: "abrupt client drop", end: func(_ *testing.T, _ *Server, p *fcPeer) {
			_ = p.conn.CloseNow()
		}},
		{name: "server shutdown", code: websocket.StatusGoingAway, end: func(t *testing.T, srv *Server, _ *fcPeer) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := srv.Shutdown(ctx); err != nil {
				t.Fatalf("Shutdown: %v", err)
			}
		}},
		{name: "revocation", code: websocket.StatusPolicyViolation, end: func(t *testing.T, srv *Server, _ *fcPeer) {
			if n := srv.CloseConnectionsWhere(func(ConnectionInfo) bool { return true }, websocket.StatusPolicyViolation, "revoked"); n != 1 {
				t.Fatalf("revoked %d connections, want 1", n)
			}
		}},
		{name: "keepalive timeout", keepAlive: 10 * time.Second, code: websocket.StatusGoingAway, end: func(_ *testing.T, _ *Server, _ *fcPeer) {
			time.Sleep(15 * time.Second) // the client never answers a PING
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				opt := ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1}
				if tc.keepAlive > 0 {
					opt.KeepAliveInterval, opt.KeepAliveTimeout = tc.keepAlive, 5*time.Second
				}
				srv := NewServer(opt)
				srv.RegisterService(fcService(0), nil)
				p, _ := bubbleDial(t, srv, nil)
				p.hello(1000)
				p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
				p.write(1, FlagDATA|FlagEOS, nil)
				p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast"))
				wantGauges(t, srv, 1, 2)

				tc.end(t, srv, p)
				wantGauges(t, srv, 0, 0)
				if code := p.closed(time.Minute); tc.code != 0 && code != tc.code {
					t.Fatalf("closed with %d, want %d", code, tc.code)
				}
			})
			verifyNoLeaks(t)
		})
	}
}

// The same over a real loopback socket, outside any bubble: a client that
// vanishes leaves nothing behind on the server.
func TestAbruptDropOverTCPLeavesNothingBehind(t *testing.T) {
	srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: time.Hour})
	srv.RegisterService(fcService(0), nil)
	conn, _, err := websocket.Dial(context.Background(), startServer(t, srv), nil)
	if err != nil {
		t.Fatal(err)
	}
	p := newFCPeer(t, conn)
	p.hello(1000)
	p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
	p.write(1, FlagDATA|FlagEOS, nil)
	p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast"))
	p.must(1, FlagDATA)
	waitForGauge(t, srv, func(s ServerStats) int64 { return s.ActiveStreams }, 2)

	_ = conn.CloseNow()
	waitForGauge(t, srv, func(s ServerStats) int64 { return s.ActiveConnections }, 0)
	waitForGauge(t, srv, func(s ServerStats) int64 { return s.ActiveStreams }, 0)
	verifyNoLeaks(t)
}

func waitForGauge(t *testing.T, srv *Server, get func(ServerStats) int64, want int64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for get(srv.Stats()) != want {
		if time.Now().After(deadline) {
			t.Fatalf("gauge = %d, want %d; %+v", get(srv.Stats()), want, srv.Stats())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// The server PINGs every KeepAliveInterval and closes with 1001 when a PONG
// does not follow within KeepAliveTimeout — at exactly those times.
func TestKeepAlivePingIntervalAndPongTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: 10 * time.Second, KeepAliveTimeout: 5 * time.Second})
		p, _ := bubbleDial(t, srv, nil)
		start := time.Now()
		for _, at := range []time.Duration{10 * time.Second, 20 * time.Second} {
			if f := p.next(0, FlagPING, time.Minute); f == nil {
				t.Fatalf("no PING by %v", at)
			}
			if got := time.Since(start); got != at {
				t.Fatalf("PING at %v, want %v", got, at)
			}
			time.Sleep(4 * time.Second) // late, but within the timeout
			p.write(0, FlagPONG, nil)
		}
		if f := p.next(0, FlagPING, time.Minute); f == nil || time.Since(start) != 30*time.Second {
			t.Fatalf("third PING: %v at %v", f, time.Since(start))
		}
		if code := p.closed(time.Minute); code != websocket.StatusGoingAway {
			t.Fatalf("closed with %d, want 1001", code)
		}
		if got := time.Since(start); got != 35*time.Second {
			t.Fatalf("closed at %v, want 35s (PING at 30s + 5s timeout)", got)
		}
		wantGauges(t, srv, 0, 0)
	})
}

// A negative KeepAliveInterval disables server PINGs; client PINGs are still
// answered. Zero means the defaults.
func TestKeepAliveCanBeDisabled(t *testing.T) {
	if o := NewServer().options; o.KeepAliveInterval != 30*time.Second || o.KeepAliveTimeout != 10*time.Second {
		t.Fatalf("defaults: interval %v timeout %v", o.KeepAliveInterval, o.KeepAliveTimeout)
	}
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
		p, _ := bubbleDial(t, srv, nil)
		if f := p.next(0, FlagPING, 24*time.Hour); f != nil {
			t.Fatal("a server with keep-alives disabled sent a PING")
		}
		p.write(0, FlagPING, nil)
		p.must(0, FlagPONG)
	})
}

// A stream with no activity for longer than IdleTimeout is ended at the first
// check after that, and its client gets trailers.
func TestIdleStreamIsClosedOnTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{
			InsecureSkipVerify: true,
			KeepAliveInterval:  -1,
			IdleTimeout:        2 * time.Minute,
			IdleCheckInterval:  30 * time.Second,
		})
		srv.RegisterService(fcService(0), nil)
		p, _ := bubbleDial(t, srv, nil)
		start := time.Now()
		p.write(1, FlagHEADERS, []byte("path: /fc.Test/Fast"))
		p.write(1, FlagDATA, mustMarshal(t, &pb.HelloRequest{Name: "x"}))
		// Checks run at 30 s intervals; idle > 2 min is first seen at 2m30s.
		f := p.next(1, FlagTRAILERS, time.Hour)
		if f == nil {
			t.Fatal("idle stream was never closed")
		}
		if got := time.Since(start); got != 150*time.Second {
			t.Fatalf("closed after %v, want 2m30s", got)
		}
		wantGauges(t, srv, 1, 0)
	})
}

// Tickets expire exactly at their TTL, on the store's clock.
func TestTicketTTLExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := NewMemoryTicketStore()
		ctx := context.Background()
		claims := TicketClaims{SessionID: "s"}
		atExpiry, _ := store.Issue(ctx, claims, 5*time.Second)
		afterExpiry, _ := store.Issue(ctx, claims, 5*time.Second)
		defaulted, _ := store.Issue(ctx, claims, 0)
		capped, _ := store.Issue(ctx, claims, time.Hour)

		time.Sleep(5 * time.Second)
		if _, err := store.Redeem(ctx, atExpiry); err != nil {
			t.Fatalf("redeem at exactly the TTL: %v", err)
		}
		time.Sleep(time.Nanosecond)
		if _, err := store.Redeem(ctx, afterExpiry); !errors.Is(err, ErrTicketInvalid) {
			t.Fatalf("redeem after the TTL: %v", err)
		}
		time.Sleep(DefaultTicketTTL - 5*time.Second - time.Nanosecond)
		if c, err := store.Redeem(ctx, defaulted); err != nil || time.Until(c.ExpiresAt) != 0 {
			t.Fatalf("ttl 0 should mean DefaultTicketTTL: %v %v", c, err)
		}
		time.Sleep(MaxTicketTTL - DefaultTicketTTL + time.Nanosecond)
		if _, err := store.Redeem(ctx, capped); !errors.Is(err, ErrTicketInvalid) {
			t.Fatalf("a 1h ticket must be capped at MaxTicketTTL: %v", err)
		}

		// An expired ticket also fails the WebSocket handshake.
		srv := NewServer(ServerOption{InsecureSkipVerify: true, Subprotocols: []string{"nggorpc.v1"},
			Authenticate: TicketAuthenticator(store, "nggorpc.ticket.")})
		hs := httptest.NewTestServer(t, http.HandlerFunc(srv.HandleWebSocket))
		ticket, _ := store.Issue(ctx, claims, time.Second)
		time.Sleep(2 * time.Second)
		_, resp, err := websocket.Dial(ctx, "ws://example.com/", &websocket.DialOptions{
			HTTPClient:   hs.Client(),
			Subprotocols: []string{"nggorpc.v1", "nggorpc.ticket." + ticket},
		})
		if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expired ticket: %v %v", resp, err)
		}
		if st := srv.Stats(); st.AuthRejected != 1 || st.ConnectionsRejected != 0 {
			t.Fatalf("AuthRejected=%d ConnectionsRejected=%d, want 1 and 0", st.AuthRejected, st.ConnectionsRejected)
		}
	})
}

// A transport that absorbs nothing is closed after exactly WriteTimeout, under
// either policy. Under SlowConsumerResetStream the stream waiting for the
// queue at the same moment is not reset: the connection, not the stream,
// stopped draining.
func TestStalledConnectionIsClosedUnderEitherPolicy(t *testing.T) {
	for _, policy := range []SlowConsumerPolicy{SlowConsumerCloseConnection, SlowConsumerResetStream} {
		t.Run(map[SlowConsumerPolicy]string{0: "close connection", 1: "reset stream"}[policy], func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				srv := NewServer(ServerOption{
					InsecureSkipVerify: true,
					KeepAliveInterval:  -1,
					MaxSendQueueBytes:  64 << 10,
					SlowConsumerPolicy: policy,
				})
				srv.RegisterService(fcService(0), nil)
				p := servePipe(t, srv, ConnectionInfo{})
				start := time.Now()
				p.write(t, 1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
				p.write(t, 1, FlagDATA|FlagEOS, nil)
				// ...and never read.
				<-p.done
				if got := time.Since(start); got != 30*time.Second {
					t.Fatalf("closed after %v, want the default WriteTimeout of 30s", got)
				}
				if code := <-p.closes; code != websocket.StatusGoingAway {
					t.Fatalf("closed with %d, want 1001", code)
				}
				wantGauges(t, srv, 0, 0)
				if st := srv.Stats(); st.SlowConsumerDisconnects != 1 || st.StreamsDroppedSlowConsumer != 0 {
					t.Fatalf("SlowConsumerDisconnects=%d StreamsDroppedSlowConsumer=%d, want 1 and 0",
						st.SlowConsumerDisconnects, st.StreamsDroppedSlowConsumer)
				}
			})
			verifyNoLeaks(t)
		})
	}
}

// recordingFirehose streams 300-character messages until SendMsg fails, and
// reports that error.
func recordingFirehose(errs chan<- error) *grpc.ServiceDesc {
	return &grpc.ServiceDesc{
		ServiceName: "rec.Test",
		HandlerType: (*any)(nil),
		Streams: []grpc.StreamDesc{{StreamName: "Firehose", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
			if err := stream.SendHeader(nil); err != nil {
				errs <- err
				return err
			}
			msg := &pb.HelloResponse{Message: strings.Repeat("y", 300)}
			for {
				if err := stream.SendMsg(msg); err != nil {
					errs <- err
					return err
				}
			}
		}}},
	}
}

// Under SlowConsumerResetStream, a stream whose client stops granting credit
// is reset with RESOURCE_EXHAUSTED after WriteTimeout. Its handler sees
// codes.ResourceExhausted, it gets no trailers, and the connection and the
// other streams carry on.
func TestSlowConsumerResetStreamOnCreditStall(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		errs := make(chan error, 1)
		srv := NewServer(ServerOption{
			InsecureSkipVerify: true,
			KeepAliveInterval:  -1,
			WriteTimeout:       10 * time.Second,
			SlowConsumerPolicy: SlowConsumerResetStream,
		})
		srv.RegisterService(fcService(0), nil)
		srv.RegisterService(recordingFirehose(errs), nil)
		p, _ := bubbleDial(t, srv, nil)
		p.hello(1000)
		start := time.Now()
		p.write(1, FlagHEADERS, []byte("path: /rec.Test/Firehose"))
		p.write(1, FlagDATA|FlagEOS, nil)

		p.must(1, FlagHEADERS)
		for range 3 { // 312-byte frames: three fit in the 1000-byte window
			p.must(1, FlagDATA)
		}
		if code := rstCode(t, p.next(1, FlagRST_STREAM|FlagDATA, time.Hour)); code != rstResourceExhausted {
			t.Fatalf("RST code %d, want RESOURCE_EXHAUSTED", code)
		}
		if got := time.Since(start); got != 10*time.Second {
			t.Fatalf("reset after %v, want WriteTimeout (10s)", got)
		}
		if err := <-errs; status.Code(err) != codes.ResourceExhausted {
			t.Fatalf("handler saw %v, want ResourceExhausted", err)
		}
		wantGauges(t, srv, 1, 0)
		if f := p.next(1, FlagTRAILERS|FlagDATA, time.Minute); f != nil {
			t.Fatalf("frame 0x%02x after the reset", f.Flags)
		}
		st := srv.Stats()
		if st.StreamsDroppedSlowConsumer != 1 || st.SlowConsumerDisconnects != 0 || st.StreamsCompleted != 0 {
			t.Fatalf("stats after the reset: %+v", st)
		}

		// Late credit for the reset stream is ignored; other streams work.
		p.windowUpdate(1, 1000)
		p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast"))
		p.write(3, FlagDATA|FlagEOS, mustMarshal(t, &pb.HelloRequest{}))
		p.must(3, FlagDATA)
		p.must(3, FlagTRAILERS)
		if st := srv.Stats(); st.StreamsCompleted != 1 {
			t.Fatalf("StreamsCompleted = %d, want 1", st.StreamsCompleted)
		}
	})
}

// The default policy has no per-stream deadline: a stream waits for credit
// until the client grants it — or, as for any stream that shows no activity,
// until IdleTimeout ends it.
func TestSlowConsumerCloseConnectionWaitsForCredit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1, WriteTimeout: 10 * time.Second})
		srv.RegisterService(fcService(0), nil)
		p, _ := bubbleDial(t, srv, nil)
		p.hello(1000)
		p.write(1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
		p.write(1, FlagDATA|FlagEOS, nil)
		// Quiet for 4 minutes: far past WriteTimeout, short of IdleTimeout.
		if n := p.count(1, 4*time.Minute, 10); n != 3 {
			t.Fatalf("%d messages in a 1000-byte window, want 3", n)
		}
		wantGauges(t, srv, 1, 1)
		p.windowUpdate(1, 1000)
		if n := p.count(1, time.Minute, 10); n != 3 {
			t.Fatalf("%d messages after the credit, want 3", n)
		}
		if st := srv.Stats(); st.StreamsDroppedSlowConsumer != 0 {
			t.Fatalf("StreamsDroppedSlowConsumer = %d under the default policy", st.StreamsDroppedSlowConsumer)
		}
	})
}

// queueService: Small streams 109-byte frames forever; Big sends one message
// larger than the whole send queue and then returns.
func queueService() *grpc.ServiceDesc {
	return &grpc.ServiceDesc{
		ServiceName: "q.Test",
		HandlerType: (*any)(nil),
		Streams: []grpc.StreamDesc{
			{StreamName: "Small", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
				msg := &pb.HelloResponse{Message: strings.Repeat("s", 98)}
				for {
					if err := stream.SendMsg(msg); err != nil {
						return err
					}
				}
			}},
			{StreamName: "Big", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
				return stream.SendMsg(&pb.HelloResponse{Message: strings.Repeat("b", 2000)})
			}},
		},
	}
}

// Without per-stream flow control the send queue is shared. A frame that cannot
// get into it within WriteTimeout, while the transport keeps draining, resets
// its stream; the frames of the other stream keep flowing.
func TestSlowConsumerResetStreamWhenQueueStaysFull(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{
			InsecureSkipVerify: true,
			KeepAliveInterval:  -1,
			MaxSendQueueBytes:  1000,
			WriteTimeout:       time.Second,
			SlowConsumerPolicy: SlowConsumerResetStream,
		})
		srv.RegisterService(queueService(), nil)
		p := servePipe(t, srv, ConnectionInfo{})
		frames := make(chan *Frame, 1024)
		go func() { // a client that reads one frame every 300 ms
			defer close(frames)
			for {
				time.Sleep(300 * time.Millisecond)
				f, err := p.read()
				if err != nil {
					return
				}
				frames <- f
			}
		}()
		p.write(t, 1, FlagHEADERS, []byte("path: /q.Test/Small"))
		p.write(t, 1, FlagDATA|FlagEOS, nil)
		synctest.Wait() // the queue is full and Small is waiting
		p.write(t, 3, FlagHEADERS, []byte("path: /q.Test/Big"))
		p.write(t, 3, FlagDATA|FlagEOS, nil)

		// Big needs the whole queue (~2.7 s of draining); it gets 1 s.
		time.Sleep(time.Second - time.Nanosecond)
		synctest.Wait()
		if n := srv.Stats().StreamsDroppedSlowConsumer; n != 0 {
			t.Fatalf("reset before WriteTimeout (%d)", n)
		}
		time.Sleep(time.Nanosecond)
		synctest.Wait()
		if n := srv.Stats().StreamsDroppedSlowConsumer; n != 1 {
			t.Fatalf("StreamsDroppedSlowConsumer = %d at WriteTimeout, want 1", n)
		}

		smallAfterReset := 0
		reset := false
		for f := range frames {
			switch {
			case f.StreamID == 3 && f.Flags == FlagRST_STREAM:
				if code := rstCode(t, f); code != rstResourceExhausted {
					t.Fatalf("RST code %d", code)
				}
				reset = true
			case f.StreamID == 3:
				t.Fatalf("frame 0x%02x on the reset stream", f.Flags)
			case reset:
				smallAfterReset++
			}
			if smallAfterReset == 5 {
				break
			}
		}
		if smallAfterReset < 5 {
			t.Fatalf("Small stalled after the reset (%d frames, reset seen: %v)", smallAfterReset, reset)
		}
		if st := srv.Stats(); st.SlowConsumerDisconnects != 0 || st.ActiveConnections != 1 {
			t.Fatalf("the connection suffered: %+v", st)
		}
		_ = p.client.Close()
		for range frames { // let the reader see the close
		}
		<-p.done
	})
}

// sendQueue.reset takes back exactly the reset stream's queued frames and
// their budget, puts the RST first, and refuses the stream's later frames.
func TestSendQueueResetPurgesOneStream(t *testing.T) {
	q := newSendQueue(100)
	ctx := context.Background()
	a, b := &streamTag{}, &streamTag{}
	for _, f := range []struct {
		data  string
		owner *streamTag
	}{{"a1", a}, {"b1", b}, {"a2", a}, {"c1", nil}} {
		if err := q.push(ctx, []byte(f.data+strings.Repeat(".", 18)), f.owner); err != nil {
			t.Fatal(err)
		}
	}
	if !q.reset(a, []byte("rst-a")) {
		t.Fatal("first reset refused")
	}
	if q.reset(a, []byte("rst-a")) {
		t.Fatal("second reset of the same stream accepted")
	}
	if err := q.push(ctx, []byte("a3"), a); !errors.Is(err, errStreamReset) {
		t.Fatalf("push for a reset stream: %v", err)
	}
	// Four 20-byte frames used 80; a's two came back: 40 used, 60 free.
	if !q.budget.TryAcquire(60) || q.budget.TryAcquire(1) {
		t.Fatal("reset did not return exactly the purged frames' budget")
	}
	q.budget.Release(60)
	var got []string
	for range 3 {
		data, w, err := q.pop(ctx)
		if err != nil {
			t.Fatal(err)
		}
		q.release(w)
		got = append(got, string(data[:2]))
	}
	if strings.Join(got, ",") != "rs,b1,c1" {
		t.Fatalf("order %v, want the RST first, then b1, c1", got)
	}

	q.close()
	if !q.reset(b, []byte("rst-b")) {
		t.Fatal("reset after close refused")
	}
	if err := q.push(ctx, []byte("x"), nil); !errors.Is(err, errSendQueueClosed) {
		t.Fatalf("push after close: %v", err)
	}
}

// panicConn is a FrameConn whose ReadFrame panics, as a caller's own
// transport handed to ServeConn might.
type panicConn struct{}

func (panicConn) ReadFrame(context.Context) ([]byte, error) { panic("transport bug") }
func (panicConn) WriteFrame(context.Context, []byte) error  { return nil }
func (panicConn) Close(websocket.StatusCode, string) error  { return nil }

// A panic unwinding through ServeConn still releases the connection gauge.
func TestServeConnPanicReleasesTheGauge(t *testing.T) {
	srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("ServeConn did not propagate the panic")
			}
		}()
		srv.ServeConn(context.Background(), panicConn{}, ConnectionInfo{}, nil)
	}()
	if st := srv.Stats(); st.ActiveConnections != 0 || st.ConnectionsAccepted != 1 {
		t.Fatalf("after a panic: ActiveConnections=%d ConnectionsAccepted=%d, want 0 and 1", st.ActiveConnections, st.ConnectionsAccepted)
	}
}

// streamLikeConn models a byte-stream transport: a blocked write returns only
// when Close is called, never on context cancellation. Its read side ends
// (EOF) as soon as the server has counted the slow-consumer drop, racing the
// connection teardown.
type streamLikeConn struct {
	srv    *Server
	closed chan struct{}
	once   sync.Once
	reads  atomic.Int32
}

func (c *streamLikeConn) ReadFrame(ctx context.Context) ([]byte, error) {
	if c.reads.Add(1) == 1 {
		return encodeFrame(1, FlagHEADERS, []byte("path: /fc.Test/Firehose")), nil
	}
	if c.reads.Load() == 2 {
		return encodeFrame(1, FlagDATA|FlagEOS, nil), nil
	}
	for c.srv.Stats().SlowConsumerDisconnects == 0 {
		select {
		case <-c.closed:
			return nil, io.EOF
		case <-time.After(time.Millisecond):
		}
	}
	return nil, io.EOF
}

func (c *streamLikeConn) WriteFrame(context.Context, []byte) error {
	<-c.closed
	return io.ErrClosedPipe
}

func (c *streamLikeConn) Close(websocket.StatusCode, string) error {
	c.once.Do(func() { close(c.closed) })
	return nil
}

// A slow-consumer drop closes a byte-stream transport even when the read side
// ends first; otherwise the writer stays blocked and the session open.
func TestSlowConsumerClosesAStreamTransport(t *testing.T) {
	for range 20 {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1, WriteTimeout: 20 * time.Millisecond})
		srv.RegisterService(fcService(0), nil)
		conn := &streamLikeConn{srv: srv, closed: make(chan struct{})}
		srv.ServeConn(context.Background(), conn, ConnectionInfo{}, nil)
		select {
		case <-conn.closed:
		case <-time.After(2 * time.Second):
			t.Fatal("the transport was never closed after a slow-consumer drop")
		}
	}
}
