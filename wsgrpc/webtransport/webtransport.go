// Package webtransport serves NgGoRPC over WebTransport (HTTP/3, QUIC).
//
// It is an optional second transport next to wsgrpc.Server.HandleWebSocket,
// for networks where QUIC gets through. Both share one wsgrpc.Server: the
// same registered services, Origin policy, Authenticate hook, tickets,
// limits, flow control and CloseConnectionsWhere. Browsers learn about the
// endpoint from the WebSocket connection (ServerOption.WebTransportURL) and
// fall back to WebSocket whenever WebTransport fails, so a network that
// blocks UDP costs one failed attempt, not an outage.
//
// # Wire mapping
//
// One WebTransport session is one NgGoRPC connection. The client opens a
// single bidirectional stream and both sides exchange ordinary NgGoRPC frames
// on it, back to back. The first exchange replaces the WebSocket subprotocol
// handshake, so a ticket never appears in a URL or a header:
//
//	client → server  stream-0 HEADERS  "nggorpc-subprotocols: nggorpc.v1, nggorpc.ticket.…"
//	server → client  stream-0 HEADERS  "nggorpc-subprotocol: nggorpc.v1"
//
// The server runs Authenticate on a copy of the CONNECT request whose
// Sec-WebSocket-Protocol header holds the offer, so TicketAuthenticator and
// any custom hook work unchanged. A refused client's session is closed with
// code 4401 (CloseUnauthorized).
//
// # Deployment
//
// WebTransport needs UDP (usually 443) to reach this process end to end:
// a layer-4 UDP pass-through load balancer, or none. HTTP-only proxies and
// TLS-terminating layer-7 load balancers do not carry it.
package webtransport

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	wt "github.com/quic-go/webtransport-go"

	"github.com/helios57/NgGoRPC/wsgrpc/v2"
)

const (
	// CloseUnauthorized closes a session whose Authenticate hook refused it.
	CloseUnauthorized websocket.StatusCode = 4401
	// CloseHandshakeFailed closes a session whose client did not complete the
	// opening exchange (wrong first frame, timeout).
	CloseHandshakeFailed websocket.StatusCode = 4400

	offerKey     = "nggorpc-subprotocols"
	selectionKey = "nggorpc-subprotocol"

	// maxOfferSize bounds the opening frame, which is read before
	// authentication: the HEADERS limit of PROTOCOL.md §10.1.
	maxOfferSize = 16 << 10

	// maxCertValidity is the browser limit for serverCertificateHashes.
	maxCertValidity = 14 * 24 * time.Hour
)

// Server serves NgGoRPC over WebTransport.
type Server struct {
	rpc *wsgrpc.Server
	wt  *wt.Server
	// HandshakeTimeout bounds the client's opening exchange (default 10s).
	HandshakeTimeout time.Duration
	// MaxPayloadSize must match the wsgrpc.ServerOption of the same name
	// (default 4 MiB). Larger frames close the session.
	MaxPayloadSize uint32
}

// NewServer returns a WebTransport endpoint for rpc listening on UDP addr.
// path is the URL path of the endpoint (e.g. "/wt"); advertise the full URL
// through wsgrpc.ServerOption.WebTransportURL.
func NewServer(rpc *wsgrpc.Server, addr, path string, tlsConf *tls.Config) *Server {
	mux := http.NewServeMux()
	h3 := &http3.Server{
		Addr:       addr,
		TLSConfig:  http3.ConfigureTLSConfig(tlsConf),
		QUICConfig: &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true},
		Handler:    mux,
	}
	wt.ConfigureHTTP3Server(h3)
	s := &Server{
		rpc: rpc,
		// handle checks the Origin itself: Upgrade refuses without answering.
		wt:               &wt.Server{H3: h3, CheckOrigin: func(*http.Request) bool { return true }},
		HandshakeTimeout: 10 * time.Second,
		MaxPayloadSize:   4 * 1024 * 1024,
	}
	mux.HandleFunc(path, s.handle)
	return s
}

// ListenAndServe serves until Close.
func (s *Server) ListenAndServe() error { return s.wt.ListenAndServe() }

// Serve serves on an existing UDP socket until Close.
func (s *Server) Serve(conn net.PacketConn) error { return s.wt.Serve(conn) }

// Close stops the server and closes every session.
func (s *Server) Close() error { return s.wt.Close() }

