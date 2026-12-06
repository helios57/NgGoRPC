package webtransport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	wt "github.com/quic-go/webtransport-go"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"

	"github.com/helios57/NgGoRPC/wsgrpc/v2"
	pb "github.com/helios57/NgGoRPC/wsgrpc/v2/generated"
)

func greeter() *grpc.ServiceDesc {
	return &grpc.ServiceDesc{
		ServiceName: "greeter.Greeter",
		HandlerType: (*any)(nil),
		Streams: []grpc.StreamDesc{{
			StreamName: "SayHello",
			Handler: func(_ any, stream grpc.ServerStream) error {
				var req pb.HelloRequest
				if err := stream.RecvMsg(&req); err != nil {
					return err
				}
				who := "anonymous"
				if p, ok := wsgrpc.PrincipalFromContext(stream.Context()); ok {
					who = p.(*wsgrpc.TicketClaims).Subject
				}
				return stream.SendMsg(&pb.HelloResponse{Message: "Hello " + req.Name + " from " + who})
			},
		}},
	}
}

type fixture struct {
	url     string
	hash    string
	tickets *wsgrpc.MemoryTicketStore
	rpc     *wsgrpc.Server
}

func start(t *testing.T, opt wsgrpc.ServerOption) *fixture {
	t.Helper()
	cert, hash, err := SelfSignedCertificate([]string{"127.0.0.1"}, 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{hash: hash, tickets: wsgrpc.NewMemoryTicketStore()}
	opt.Authenticate = wsgrpc.TicketAuthenticator(f.tickets, "nggorpc.ticket.")
	opt.Subprotocols = []string{"nggorpc.v1"}
	opt.KeepAliveInterval = time.Hour
	rpc := wsgrpc.NewServer(opt)
	f.rpc = rpc
	rpc.RegisterService(greeter(), nil)

	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(rpc, "", "/wt", &tls.Config{Certificates: []tls.Certificate{cert}})
	go func() { _ = srv.Serve(udp) }()
	t.Cleanup(func() { _ = srv.Close() })
	f.url = fmt.Sprintf("https://%s/wt", udp.LocalAddr())
	return f
}

// dial connects the way a browser does: pinning the certificate hash.
func (f *fixture) dial(t *testing.T, origin string) (*wt.Session, *http.Response, error) {
	t.Helper()
	tr := &wt.Transport{
		TLSClientConfig: &tls.Config{
			NextProtos:         []string{http3.NextProtoH3},
			InsecureSkipVerify: true,
			VerifyConnection: func(cs tls.ConnectionState) error {
				sum := sha256.Sum256(cs.PeerCertificates[0].Raw)
				if base64.StdEncoding.EncodeToString(sum[:]) != f.hash {
					return errors.New("certificate hash mismatch")
				}
				return nil
			},
		},
		QUICConfig: &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true},
	}
	t.Cleanup(func() { _ = tr.Close() })
	h := http.Header{}
	if origin != "" {
		h.Set("Origin", origin)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rsp, sess, err := tr.Dial(ctx, f.url, h)
	return sess, rsp, err
}

func frame(streamID uint32, flags uint8, payload []byte) []byte {
	b := make([]byte, 9+len(payload))
	b[0] = flags
	binary.BigEndian.PutUint32(b[1:5], streamID)
	binary.BigEndian.PutUint32(b[5:9], uint32(len(payload)))
	copy(b[9:], payload)
	return b
}

func readFrame(t *testing.T, r io.Reader) (uint8, uint32, []byte, error) {
	t.Helper()
	var h [9]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return 0, 0, nil, err
	}
	p := make([]byte, binary.BigEndian.Uint32(h[5:9]))
	if _, err := io.ReadFull(r, p); err != nil {
		return 0, 0, nil, err
	}
	return h[0], binary.BigEndian.Uint32(h[1:5]), p, nil
}

