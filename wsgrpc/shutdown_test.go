package wsgrpc

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/grpc"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// A client that reads nothing, with many streams stuck behind a full send
// queue and a writer stuck on the transport, cannot stretch Shutdown: the
// RST_STREAMs are queued without waiting for budget, the flush gets one
// shared grace period, and then the connection is closed with 1001.
func TestShutdownIsBoundedWithAStalledClient(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{
			InsecureSkipVerify: true,
			KeepAliveInterval:  -1,
			MaxSendQueueBytes:  4096,
			WriteTimeout:       time.Hour, // the transport-level cut-off never helps here
		})
		srv.RegisterService(fcService(0), nil)
		p := servePipe(t, srv, ConnectionInfo{})
		const streams = 50
		for i := range streams {
			id := uint32(2*i + 1)
			p.write(t, id, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
			p.write(t, id, FlagDATA|FlagEOS, nil)
		}
		// ...and never read: every handler is blocked in SendMsg.
		wantGauges(t, srv, 1, streams)

		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		start := time.Now()
		if err := srv.Shutdown(ctx); err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
		if took := time.Since(start); took > shutdownGrace+50*time.Millisecond {
			t.Fatalf("Shutdown took %v, want about the %v grace period", took, shutdownGrace)
		}
		synctest.Wait()
		if code := <-p.closes; code != websocket.StatusGoingAway {
			t.Fatalf("closed with %d, want 1001", code)
		}
		wantGauges(t, srv, 0, 0)
	})
}

// A stream opened during the grace period is refused with RST_STREAM
// UNAVAILABLE instead of running a handler on a server that is going away.
func TestShutdownRefusesStreamsOpenedDuringTheGracePeriod(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1, MaxSendQueueBytes: 4096, WriteTimeout: time.Hour})
		srv.RegisterService(fcService(0), nil)
		p := servePipe(t, srv, ConnectionInfo{})
		// A stream the client never reads keeps the flush (and so the grace
		// period) going.
		p.write(t, 1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
		p.write(t, 1, FlagDATA|FlagEOS, nil)
		wantGauges(t, srv, 1, 1)

		done := make(chan error, 1)
		go func() { done <- srv.Shutdown(context.Background()) }()
		time.Sleep(shutdownGrace / 4)
		p.write(t, 3, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
		p.write(t, 3, FlagDATA|FlagEOS, nil)
		synctest.Wait()
		st := srv.Stats()
		if st.StreamsOpened != 1 || st.StreamsRefused != 1 {
			t.Fatalf("opened %d, refused %d; want 1 and 1 (stream 3 refused)", st.StreamsOpened, st.StreamsRefused)
		}
		if err := <-done; err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
		synctest.Wait()
		wantGauges(t, srv, 0, 0)
	})
}

// Shutdown's context bounds the grace period too.
func TestShutdownGraceIsCutShortByContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1, MaxSendQueueBytes: 4096, WriteTimeout: time.Hour})
		srv.RegisterService(fcService(0), nil)
		p := servePipe(t, srv, ConnectionInfo{})
		p.write(t, 1, FlagHEADERS, []byte("path: /fc.Test/Firehose"))
		p.write(t, 1, FlagDATA|FlagEOS, nil)
		wantGauges(t, srv, 1, 1)

		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()
		start := time.Now()
		err := srv.Shutdown(ctx)
		if took := time.Since(start); took > 30*time.Millisecond {
			t.Fatalf("Shutdown took %v with a 20ms context", took)
		}
		// The connection is closed right after the grace period, so it is
		// usually already released; either outcome is within the contract.
		if err != nil && !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Shutdown: %v", err)
		}
		synctest.Wait()
		wantGauges(t, srv, 0, 0)
	})
}

// Streams end with RST_STREAM UNAVAILABLE behind what they already sent, and
// without trailers; the connection then closes with 1001.
func TestShutdownResetsStreamsBehindTheirData(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
		srv.RegisterService(&grpc.ServiceDesc{
			ServiceName: "sd.Test",
			HandlerType: (*any)(nil),
			Streams: []grpc.StreamDesc{{StreamName: "Three", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
				for range 3 {
					if err := stream.SendMsg(&pb.HelloResponse{Message: "m"}); err != nil {
						return err
					}
				}
				<-stream.Context().Done()
				return stream.Context().Err()
			}}},
		}, nil)
		p, _ := bubbleDial(t, srv, nil)
		p.write(1, FlagHEADERS, []byte("path: /sd.Test/Three"))
		p.write(1, FlagDATA|FlagEOS, nil)
		wantGauges(t, srv, 1, 1)

		if err := srv.Shutdown(context.Background()); err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
		var flags []uint8
		for f := range p.frames {
			if f.StreamID != 1 {
				continue
			}
			flags = append(flags, f.Flags)
			if f.Flags == FlagRST_STREAM && rstCode(t, f) != rstUnavailable {
				t.Fatalf("RST code %d, want UNAVAILABLE", rstCode(t, f))
			}
		}
		want := []uint8{FlagDATA, FlagDATA, FlagDATA, FlagRST_STREAM}
		if string(flags) != string(want) {
			t.Fatalf("stream 1 frames %v, want %v (data, then the reset, no trailers)", flags, want)
		}
		if code := websocket.CloseStatus(p.readErr); code != websocket.StatusGoingAway {
			t.Fatalf("closed with %d, want 1001", code)
		}
		if n := srv.Stats().StreamsCompleted; n != 0 {
			t.Fatalf("StreamsCompleted = %d, want 0 for a reset stream", n)
		}
		wantGauges(t, srv, 0, 0)
	})
}

