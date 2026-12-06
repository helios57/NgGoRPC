package wsgrpc

import (
	"strings"
	"testing"
	"testing/synctest"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// headerService: WithMessage sets a header and sends one message, then tries
// SetHeader again (reported on lateErr); WithoutMessage sets a header and
// fails without sending a message; Plain sends a message and sets nothing.
func headerService(lateErr chan<- error) *grpc.ServiceDesc {
	return &grpc.ServiceDesc{
		ServiceName: "hd.Test",
		HandlerType: (*any)(nil),
		Streams: []grpc.StreamDesc{
			{StreamName: "WithMessage", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
				if err := stream.SetHeader(metadata.Pairs("x-a", "1")); err != nil {
					return err
				}
				if err := stream.SendMsg(&pb.HelloResponse{Message: "m"}); err != nil {
					return err
				}
				lateErr <- stream.SetHeader(metadata.Pairs("x-late", "1"))
				return stream.SendMsg(&pb.HelloResponse{Message: "n"})
			}},
			{StreamName: "WithoutMessage", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
				if err := stream.SetHeader(metadata.Pairs("x-b", "2")); err != nil {
					return err
				}
				return status.Error(codes.NotFound, "nothing here")
			}},
			{StreamName: "Plain", ServerStreams: true, Handler: func(_ any, stream grpc.ServerStream) error {
				return stream.SendMsg(&pb.HelloResponse{Message: "m"})
			}},
		},
	}
}

// streamFrames reads stream id's frames up to and including its TRAILERS.
func streamFrames(t *testing.T, p *fcPeer, id uint32) []*Frame {
	t.Helper()
	var out []*Frame
	for {
		f := p.must(id, 0xff)
		out = append(out, f)
		if f.Flags&FlagTRAILERS != 0 {
			return out
		}
	}
}

func flagsOf(frames []*Frame) []uint8 {
	var out []uint8
	for _, f := range frames {
		out = append(out, f.Flags&^FlagEOS)
	}
	return out
}

// SetHeader metadata is sent as in grpc-go: with the first message, or — when
// no message is sent — in a HEADERS frame right before the trailers. Once the
// first message is out, SetHeader fails.
func TestSetHeaderIsSent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		lateErr := make(chan error, 1)
		srv := NewServer(ServerOption{InsecureSkipVerify: true, KeepAliveInterval: -1})
		srv.RegisterService(headerService(lateErr), nil)
		p, _ := bubbleDial(t, srv, nil)

		p.write(1, FlagHEADERS, []byte("path: /hd.Test/WithMessage"))
		p.write(1, FlagDATA|FlagEOS, nil)
		fs := streamFrames(t, p, 1)
		if got, want := flagsOf(fs), []uint8{FlagHEADERS, FlagDATA, FlagDATA, FlagTRAILERS}; string(got) != string(want) {
			t.Fatalf("WithMessage frames %v, want %v", got, want)
		}
		if h := string(fs[0].Payload); h != "x-a: 1" {
			t.Fatalf("HEADERS payload %q, want %q", h, "x-a: 1")
		}
		if err := <-lateErr; err == nil {
			t.Fatal("SetHeader after the first SendMsg succeeded")
		}

		p.write(3, FlagHEADERS, []byte("path: /hd.Test/WithoutMessage"))
		p.write(3, FlagDATA|FlagEOS, nil)
		fs = streamFrames(t, p, 3)
		if got, want := flagsOf(fs), []uint8{FlagHEADERS, FlagTRAILERS}; string(got) != string(want) {
			t.Fatalf("WithoutMessage frames %v, want %v", got, want)
		}
		if h := string(fs[0].Payload); h != "x-b: 2" {
			t.Fatalf("HEADERS payload %q, want %q", h, "x-b: 2")
		}
		if tr := string(fs[1].Payload); !strings.Contains(tr, "grpc-status:5") {
			t.Fatalf("trailers %q, want NOT_FOUND", tr)
		}

		// Nothing set: the optional HEADERS frame is left out.
		p.write(5, FlagHEADERS, []byte("path: /hd.Test/Plain"))
		p.write(5, FlagDATA|FlagEOS, nil)
		if got, want := flagsOf(streamFrames(t, p, 5)), []uint8{FlagDATA, FlagTRAILERS}; string(got) != string(want) {
			t.Fatalf("Plain frames %v, want %v", got, want)
		}
		_ = p.conn.CloseNow()
		wantGauges(t, srv, 0, 0)
	})
}
