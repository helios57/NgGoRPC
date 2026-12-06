package wsgrpc

import (
	"context"
	"encoding/binary"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// eosServer serves greeter.Greeter/Collect (client streaming, answers with one
// "x" per message received) and greeter.Greeter/Say (unary).
func eosServer() *Server {
	srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
	desc := collectService(0)
	desc.Methods = []grpc.MethodDesc{{
		MethodName: "Say",
		Handler: func(_ any, _ context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
			var req pb.HelloRequest
			if err := dec(&req); err != nil {
				return nil, err
			}
			return &pb.HelloResponse{Message: req.Name}, nil
		},
	}}
	srv.RegisterService(desc, nil)
	return srv
}

func collected(t *testing.T, f *Frame) int {
	t.Helper()
	var resp pb.HelloResponse
	if err := proto.Unmarshal(f.Payload, &resp); err != nil {
		t.Fatal(err)
	}
	return len(resp.Message)
}

// A bare EOS (flags exactly 0x10, empty payload) half-closes a stream without
// carrying a message, so a client stream may end after any number of
// messages — including none.
func TestBareEOSEndsAClientStream(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		srv := eosServer()
		p, _ := bubbleDial(t, srv, nil)
		msg := mustMarshal(t, &pb.HelloRequest{Name: "a"})

		// An empty hello is answered with (empty) settings: the client's sign
		// that this server accepts a bare EOS.
		p.write(0, FlagHEADERS, nil)
		if f := p.must(0, FlagHEADERS); len(f.Payload) != 0 {
			t.Fatalf("settings %q, want empty", f.Payload)
		}

		p.write(1, FlagHEADERS, []byte("path: /greeter.Greeter/Collect"))
		p.write(1, FlagEOS, nil)
		if n := collected(t, p.must(1, FlagDATA)); n != 0 {
			t.Fatalf("zero-message stream: handler saw %d messages", n)
		}
		if f := p.must(1, FlagTRAILERS); !strings.Contains(string(f.Payload), "grpc-status: 0") &&
			!strings.Contains(string(f.Payload), "grpc-status:0") {
			t.Fatalf("trailers %q", f.Payload)
		}

		p.write(3, FlagHEADERS, []byte("path: /greeter.Greeter/Collect"))
		p.write(3, FlagDATA, msg)
		p.write(3, FlagDATA, msg)
		p.write(3, FlagEOS, nil)
		if n := collected(t, p.must(3, FlagDATA)); n != 2 {
			t.Fatalf("handler saw %d messages, want 2", n)
		}
		p.must(3, FlagTRAILERS)

		// A bare EOS on a stream that does not exist, or no longer does, is
		// ignored like any late frame.
		p.write(1, FlagEOS, nil)
		p.write(99, FlagEOS, nil)
		p.write(5, FlagHEADERS, []byte("path: /greeter.Greeter/Collect"))
		p.write(5, FlagDATA|FlagEOS, msg)
		if n := collected(t, p.must(5, FlagDATA)); n != 1 {
			t.Fatalf("handler saw %d messages, want 1", n)
		}
		if f := p.next(1, 0xff, time.Second); f != nil {
			t.Fatalf("answer 0x%02x to a bare EOS on a finished stream", f.Flags)
		}
		if f := p.next(99, 0xff, time.Second); f != nil {
			t.Fatalf("answer 0x%02x to a bare EOS on an unknown stream", f.Flags)
		}
		if st := srv.Stats(); st.StreamsCompleted != 3 {
			t.Fatalf("StreamsCompleted = %d, want 3", st.StreamsCompleted)
		}
	})
}

// A unary call needs its one request message: a bare EOS right after HEADERS
// is a cardinality violation, reported as INTERNAL like gRPC does.
func TestBareEOSOnUnaryWithoutRequest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, _ := bubbleDial(t, eosServer(), nil)
		p.write(1, FlagHEADERS, []byte("path: /greeter.Greeter/Say"))
		p.write(1, FlagEOS, nil)
		f := p.must(1, FlagTRAILERS)
		if got := string(f.Payload); !strings.Contains(got, "grpc-status: 13") && !strings.Contains(got, "grpc-status:13") ||
			!strings.Contains(got, "cardinality violation") {
			t.Fatalf("trailers %q, want INTERNAL cardinality violation", got)
		}
	})
}

// Anything after the client's EOS — a bare EOS with a payload, a second EOS,
// DATA — is a protocol error on that stream: RST_STREAM PROTOCOL_ERROR, no
// trailers, and the connection carries on.
func TestMalformedOrRepeatedEOSResetsTheStream(t *testing.T) {
	msg := []byte{0x0a, 0x01, 'a'}
	for _, tc := range []struct {
		name   string
		frames []struct {
			flags   uint8
			payload []byte
		}
	}{
		{"bare EOS with a payload", []struct {
			flags   uint8
			payload []byte
		}{{FlagEOS, msg}}},
		{"bare EOS twice", []struct {
			flags   uint8
			payload []byte
		}{{FlagEOS, nil}, {FlagEOS, nil}}},
		{"bare EOS after DATA|EOS", []struct {
			flags   uint8
			payload []byte
		}{{FlagDATA | FlagEOS, msg}, {FlagEOS, nil}}},
		{"DATA after a bare EOS", []struct {
			flags   uint8
			payload []byte
		}{{FlagEOS, nil}, {FlagDATA, msg}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
				srv.RegisterService(collectService(time.Second), nil) // reads only after 1s
				p, _ := bubbleDial(t, srv, nil)
				p.write(1, FlagHEADERS, []byte("path: /greeter.Greeter/Collect"))
				for _, f := range tc.frames {
					p.write(1, f.flags, f.payload)
				}
				f := p.next(1, 0xff, time.Minute)
				if code := rstCode(t, f); code != rstProtocolError {
					t.Fatalf("RST code %d, want PROTOCOL_ERROR", code)
				}
				if f := p.next(1, 0xff, time.Minute); f != nil {
					t.Fatalf("frame 0x%02x after the reset", f.Flags)
				}
				wantGauges(t, srv, 1, 0)
				if st := srv.Stats(); st.StreamsCompleted != 0 {
					t.Fatalf("a reset stream counted as completed: %+v", st)
				}

				p.write(3, FlagHEADERS, []byte("path: /greeter.Greeter/Collect"))
				p.write(3, FlagEOS, nil)
				p.must(3, FlagTRAILERS)
			})
		})
	}
}

