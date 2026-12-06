package chaos_test

import (
	"context"
	"errors"
	"io"
	"strconv"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// Methods of the test service.
const (
	pathEcho       = "/chaos.Test/Echo"       // unary: HelloRequest.name back as HelloResponse.message
	pathCount      = "/chaos.Test/Count"      // Tick{count: n, timestamp: size} -> n messages pattern(i, size)
	pathTicker     = "/chaos.Test/Ticker"     // a small message every 20 ms until cancelled
	pathHold       = "/chaos.Test/Hold"       // sends nothing, waits until cancelled
	pathLinger     = "/chaos.Test/Linger"     // like Hold, but returns lingerFor after the cancellation
	pathFlood      = "/chaos.Test/Flood"      // Tick{timestamp: size}: size-byte messages as fast as SendMsg allows
	pathEchoStream = "/chaos.Test/EchoStream" // bidi: every request message echoed back
)

// lingerFor is how long Linger keeps running after its context is cancelled:
// long enough for its connection to be torn down meanwhile.
const lingerFor = 300 * time.Millisecond

// pattern is the deterministic content of message i of the given size, so the
// receiver can check every byte of every message.
func pattern(i, size int) string {
	b := make([]byte, size)
	for j := range b {
		b[j] = byte('a' + (i*7919+j*31+j*j/7)%26)
	}
	return string(b)
}

func (p *probe) desc() *grpc.ServiceDesc {
	stream := func(name string, server, client bool, h func(grpc.ServerStream) error) grpc.StreamDesc {
		return grpc.StreamDesc{StreamName: name, ServerStreams: server, ClientStreams: client,
			Handler: func(_ any, s grpc.ServerStream) error {
				p.handlersRun.Add(1)
				return h(s)
			}}
	}
	return &grpc.ServiceDesc{
		ServiceName: "chaos.Test",
		HandlerType: (*any)(nil),
		Methods: []grpc.MethodDesc{{
			MethodName: "Echo",
			Handler: func(_ any, _ context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
				p.handlersRun.Add(1)
				var req pb.HelloRequest
				if err := dec(&req); err != nil {
					return nil, err
				}
				return &pb.HelloResponse{Message: req.Name}, nil
			},
		}},
		Streams: []grpc.StreamDesc{
			stream("Count", true, false, func(s grpc.ServerStream) error {
				var req pb.Tick
				if err := s.RecvMsg(&req); err != nil {
					return err
				}
				for i := range int(req.Count) {
					if err := s.SendMsg(&pb.HelloResponse{Message: pattern(i, int(req.Timestamp))}); err != nil {
						return p.noteEnd(s, err)
					}
				}
				return nil
			}),
			stream("Ticker", true, false, func(s grpc.ServerStream) error {
				var req pb.Empty
				if err := s.RecvMsg(&req); err != nil {
					return err
				}
				t := time.NewTicker(20 * time.Millisecond)
				defer t.Stop()
				for i := 0; ; i++ {
					select {
					case <-s.Context().Done():
						return p.noteEnd(s, s.Context().Err())
					case <-t.C:
					}
					if err := s.SendMsg(&pb.HelloResponse{Message: "tick " + strconv.Itoa(i)}); err != nil {
						return p.noteEnd(s, err)
					}
				}
			}),
			stream("Hold", true, false, func(s grpc.ServerStream) error {
				var req pb.Empty
				if err := s.RecvMsg(&req); err != nil {
					return err
				}
				<-s.Context().Done()
				return p.noteEnd(s, s.Context().Err())
			}),
			stream("Linger", true, false, func(s grpc.ServerStream) error {
				var req pb.Empty
				if err := s.RecvMsg(&req); err != nil {
					return err
				}
				<-s.Context().Done()
				time.Sleep(lingerFor)
				return p.noteEnd(s, s.Context().Err())
			}),
			stream("Flood", true, false, func(s grpc.ServerStream) error {
				var req pb.Tick
				if err := s.RecvMsg(&req); err != nil {
					return err
				}
				msg := &pb.HelloResponse{Message: pattern(0, int(req.Timestamp))}
				for {
					if err := s.SendMsg(msg); err != nil {
						p.floodErr <- err
						return p.noteEnd(s, err)
					}
					p.floodSent.Add(int64(len(msg.Message)))
				}
			}),
			stream("EchoStream", true, true, func(s grpc.ServerStream) error {
				for {
					var req pb.HelloRequest
					err := s.RecvMsg(&req)
					if errors.Is(err, io.EOF) {
						return nil
					}
					if err != nil {
						return p.noteEnd(s, err)
					}
					if err := s.SendMsg(&pb.HelloResponse{Message: req.Name}); err != nil {
						return p.noteEnd(s, err)
					}
				}
			}),
		},
	}
}

// noteEnd counts a handler that ended because its stream's context was
// cancelled, and passes err through.
func (p *probe) noteEnd(s grpc.ServerStream, err error) error {
	if s.Context().Err() != nil {
		p.cancelled.Add(1)
	}
	return err
}

func marshal(t *testing.T, m proto.Message) []byte {
	t.Helper()
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// responseText decodes a HelloResponse payload.
func responseText(t *testing.T, b []byte) string {
	t.Helper()
	var r pb.HelloResponse
	if err := proto.Unmarshal(b, &r); err != nil {
		t.Fatalf("response does not decode: %v", err)
	}
	return r.Message
}
