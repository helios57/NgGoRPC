package wsgrpc

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ErrTicketInvalid is returned by TicketStore.Redeem for a ticket that is
// unknown, already redeemed or expired. The three are deliberately not told
// apart: a caller probing tickets learns nothing from the error.
var ErrTicketInvalid = errors.New("wsgrpc: invalid, used or expired ticket")

// DefaultTicketTTL is the lifetime MemoryTicketStore gives a ticket when Issue
// is called with ttl <= 0. A ticket only has to survive the round trip from
// the ticket endpoint to the WebSocket handshake.
const DefaultTicketTTL = 30 * time.Second

// MaxTicketTTL caps Issue. A ticket is a bearer credential that may be logged
// by proxies as part of the handshake; a long-lived one defeats its purpose.
const MaxTicketTTL = 2 * time.Minute

// TicketClaims is what a WebSocket ticket stands for. It becomes the
// connection's principal (see PrincipalFromContext), so bind everything the
// connection must be scoped to — at least the session and the tenant — here,
// at issue time, from the authenticated HTTP session that requested it.
type TicketClaims struct {
	Subject   string // the user
	SessionID string // the HTTP session the ticket was issued from; revoke by this
	Tenant    string // the school / mandate the connection is scoped to
	Roles     []string
	ExpiresAt time.Time
}

// TicketStore issues and redeems single-use WebSocket tickets.
//
// Redeem MUST be atomic: of two concurrent redemptions of the same ticket,
// exactly one may succeed. A store should also let logout discard the
// session's outstanding tickets (MemoryTicketStore.RevokeWhere; on Redis, a
// set of ticket keys per session). MemoryTicketStore does this under a mutex; a
// multi-instance deployment needs a shared store, e.g. Redis with
// SET key claims EX <ttl> NX to issue and GETDEL to redeem.
type TicketStore interface {
	Issue(ctx context.Context, claims TicketClaims, ttl time.Duration) (ticket string, err error)
	Redeem(ctx context.Context, ticket string) (*TicketClaims, error)
}

// MemoryTicketStore is a single-process TicketStore. Use it when one server
// process terminates all WebSockets (or with sticky routing from the ticket
// endpoint to the socket, which is fragile); otherwise use a shared store.
type MemoryTicketStore struct {
	mu        sync.Mutex
	tickets   map[string]TicketClaims
	now       func() time.Time
	nextSweep time.Time
}

// NewMemoryTicketStore returns an empty in-memory ticket store.
func NewMemoryTicketStore() *MemoryTicketStore {
	return &MemoryTicketStore{tickets: make(map[string]TicketClaims), now: time.Now}
}

// Issue mints a ticket: 256 bits from crypto/rand, base64url without padding,
// so it is a valid RFC 7230 token and can be offered as a WebSocket
// subprotocol unchanged. ttl <= 0 means DefaultTicketTTL; it is capped at
// MaxTicketTTL.
func (m *MemoryTicketStore) Issue(_ context.Context, claims TicketClaims, ttl time.Duration) (string, error) {
	if ttl <= 0 {
		ttl = DefaultTicketTTL
	}
	if ttl > MaxTicketTTL {
		ttl = MaxTicketTTL
	}
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	ticket := base64.RawURLEncoding.EncodeToString(raw[:])

	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	claims.ExpiresAt = now.Add(ttl)
	claims.Roles = append([]string(nil), claims.Roles...)
	m.tickets[ticket] = claims
	// Unredeemed tickets would otherwise accumulate. Sweeping at most once per
	// MaxTicketTTL keeps Issue O(1) amortised.
	if now.After(m.nextSweep) {
		for t, c := range m.tickets {
			if now.After(c.ExpiresAt) {
				delete(m.tickets, t)
			}
		}
		m.nextSweep = now.Add(MaxTicketTTL)
	}
	return ticket, nil
}

// Redeem consumes a ticket. It succeeds at most once per ticket.
func (m *MemoryTicketStore) Redeem(_ context.Context, ticket string) (*TicketClaims, error) {
	m.mu.Lock()
	claims, ok := m.tickets[ticket]
	delete(m.tickets, ticket) // consumed even if expired
	now := m.now()
	m.mu.Unlock()
	if !ok || now.After(claims.ExpiresAt) {
		return nil, ErrTicketInvalid
	}
	return &claims, nil
}

// RevokeWhere discards every outstanding ticket whose claims match and
// returns how many it discarded. Call it on logout together with
// Server.CloseConnectionsWhere: a ticket issued before the logout would
// otherwise still open a connection for the revoked session until it expires.
func (m *MemoryTicketStore) RevokeWhere(match func(TicketClaims) bool) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for t, c := range m.tickets {
		if match(c) {
			delete(m.tickets, t)
			n++
		}
	}
	return n
}

// TicketAuthenticator returns a ServerOption.Authenticate hook that reads a
// ticket from the client's subprotocol offer and redeems it.
//
// The client offers two subprotocols: a constant (which must be listed in
// ServerOption.Subprotocols and is the only one the server selects and echoes
// back) and prefix+ticket. With prefix "nggorpc.ticket." the browser side is
//
//	subprotocols: async () => ['nggorpc.v1', 'nggorpc.ticket.' + await fetchTicket()]
//
// Why a subprotocol and not the URL: the URL ends up in browser history, in
// Referer headers and in every access log; Sec-WebSocket-Protocol is logged by
// fewer components. It IS logged by some, which is why the value offered must
// be a single-use, seconds-lived ticket and never a session token or JWT.
//
// The returned principal is a *TicketClaims.
func TicketAuthenticator(store TicketStore, prefix string) func(r *http.Request) (any, error) {
	return func(r *http.Request) (any, error) {
		var ticket string
		for _, offered := range OfferedSubprotocols(r.Header) {
			if t, ok := strings.CutPrefix(offered, prefix); ok && t != "" {
				if ticket != "" {
					return nil, errors.New("more than one ticket offered")
				}
				ticket = t
			}
		}
		if ticket == "" {
			return nil, errors.New("no ticket offered")
		}
		claims, err := store.Redeem(r.Context(), ticket)
		if err != nil {
			return nil, err
		}
		return claims, nil
	}
}
