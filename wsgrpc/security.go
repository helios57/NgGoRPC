package wsgrpc

import (
	"context"
	"encoding/binary"
	"errors"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/coder/websocket"
)

// RST_STREAM error codes (PROTOCOL.md section 5.1) and limits used by the server.
const (
	rstProtocolError     = 1
	rstFrameSizeError    = 5
	rstResourceExhausted = 8
	rstUnavailable       = 9

	// maxHeadersBytes is the HEADERS payload limit of PROTOCOL.md §10.1.
	maxHeadersBytes = 16 << 10
)

func rstStreamFrame(streamID uint32, code uint32) []byte {
	payload := make([]byte, 4)
	binary.BigEndian.PutUint32(payload, code)
	return encodeFrame(streamID, FlagRST_STREAM, payload)
}

// errClosedByServer ends a connection's read loop after CloseConnectionsWhere
// closed it, so HandleWebSocket does not overwrite the close code it sent.
var errClosedByServer = errors.New("connection closed by server")

// ConnectionInfo describes one live connection. It is what
// CloseConnectionsWhere hands its predicate.
type ConnectionInfo struct {
	// Principal is what ServerOption.Authenticate returned for this connection
	// (nil when no Authenticate is configured). With TicketAuthenticator it is a
	// *TicketClaims.
	Principal any
	// Subprotocol is the subprotocol selected in the handshake ("" for none).
	Subprotocol string
	// RemoteAddr is the peer address as net/http saw it.
	RemoteAddr string
	// AuthenticatedAt is when admission started, just before Authenticate ran.
	// A CloseConnectionsWhere call made after this time also reaches a
	// connection that was still being upgraded when it ran. Transports that
	// call ServeConn set it; zero means "no admission window to cover".
	AuthenticatedAt time.Time
	// EstablishedAt is when the upgrade completed.
	EstablishedAt time.Time
}

// revocationMemory is how long CloseConnectionsWhere calls are remembered for
// connections that are still being admitted. It covers the WebSocket upgrade
// and the WebTransport opening exchange (bounded by its HandshakeTimeout).
const revocationMemory = time.Minute

type revocation struct {
	at     time.Time
	match  func(ConnectionInfo) bool
	code   websocket.StatusCode
	reason string
}

type principalCtxKey struct{}

// PrincipalFromContext returns the principal that ServerOption.Authenticate
// returned for the connection this RPC arrived on. ok is false when no
// Authenticate hook is configured or the context did not come from wsgrpc.
func PrincipalFromContext(ctx context.Context) (principal any, ok bool) {
	principal = ctx.Value(principalCtxKey{})
	return principal, principal != nil
}

// CloseConnectionsWhere closes every live connection for which match returns
// true, with the given WebSocket close code and reason, and returns how many it
// closed. In-flight RPCs on those connections are cancelled.
//
// This is the revocation path that RFC 6455 does not provide: the handshake is
// authenticated once, and nothing re-checks a long-lived socket afterwards.
// Call it on logout, role or permission changes, and tenant suspension, e.g.
//
//	srv.CloseConnectionsWhere(func(ci wsgrpc.ConnectionInfo) bool {
//		c, ok := ci.Principal.(*wsgrpc.TicketClaims)
//		return ok && c.SessionID == loggedOutSessionID
//	}, websocket.StatusPolicyViolation, "session revoked")
//
// Use websocket.StatusPolicyViolation (1008) for authorisation changes: the
// NgGoRPC client surfaces the code on closeEvents$, and reconnects only by
// asking its subprotocols callback for a fresh ticket — which a revoked
// session cannot get. The reason is sent to the browser: keep it generic.
//
// match runs once per connection under the server's read lock: it must be
// fast and must not call back into the Server.
func (s *Server) CloseConnectionsWhere(match func(ConnectionInfo) bool, code websocket.StatusCode, reason string) int {
	now := time.Now()
	s.revMu.Lock()
	s.revocations = append(pruneRevocations(s.revocations, now), revocation{at: now, match: match, code: code, reason: reason})
	s.revMu.Unlock()

	s.mu.RLock()
	var targets []*wsConnection
	for c := range s.connections {
		if match(c.info) {
			targets = append(targets, c)
		}
	}
	s.mu.RUnlock()

	for _, c := range targets {
		s.revoke(c, code, reason)
	}
	return len(targets)
}

// revoke closes c with code and reason unless this side is already closing it.
func (s *Server) revoke(c *wsConnection, code websocket.StatusCode, reason string) {
	if !c.closedByServer.CompareAndSwap(false, true) {
		return // already being closed
	}
	s.stats.connectionsClosedByServer.Add(1)
	go func() {
		// Close performs the close handshake (bounded internally by the
		// library) and makes the read loop return, which tears the
		// connection down and cancels every stream on it. Cancel as well so
		// handlers stop even if the peer never answers the handshake.
		_ = c.conn.Close(code, reason)
		c.cancel()
	}()
}

