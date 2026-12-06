package main

// The Greeter's streaming methods, for the demo's "Streaming Lab" and the e2e
// suite (e2e-tests/tests/incremental-streams.spec.ts and
// z-resilient-stream.spec.ts). Kept out of main.go on purpose: everything here
// is self-contained, including the HTTP endpoint, which registers itself on the
// default mux from init().

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

// SayHelloClientStream greets every name the client streams, once it
// half-closes: "Hello, a, b, c! (3 names)". Zero names is a valid stream (the
// client sent HEADERS and a bare EOS) and is answered "Hello, nobody! (0 names)".
func (s *greeterServer) SayHelloClientStream(stream pb.Greeter_SayHelloClientStreamServer) error {
	var names []string
	for {
		req, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		names = append(names, req.Name)
	}
	who := "nobody"
	if len(names) > 0 {
		who = strings.Join(names, ", ")
	}
	log.Printf("[Greeter] SayHelloClientStream received %d name(s)", len(names))
	return stream.SendAndClose(&pb.HelloResponse{Message: fmt.Sprintf("Hello, %s! (%d names)", who, len(names))})
}

// SayHelloBidirectional answers each request as soon as it arrives —
// "Hello, <name>! (#n)" — and ends the call when the client half-closes.
func (s *greeterServer) SayHelloBidirectional(stream pb.Greeter_SayHelloBidirectionalServer) error {
	n := 0
	for {
		req, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			log.Printf("[Greeter] SayHelloBidirectional half-closed after %d message(s)", n)
			return nil
		}
		if err != nil {
			log.Printf("[Greeter] SayHelloBidirectional ended: %v", err)
			return err
		}
		n++
		if err := stream.Send(&pb.HelloResponse{Message: fmt.Sprintf("Hello, %s! (#%d)", req.Name, n)}); err != nil {
			return err
		}
	}
}

// SayHelloStream has two modes:
//
//   - name is a non-negative integer: a RESUMABLE sequence. The name is the last
//     sequence number the caller has seen; the stream continues with the next
//     one ("seq:<n+1>", "seq:<n+2>", …) every 100 ms until cancelled. This is
//     what a resilientStream() request factory resumes from after a reconnect.
//   - anything else: three greetings, then the call completes.
func (s *greeterServer) SayHelloStream(req *pb.HelloRequest, stream pb.Greeter_SayHelloStreamServer) error {
	from, err := strconv.ParseInt(req.Name, 10, 64)
	if err != nil || from < 0 {
		for i := 1; i <= 3; i++ {
			if err := stream.Send(&pb.HelloResponse{Message: fmt.Sprintf("Hello, %s! (%d/3)", req.Name, i)}); err != nil {
				return err
			}
		}
		return nil
	}

	seqStreams.started(from)
	defer seqStreams.ended()
	log.Printf("[Greeter] SayHelloStream resuming after seq %d", from)

	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for seq := from + 1; ; seq++ {
		select {
		case <-stream.Context().Done():
			return stream.Context().Err()
		case <-ticker.C:
			if err := stream.Send(&pb.HelloResponse{Message: fmt.Sprintf("seq:%d", seq)}); err != nil {
				return err
			}
		}
	}
}

// seqStreamAudit records the resumable SayHelloStream calls of this process, so
// the e2e suite can see from the SERVER how many streams a client re-issued and
// from which sequence number each one resumed.
type seqStreamAudit struct {
	mu     sync.Mutex
	active int
	starts []int64
}

var seqStreams = &seqStreamAudit{}

func (a *seqStreamAudit) started(from int64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.active++
	a.starts = append(a.starts, from)
}

func (a *seqStreamAudit) ended() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.active--
}

// GET /demo/seq-streams -> {"active": n, "starts": [from, …]} (this process only);
// DELETE resets the start list.
func init() {
	http.HandleFunc("/demo/seq-streams", func(w http.ResponseWriter, r *http.Request) {
		seqStreams.mu.Lock()
		defer seqStreams.mu.Unlock()
		if r.Method == http.MethodDelete {
			seqStreams.starts = nil
			w.WriteHeader(http.StatusNoContent)
			return
		}
		starts := seqStreams.starts
		if starts == nil {
			starts = []int64{}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"active": seqStreams.active, "starts": starts})
	})
}