func (s *Server) handle(w http.ResponseWriter, r *http.Request) {
	if !s.rpc.CheckOrigin(r) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	sess, err := s.wt.Upgrade(w, r)
	if err != nil {
		http.Error(w, "webtransport upgrade failed", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(sess.Context(), s.HandshakeTimeout)
	stream, err := sess.AcceptStream(ctx)
	cancel()
	if err != nil {
		_ = sess.CloseWithError(wt.SessionErrorCode(CloseHandshakeFailed), "no stream")
		return
	}
	closeFn := func(code websocket.StatusCode, reason string) error {
		return sess.CloseWithError(wt.SessionErrorCode(code), reason)
	}
	conn := wsgrpc.NewStreamFrameConn(eofOnClose{stream}, s.MaxPayloadSize, closeFn)

	offered, err := s.readOffer(stream, conn)
	if err != nil {
		_ = closeFn(CloseHandshakeFailed, "handshake failed")
		return
	}

	// Authenticate exactly like a WebSocket upgrade carrying this offer.
	ar := r.Clone(r.Context())
	ar.Header.Del("Sec-WebSocket-Protocol")
	if len(offered) > 0 {
		ar.Header.Set("Sec-WebSocket-Protocol", strings.Join(offered, ", "))
	}
	authenticatedAt := time.Now()
	principal, err := s.rpc.Authenticate(ar)
	if errors.Is(err, wsgrpc.ErrShuttingDown) {
		_ = closeFn(websocket.StatusGoingAway, "server shutting down")
		return
	}
	if err != nil {
		_ = closeFn(CloseUnauthorized, "unauthorized")
		return
	}
	selected := s.rpc.SelectSubprotocol(offered)
	reply := []byte(selectionKey + ": " + selected)
	if err := conn.WriteFrame(sess.Context(), encodeHeaders(reply)); err != nil {
		_ = closeFn(websocket.StatusInternalError, "internal error")
		return
	}

	s.rpc.ServeConn(sess.Context(), conn, wsgrpc.ConnectionInfo{
		Principal:       principal,
		Subprotocol:     selected,
		RemoteAddr:      r.RemoteAddr,
		AuthenticatedAt: authenticatedAt,
	}, offered)
}

// readOffer reads the client's opening stream-0 HEADERS frame.
func (s *Server) readOffer(stream *wt.Stream, conn *wsgrpc.StreamFrameConn) ([]string, error) {
	_ = stream.SetReadDeadline(time.Now().Add(s.HandshakeTimeout))
	conn.SetMaxPayload(maxOfferSize) // before authentication: HEADERS-sized only
	frame, err := conn.ReadFrame(context.Background())
	conn.SetMaxPayload(s.MaxPayloadSize)
	_ = stream.SetReadDeadline(time.Time{})
	if err != nil {
		return nil, err
	}
	if len(frame) < 9 || frame[0] != wsgrpc.FlagHEADERS || frame[1]|frame[2]|frame[3]|frame[4] != 0 {
		return nil, errors.New("first frame is not a stream-0 HEADERS frame")
	}
	var offered []string
	for line := range strings.SplitSeq(string(frame[9:]), "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok || strings.TrimSpace(key) != offerKey {
			continue
		}
		for token := range strings.SplitSeq(value, ",") {
			if token = strings.TrimSpace(token); token != "" {
				offered = append(offered, token)
			}
		}
	}
	return offered, nil
}

// eofOnClose reports a session the client closed normally — without a code,
// or with 1000 or 1001 as the browser client does — as io.EOF, the FrameConn
// signal for a normal hang-up. A client that closes its whole HTTP/3
// connection without an error (H3_NO_ERROR) hangs up normally too; which of
// the two closes the server sees first is a race.
type eofOnClose struct{ *wt.Stream }

func (e eofOnClose) Read(p []byte) (int, error) {
	n, err := e.Stream.Read(p)
	if err != nil && normalHangUp(err) {
		err = io.EOF
	}
	return n, err
}

func normalHangUp(err error) bool {
	var se *wt.SessionError
	if errors.As(err, &se) {
		return se.Remote && (se.ErrorCode == 0 ||
			se.ErrorCode == wt.SessionErrorCode(websocket.StatusNormalClosure) ||
			se.ErrorCode == wt.SessionErrorCode(websocket.StatusGoingAway))
	}
	// The client closing its HTTP/3 connection with H3_NO_ERROR: seen either
	// directly, or as the H3_DATAGRAM_ERROR quic-go's HTTP/3 layer closes the
	// connection with locally when that close ends its datagram receiver, the
	// peer's error being its message.
	noError := http3.ErrCodeNoError
	var he *http3.Error
	if errors.As(err, &he) {
		return he.Remote && he.ErrorCode == noError ||
			!he.Remote && he.ErrorCode == http3.ErrCodeDatagramError && he.ErrorMessage == noError.String()
	}
	var ae *quic.ApplicationError
	if errors.As(err, &ae) {
		return ae.Remote && ae.ErrorCode == quic.ApplicationErrorCode(noError) ||
			!ae.Remote && ae.ErrorCode == quic.ApplicationErrorCode(http3.ErrCodeDatagramError) && ae.ErrorMessage == noError.String()
	}
	return false
}

func encodeHeaders(payload []byte) []byte {
	frame := make([]byte, 9+len(payload))
	frame[0] = wsgrpc.FlagHEADERS
	n := len(payload)
	frame[5], frame[6], frame[7], frame[8] = byte(n>>24), byte(n>>16), byte(n>>8), byte(n)
	copy(frame[9:], payload)
	return frame
}

// SelfSignedCertificate creates an ECDSA P-256 certificate for hosts that
// browsers accept without a CA through serverCertificateHashes, and returns
// it with the base64 SHA-256 hash to advertise in
// wsgrpc.ServerOption.WebTransportCertHash. validity is capped at the
// browser limit of 14 days; rotate (restart) before it expires.
//
// Use a CA-issued certificate in production when you can: it needs no hash,
// and the same certificate as the HTTPS site works.
func SelfSignedCertificate(hosts []string, validity time.Duration) (tls.Certificate, string, error) {
	validity = min(validity, maxCertValidity-time.Hour)
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return tls.Certificate{}, "", err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "nggorpc-webtransport"},
		NotBefore:             now.Add(-time.Minute),
		NotAfter:              now.Add(validity),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	for _, h := range hosts {
		if ip := net.ParseIP(h); ip != nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
		} else {
			tmpl.DNSNames = append(tmpl.DNSNames, h)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("create certificate: %w", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	sum := sha256.Sum256(der)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, base64.StdEncoding.EncodeToString(sum[:]), nil
}