// EnableCompression negotiates permessage-deflate without context takeover;
// without it the server declines the extension a client offers.
func TestCompressionNegotiation(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		t.Run(map[bool]string{false: "off", true: "on"}[enabled], func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1, EnableCompression: enabled})
				srv.RegisterService(fcService(0), nil)
				p, resp := bubbleDial(t, srv, &websocket.DialOptions{CompressionMode: websocket.CompressionContextTakeover})
				ext := resp.Header.Get("Sec-WebSocket-Extensions")
				if !enabled && ext != "" {
					t.Fatalf("compression off, but the server negotiated %q", ext)
				}
				if enabled && (!strings.Contains(ext, "permessage-deflate") ||
					!strings.Contains(ext, "server_no_context_takeover") ||
					!strings.Contains(ext, "client_no_context_takeover")) {
					t.Fatalf("compression on, but the server negotiated %q", ext)
				}
				// Messages cross either way, above the compression threshold too.
				name := strings.Repeat("z", 4096)
				p.write(1, FlagHEADERS, []byte("path: /fc.Test/Fast"))
				p.write(1, FlagDATA|FlagEOS, mustMarshal(t, &pb.HelloRequest{Name: name}))
				p.must(1, FlagDATA)
				p.must(1, FlagTRAILERS)
			})
		})
	}
}

// Every refused oversized frame is counted in FramesRejectedTooLarge: the ones
// that reset their stream (FRAME_SIZE_ERROR) and the ones far enough over the
// limit to end the connection with 1009.
func TestFramesRejectedTooLarge(t *testing.T) {
	t.Run("stream reset over WebSocket", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1, MaxPayloadSize: 64 << 10})
			srv.RegisterService(fcService(0), nil)
			p, _ := bubbleDial(t, srv, nil)
			p.write(1, FlagHEADERS, []byte("path: /fc.Test/Fast"))
			p.write(1, FlagDATA, make([]byte, 64<<10+10))
			if code := rstCode(t, p.must(1, FlagRST_STREAM)); code != rstFrameSizeError {
				t.Fatalf("RST code %d", code)
			}
			p.write(3, FlagHEADERS, []byte("path: /fc.Test/Fast\nx-big: "+strings.Repeat("a", maxHeadersBytes)))
			if code := rstCode(t, p.must(3, FlagRST_STREAM)); code != rstFrameSizeError {
				t.Fatalf("RST code %d", code)
			}
			p.write(5, FlagDATA, make([]byte, 64<<10+10)) // no such stream: still refused
			p.must(5, FlagRST_STREAM)
			wantGauges(t, srv, 1, 0)
			if n := srv.Stats().FramesRejectedTooLarge; n != 3 {
				t.Fatalf("FramesRejectedTooLarge = %d, want 3", n)
			}

			p.write(7, FlagDATA, make([]byte, 64<<10+oversizeSlack+1))
			if code := p.closed(time.Minute); code != websocket.StatusMessageTooBig {
				t.Fatalf("closed with %d, want 1009", code)
			}
			wantGauges(t, srv, 0, 0)
			if n := srv.Stats().FramesRejectedTooLarge; n != 4 {
				t.Fatalf("FramesRejectedTooLarge = %d, want 4", n)
			}
		})
	})
	t.Run("StreamFrameConn", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			srv := NewServer(ServerOption{KeepAliveInterval: -1})
			srv.RegisterService(fcService(0), nil)
			p := servePipe(t, srv, ConnectionInfo{})
			go func() { // drain the server's frames
				for {
					if _, err := p.read(); err != nil {
						return
					}
				}
			}()
			p.write(t, 1, FlagHEADERS, []byte("path: /fc.Test/Fast"))
			p.write(t, 1, FlagDATA, make([]byte, 4<<20+1))
			synctest.Wait()
			if n := srv.Stats().FramesRejectedTooLarge; n != 1 {
				t.Fatalf("FramesRejectedTooLarge = %d, want 1", n)
			}
			header := make([]byte, frameHeaderSize)
			header[0] = FlagDATA
			binary.BigEndian.PutUint32(header[1:5], 3)
			binary.BigEndian.PutUint32(header[5:9], 4<<20+oversizeSlack+1)
			_, _ = p.client.Write(header)
			<-p.done
			if code := <-p.closes; code != websocket.StatusMessageTooBig {
				t.Fatalf("closed with %d, want 1009", code)
			}
			if n := srv.Stats().FramesRejectedTooLarge; n != 2 {
				t.Fatalf("FramesRejectedTooLarge = %d, want 2", n)
			}
			wantGauges(t, srv, 0, 0)
		})
	})
}