// A connection being admitted while Shutdown runs is either in Shutdown's
// snapshot or refused; it can never be missed and keep Shutdown waiting for
// its context.
func TestShutdownRacingAdmissions(t *testing.T) {
	for range 20 {
		synctest.Test(t, func(t *testing.T) {
			srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
			peers := make(chan *pipePeer, 8)
			for range cap(peers) {
				go func() { peers <- servePipe(t, srv, ConnectionInfo{}) }()
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			start := time.Now()
			if err := srv.Shutdown(ctx); err != nil {
				t.Fatalf("Shutdown: %v after %v", err, time.Since(start))
			}
			synctest.Wait()
			for range cap(peers) {
				p := <-peers
				select {
				case <-p.done:
				default:
					t.Fatal("a connection admitted during Shutdown is still served")
				}
				if code := <-p.closes; code != websocket.StatusGoingAway {
					t.Fatalf("closed with %d, want 1001", code)
				}
			}
			wantGauges(t, srv, 0, 0)
		})
	}
}

// A connection that reaches ServeConn after Shutdown is closed with 1001 and
// not counted as accepted.
func TestConnectionAfterShutdownIsRefusedWith1001(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
		if err := srv.Shutdown(context.Background()); err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
		p := servePipe(t, srv, ConnectionInfo{})
		synctest.Wait()
		select {
		case <-p.done:
		default:
			t.Fatal("ServeConn still running after Shutdown")
		}
		if code := <-p.closes; code != websocket.StatusGoingAway {
			t.Fatalf("closed with %d, want 1001", code)
		}
		if st := srv.Stats(); st.ConnectionsAccepted != 0 || st.ActiveConnections != 0 {
			t.Fatalf("stats after a refused connection: %+v", st)
		}
	})
}

// During shutdown HandleWebSocket refuses with 503 before authenticating, so
// no single-use ticket is redeemed for a connection that would be closed.
func TestHandleWebSocketRefusesDuringShutdownBeforeAuthenticating(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var calls atomic.Int64
		srv := NewServer(ServerOption{
			InsecureSkipVerify: true,
			KeepAliveInterval:  -1,
			Authenticate: func(*http.Request) (any, error) {
				calls.Add(1)
				return "p", nil
			},
		})
		if err := srv.Shutdown(context.Background()); err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
		hs := httptest.NewTestServer(t, http.HandlerFunc(srv.HandleWebSocket))
		_, resp, err := websocket.Dial(context.Background(), "ws://example.com/", &websocket.DialOptions{HTTPClient: hs.Client()})
		if err == nil {
			t.Fatal("dial succeeded during shutdown")
		}
		if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("response %v, want 503", resp)
		}
		if _, err := srv.Authenticate(httptest.NewRequest(http.MethodGet, "/", nil)); !errors.Is(err, ErrShuttingDown) {
			t.Fatalf("Authenticate during shutdown: %v, want ErrShuttingDown", err)
		}
		if n := calls.Load(); n != 0 {
			t.Fatalf("Authenticate hook ran %d times during shutdown", n)
		}
		if st := srv.Stats(); st.AuthRejected != 0 || st.ConnectionsAccepted != 0 {
			t.Fatalf("stats: %+v", st)
		}
	})
}

// Shutdown also stops the listener ListenAndServe started, and a later
// ListenAndServe does not start one.
func TestShutdownStopsListenAndServe(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	srv := NewServer(ServerOption{InsecureSkipVerify: true})
	served := make(chan error, 1)
	go func() { served <- srv.ListenAndServe(addr) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		c, err := net.Dial("tcp", addr)
		if err == nil {
			_ = c.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("ListenAndServe never listened on %s: %v", addr, err)
		}
		time.Sleep(10 * time.Millisecond)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	select {
	case err := <-served:
		if !errors.Is(err, http.ErrServerClosed) {
			t.Fatalf("ListenAndServe returned %v, want http.ErrServerClosed", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ListenAndServe still running after Shutdown")
	}
	if c, err := net.Dial("tcp", addr); err == nil {
		_ = c.Close()
		t.Fatal("the listener still accepts after Shutdown")
	}
	if err := srv.ListenAndServe(addr); !errors.Is(err, http.ErrServerClosed) {
		t.Fatalf("ListenAndServe after Shutdown returned %v, want http.ErrServerClosed", err)
	}
}

// HEADERS refused for a protocol violation are counted in
// StreamsRejectedProtocolError, and only there.
func TestStreamsRejectedProtocolError(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
		srv.RegisterService(fcService(0), nil)
		p, _ := bubbleDial(t, srv, nil)
		p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast"))
		p.write(3, FlagEOS, nil)
		p.must(3, FlagTRAILERS)
		p.write(2, FlagHEADERS, []byte("path: /fc.Test/Fast"))                          // even
		p.write(1, FlagHEADERS, []byte("path: /fc.Test/Fast"))                          // not increasing
		p.write(5, FlagHEADERS, []byte("path: /fc.Test/Fast\npath: /fc.Test/Firehose")) // two paths
		p.write(7, FlagHEADERS, []byte("path: /fc.Test/Nope"))                          // unknown method
		for _, id := range []uint32{2, 1, 5, 7} {
			p.must(id, FlagRST_STREAM)
		}
		st := srv.Stats()
		if st.StreamsRejectedProtocolError != 3 || st.StreamsRejectedUnknownMethod != 1 || st.StreamsOpened != 1 || st.StreamsRefused != 0 {
			t.Fatalf("stats: %+v", st)
		}
		_ = p.conn.CloseNow()
		wantGauges(t, srv, 0, 0)
	})
}