func (f *fixture) ticket(t *testing.T) string {
	t.Helper()
	tk, err := f.tickets.Issue(context.Background(), wsgrpc.TicketClaims{Subject: "student-7"}, 30*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	return tk
}

func TestUnaryCallOverWebTransport(t *testing.T) {
	f := start(t, wsgrpc.ServerOption{AllowedOrigins: []string{"https://app.example.test"}})
	sess, _, err := f.dial(t, "https://app.example.test")
	if err != nil {
		t.Fatal(err)
	}
	str, err := sess.OpenStreamSync(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_ = str.SetDeadline(time.Now().Add(5 * time.Second))

	offer := "nggorpc-subprotocols: nggorpc.v1, nggorpc.ticket." + f.ticket(t)
	if _, err := str.Write(frame(0, wsgrpc.FlagHEADERS, []byte(offer))); err != nil {
		t.Fatal(err)
	}
	flags, id, p, err := readFrame(t, str)
	if err != nil || flags != wsgrpc.FlagHEADERS || id != 0 || string(p) != "nggorpc-subprotocol: nggorpc.v1" {
		t.Fatalf("handshake reply: flags 0x%02x stream %d %q %v", flags, id, p, err)
	}

	// The ordinary hello works over WebTransport too.
	if _, err := str.Write(frame(0, wsgrpc.FlagHEADERS, []byte("nggorpc-window: 65536"))); err != nil {
		t.Fatal(err)
	}
	if flags, id, p, err = readFrame(t, str); err != nil || id != 0 || !strings.Contains(string(p), "nggorpc-window:") {
		t.Fatalf("settings: flags 0x%02x stream %d %q %v", flags, id, p, err)
	}

	req, _ := proto.Marshal(&pb.HelloRequest{Name: "Ada"})
	_, _ = str.Write(frame(1, wsgrpc.FlagHEADERS, []byte("path: /greeter.Greeter/SayHello")))
	_, _ = str.Write(frame(1, wsgrpc.FlagDATA|wsgrpc.FlagEOS, req))
	for {
		flags, id, p, err = readFrame(t, str)
		if err != nil {
			t.Fatal(err)
		}
		if id == 1 && flags&wsgrpc.FlagDATA != 0 {
			break
		}
	}
	var resp pb.HelloResponse
	if err := proto.Unmarshal(p, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Message != "Hello Ada from student-7" {
		t.Fatalf("got %q", resp.Message)
	}
}

func TestRefusedTicketClosesWith4401(t *testing.T) {
	f := start(t, wsgrpc.ServerOption{InsecureSkipVerify: true})
	sess, _, err := f.dial(t, "")
	if err != nil {
		t.Fatal(err)
	}
	str, err := sess.OpenStreamSync(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_, _ = str.Write(frame(0, wsgrpc.FlagHEADERS, []byte("nggorpc-subprotocols: nggorpc.v1, nggorpc.ticket.forged")))
	_ = str.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, _, _, err = readFrame(t, str)
	var se *wt.SessionError
	if !errors.As(err, &se) || se.ErrorCode != wt.SessionErrorCode(CloseUnauthorized) {
		t.Fatalf("want session close 4401, got %v", err)
	}
}

func TestForeignOriginIsRefusedAtConnect(t *testing.T) {
	f := start(t, wsgrpc.ServerOption{AllowedOrigins: []string{"https://app.example.test"}})
	_, rsp, err := f.dial(t, "https://evil.example.test")
	if err == nil {
		t.Fatal("session established from a foreign origin")
	}
	if rsp != nil && rsp.StatusCode != http.StatusForbidden {
		t.Fatalf("status %d, want 403", rsp.StatusCode)
	}
}

func TestSelfSignedCertificateFitsBrowserLimits(t *testing.T) {
	cert, hash, err := SelfSignedCertificate([]string{"localhost", "::1"}, 30*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	leaf := cert.Leaf
	if leaf == nil {
		t.Fatal("no leaf")
	}
	if v := leaf.NotAfter.Sub(leaf.NotBefore); v >= maxCertValidity {
		t.Fatalf("validity %v, browsers require < 14 days", v)
	}
	if len(hash) != 44 {
		t.Fatalf("hash %q is not base64 SHA-256", hash)
	}
}

// lockedBuffer collects log output from the server goroutines.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// The browser client closes with 1000 (disconnect, reconnect): a normal
// hang-up, not a connection error.
func TestNormalCloseIsNotAnError(t *testing.T) {
	logs := &lockedBuffer{}
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	f := start(t, wsgrpc.ServerOption{InsecureSkipVerify: true})
	sess, _, err := f.dial(t, "")
	if err != nil {
		t.Fatal(err)
	}
	str, err := sess.OpenStreamSync(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_ = str.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = str.Write(frame(0, wsgrpc.FlagHEADERS, []byte("nggorpc-subprotocols: nggorpc.v1, nggorpc.ticket."+f.ticket(t))))
	if _, _, _, err := readFrame(t, str); err != nil {
		t.Fatal(err)
	}
	_ = sess.CloseWithError(1000, "")
	// ServeConn logs the outcome before the gauge drops.
	for deadline := time.Now().Add(5 * time.Second); f.rpc.Stats().ActiveConnections != 0; {
		if time.Now().After(deadline) {
			t.Fatal("the server did not end the connection")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if out := logs.String(); strings.Contains(out, "Connection error") {
		t.Fatalf("a normal close was logged as an error:\n%s", out)
	}
}