// applyRecentRevocations closes a just-registered connection if a
// CloseConnectionsWhere call that matches it ran after its admission began:
// that call could not see the connection yet.
func (s *Server) applyRecentRevocations(c *wsConnection) {
	if c.info.AuthenticatedAt.IsZero() {
		return
	}
	s.revMu.Lock()
	s.revocations = pruneRevocations(s.revocations, time.Now())
	recent := slices.Clone(s.revocations)
	s.revMu.Unlock()
	for _, r := range recent {
		if !r.at.Before(c.info.AuthenticatedAt) && r.match(c.info) {
			s.revoke(c, r.code, r.reason)
			return
		}
	}
}

// pruneRevocations drops revocations older than revocationMemory.
func pruneRevocations(revs []revocation, now time.Time) []revocation {
	i := 0
	for i < len(revs) && now.Sub(revs[i].at) > revocationMemory {
		i++
	}
	return revs[i:]
}

// normalizeOrigins lower-cases the configured origins and strips a trailing
// slash, so the comparison in originAllowed is exact on what matters.
func normalizeOrigins(origins []string) []string {
	if len(origins) == 0 {
		return nil
	}
	out := make([]string, 0, len(origins))
	for _, o := range origins {
		if o = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(o)), "/"); o != "" {
			out = append(out, o)
		}
	}
	return out
}

// CheckOrigin applies the server's Origin policy to a connection request and
// counts a refusal in ServerStats.ConnectionsRejected. With AllowedOrigins set it is the exact
// allowlist; without, the Origin's host must equal the request's Host (the
// coder/websocket default). InsecureSkipVerify allows everything. A request
// without an Origin header is allowed: only browsers carry out cross-site
// hijacking, and browsers always send one.
//
// HandleWebSocket calls it before the upgrade; the wsgrpc/webtransport
// package calls it for the WebTransport CONNECT request.
func (s *Server) CheckOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	var ok bool
	switch {
	case s.options.InsecureSkipVerify:
		ok = true
	case len(s.options.AllowedOrigins) > 0:
		ok = s.originAllowed(origin)
	case origin == "":
		ok = true
	default:
		u, err := url.Parse(origin)
		ok = err == nil && strings.EqualFold(u.Host, r.Host)
	}
	if !ok {
		s.stats.connectionsRejected.Add(1)
		// The Origin is attacker-chosen but not secret; it is the one thing an
		// operator needs to tell a misconfiguration from a probe.
		log.Printf("[wsgrpc] Refused connection from %s: Origin %q is not allowed",
			r.RemoteAddr, truncateForLog(origin))
	}
	return ok
}

// Authenticate runs ServerOption.Authenticate on a connection request and
// returns its principal (nil when no hook is configured). A failure is counted
// in ServerStats.AuthRejected and logged without the request's credentials.
//
// Once Shutdown has been called it returns ErrShuttingDown without running the
// hook, so no single-use ticket is redeemed for a connection that would only
// be closed again; that refusal is not counted in AuthRejected.
func (s *Server) Authenticate(r *http.Request) (principal any, err error) {
	if s.isShuttingDown() {
		return nil, ErrShuttingDown
	}
	if s.options.Authenticate == nil {
		return nil, nil
	}
	principal, err = s.options.Authenticate(r)
	if err != nil {
		s.stats.authRejected.Add(1)
		// err is the application's; it must not quote the credential.
		log.Printf("[wsgrpc] Refused connection from %s: authentication failed: %v", r.RemoteAddr, err)
		return nil, err
	}
	return principal, nil
}

// SelectSubprotocol returns the first of ServerOption.Subprotocols that the
// client offered, or "" if none matches.
func (s *Server) SelectSubprotocol(offered []string) string {
	for _, want := range s.options.Subprotocols {
		if slices.Contains(offered, want) {
			return want
		}
	}
	return ""
}

// originAllowed reports whether the request's Origin header is on the exact
// allowlist. An absent Origin is allowed: browsers always send one on a
// WebSocket handshake, so its absence means a non-browser client, which cannot
// carry out Cross-Site WebSocket Hijacking.
func (s *Server) originAllowed(origin string) bool {
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" || u.Path != "" || u.RawQuery != "" {
		return false // "null" (sandboxed iframes, file://) lands here
	}
	normalized := strings.ToLower(u.Scheme + "://" + u.Host)
	for _, allowed := range s.options.AllowedOrigins {
		if normalized == allowed {
			return true
		}
	}
	return false
}

// isShuttingDown reports whether Shutdown has been called.
func (s *Server) isShuttingDown() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.shutdown
}
