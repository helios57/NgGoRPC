package wsgrpc

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

// genericCloseReason is the browser-facing WebSocket close reason used whenever the
// connection is terminated due to an internal/server error. The internal error detail
// is logged server-side instead of being leaked to the client over the wire.
// (Security: WebSocket close reasons are visible to the browser.)
const genericCloseReason = "internal error"

// genericInternalMessage is the browser-facing gRPC trailer message used for scrubbed
// internal errors (recovered panics, post-handler marshal failures, and other paths
// where the raw error string would otherwise leak internal detail to the client).
const genericInternalMessage = "internal error"

// ErrShuttingDown is returned by Server.Authenticate once Shutdown has been
// called. A connection that reaches ServeConn after that is closed with 1001
// (going away) instead of being served.
var ErrShuttingDown = errors.New("wsgrpc: server is shutting down")

// methodInfo stores the handler and service implementation for a method
type methodInfo struct {
	unaryHandler  *grpc.MethodDesc
	streamHandler *grpc.StreamDesc
	srv           interface{}
}

// ServerOption configures server behavior
type ServerOption struct {
	// InsecureSkipVerify disables origin checking (development only)
	InsecureSkipVerify bool
	// AllowedOrigins is the EXACT list of browser origins allowed to open a
	// connection, e.g. ["https://app.example.ch"]. Each entry is a full origin —
	// scheme, host and (non-default) port — compared case-insensitively. There
	// is no globbing and no same-host shortcut: an Origin header that is not on
	// the list is refused with 403 before the upgrade. This is the defence
	// against Cross-Site WebSocket Hijacking (CSWSH), which RFC 6455 leaves to
	// the server because browsers do not apply the same-origin policy to
	// WebSockets.
	//
	// A request WITHOUT an Origin header is let through: browsers always send
	// one on a WebSocket handshake, so its absence means a non-browser client,
	// which cannot be used for CSWSH and must authenticate like any other.
	//
	// If empty (and InsecureSkipVerify is false), the default policy of
	// github.com/coder/websocket applies: the Origin host must equal the Host.
	AllowedOrigins []string
	// Authenticate, when set, runs on every upgrade request AFTER the origin
	// check and BEFORE the upgrade. Returning an error refuses the connection
	// with 401 and nothing reaches the WebSocket layer. The returned principal
	// is attached to the connection and readable from every RPC's context via
	// PrincipalFromContext, and is what CloseConnectionsWhere matches on.
	//
	// TicketAuthenticator builds one from a TicketStore; that is the
	// recommended pattern (a single-use, short-lived ticket offered as a
	// subprotocol). Do NOT authenticate long-lived bearer tokens here: the
	// handshake headers are routinely logged by proxies and load balancers.
	Authenticate func(r *http.Request) (principal any, err error)
	// MaxPayloadSize sets the maximum frame payload size (default 4MB)
	MaxPayloadSize uint32
	// MaxConcurrentStreams sets the maximum number of concurrent streams per connection (default 100)
	MaxConcurrentStreams uint32
	// IdleTimeout sets the duration after which idle streams are closed (default 5 minutes)
	IdleTimeout time.Duration
	// IdleCheckInterval sets how often to check for idle streams (default 1 minute)
	IdleCheckInterval time.Duration
	// KeepAliveInterval is how often the server sends a PING frame on every
	// connection (default 30s; zero means the default). Negative disables
	// server-initiated keep-alives; the server still answers client PINGs.
	KeepAliveInterval time.Duration
	// KeepAliveTimeout is how long the server waits for a PONG after each PING
	// before it closes the connection with 1001 (default 10s; zero means the
	// default). Unused when keep-alives are disabled.
	KeepAliveTimeout time.Duration
	// UnaryInterceptors are called for unary RPCs
	UnaryInterceptors []grpc.UnaryServerInterceptor
	// StreamInterceptors are called for streaming RPCs
	StreamInterceptors []grpc.StreamServerInterceptor
	// EnableLogging enables debug logging (default: false)
	EnableLogging bool
	// MaxSendQueueBytes bounds, per connection, the bytes of outbound frames
	// waiting to be written (default 8 MiB). When it is full, SendMsg blocks —
	// the same backpressure grpc-go applies when an HTTP/2 window is exhausted —
	// until the writer drains, the stream ends or the connection dies.
	MaxSendQueueBytes int64
	// MaxRecvQueueBytes bounds, per connection, the bytes of inbound DATA
	// buffered for handlers that have not read them yet (default 8 MiB). When it
	// is full the server stops reading the socket, which backpressures the
	// client over TCP.
	MaxRecvQueueBytes int64
	// WriteTimeout is how long a single frame may take to reach the transport
	// (default 30s). A connection whose transport does not absorb one frame in
	// that time is a slow consumer: it is dropped, whatever SlowConsumerPolicy
	// says, and counted in ServerStats.SlowConsumerDisconnects; every stream on
	// it is released. Size it for the largest frame over the slowest link you
	// intend to serve (4 MiB at 1 Mbit/s is ~34 s).
	//
	// Under SlowConsumerResetStream it is also the per-stream deadline for
	// getting one outbound frame queued; see SlowConsumerPolicy.
	WriteTimeout time.Duration
	// SlowConsumerPolicy decides what happens to a stream whose client does not
	// keep up with it (default SlowConsumerCloseConnection). See the constants.
	SlowConsumerPolicy SlowConsumerPolicy
	// EnableCompression negotiates the WebSocket permessage-deflate extension
	// (RFC 7692) with clients that offer it, without context takeover: every
	// message is compressed on its own. Off by default, for two reasons:
	//
	//   - Cost. Deflate costs CPU on every message in both directions, and each
	//     message being compressed or decompressed holds a flate writer
	//     (~1.2 MB) or reader (~40 KB) from a pool. Protobuf payloads are already
	//     compact, so the gain is often small. Measure before enabling.
	//   - Side channels. When a secret and attacker-influenced data are
	//     compressed in the same context, the compressed size reveals how much
	//     they have in common, which lets an attacker who sees sizes recover the
	//     secret byte by byte (CRIME, BREACH). Without context takeover the
	//     context is a single message, so only messages that mix both are
	//     exposed — but those are.
	//
	// The read limit (MaxPayloadSize) applies to the decompressed message, so
	// compression does not widen what one frame can cost. It has no effect on
	// WebTransport.
	EnableCompression bool
	// Subprotocols lists the WebSocket subprotocols this server is willing to
	// select, in preference order. The first one the client also offers is
	// selected and echoed back in Sec-WebSocket-Protocol; if the client offers
	// none of them this server still ACCEPTS the upgrade with no subprotocol
	// selected (RFC 6455 permits that). Conforming clients do not: measured
	// 2026-09-05, Chromium 152 and ws 8.21.3 both fail the handshake on their
	// side when they offered and got nothing back. So a value missing from this
	// list is not a soft downgrade for those clients — it is a connection they
	// can never establish. Keep it in step with what clients offer.
	//
	// This is the server half of the bearer-token-over-WebSocket pattern: the
	// client offers a constant plus a credential, the server selects only the
	// constant, and the credential is read out of the OFFER — see
	// SubprotocolNegotiationFromContext. Leave it empty (the default) to select
	// nothing.
	Subprotocols []string
	// StreamWindowBytes is this server's per-stream receive window, announced
	// to clients that opt into per-stream flow control (default 64 KiB). It
	// also caps how many upload bytes one stream may have buffered.
	//
	// The effective window is at most MaxRecvQueueBytes / MaxConcurrentStreams
	// (and at most 1 GiB): then even every stream at its full window fits the
	// connection's receive budget, so a client that respects its windows never
	// makes the read loop wait — the wait that would also hold up the
	// WINDOW_UPDATE and RST_STREAM frames of every other stream. Raise
	// MaxRecvQueueBytes together with this for faster uploads.
	//
	// Negative disables per-stream flow control: the server still answers the
	// first hello with settings, but without a window, so no stream is flow
	// controlled in either direction. See PROTOCOL.md section 7.1.
	StreamWindowBytes int64
	// WebTransportURL, when set, is advertised to flow-control-capable clients
	// as an alternative transport (e.g. "https://rpc.example.ch:443/wt"). Serve
	// it with the wsgrpc/webtransport package. Clients that enable WebTransport
	// try it on their next connection and fall back to WebSocket on failure.
	WebTransportURL string
	// WebTransportCertHash is the base64 SHA-256 of the WebTransport server's
	// certificate, advertised with WebTransportURL for certificates browsers
	// accept only by hash (self-signed ECDSA, valid < 14 days). Leave empty
	// for a certificate from a public CA.
	WebTransportCertHash string
}

// SlowConsumerPolicy decides what happens to a stream whose client does not
// keep up with it. Whatever the policy, a connection whose transport does not
// absorb one frame within WriteTimeout is closed: then the connection as a
// whole has stopped draining, and no stream on it can make progress.
type SlowConsumerPolicy int

const (
	// SlowConsumerCloseConnection waits for as long as the connection lives.
	// A stream's SendMsg blocks while the stream has no flow-control credit or
	// the connection's send queue (MaxSendQueueBytes) is full; the only
	// cut-off is the connection-level one (WriteTimeout per transport write),
	// which closes the connection and every stream on it. This is the
	// default.
	SlowConsumerCloseConnection SlowConsumerPolicy = iota
	// SlowConsumerResetStream additionally gives every outbound frame of a
	// stream (HEADERS, DATA, TRAILERS and its WINDOW_UPDATEs) WriteTimeout to
	// be queued: to obtain the stream's flow-control credit and a place in the
	// connection's send queue. A stream whose frame misses that deadline while
	// the connection is still draining is reset alone: RST_STREAM
	// RESOURCE_EXHAUSTED goes to the client ahead of everything queued, the
	// stream's frames still waiting in the send queue are discarded and their
	// budget released, its context is cancelled (SendMsg returns
	// codes.ResourceExhausted), and it is counted in
	// ServerStats.StreamsDroppedSlowConsumer. The connection and its other
	// streams carry on.
	//
	// "Still draining" is what keeps one stalled socket from being blamed on
	// its streams: when the deadline passes while a transport write is in
	// progress and no write has completed since the frame started waiting,
	// the wait is extended by another WriteTimeout instead — by then the
	// connection-level cut-off has either closed the connection or the write
	// went through.
	//
	// With per-stream flow control (every 2.x browser client) a stream's
	// queued bytes are bounded by its window, so the deadline is usually
	// missed waiting for credit: the client has stopped granting it for that
	// stream. Without flow control the send queue is shared, and the stream
	// reset is the one whose frame waited longest, which need not be the one
	// that filled the queue.
	SlowConsumerResetStream
)

// ServerStats is a snapshot of process-lifetime transport counters.
//
// WHY THESE EXIST AS COUNTERS AND NOT ONLY AS LOG LINES. Every event below is
// also printed by the EnableLogging debug prints, but those are verbose enough
// that a deployment running with them on loses its log retention to them — so
// the question they would answer ("how often did this happen over 6 h?") could
// not be answered from them. A monotonic counter costs one atomic add, is
// scrapeable, and is retained by the metrics backend for weeks.
//
// Counters are monotonic for the life of the process and never reset. Read them
// with Server.Stats(); take differences to get a rate. The two Active* fields
// are gauges: current values, not totals.
type ServerStats struct {
	// ConnectionsAccepted counts connections that reached frame handling:
	// WebSocket upgrades, WebTransport sessions and other ServeConn callers.
	// A connection refused because the server is shutting down is not
	// counted.
	ConnectionsAccepted uint64
	// StreamsOpened counts HEADERS frames that reached a registered method and
	// got a stream registered on the connection. Every other HEADERS frame on
	// a stream other than 0 is counted by exactly one of StreamsRefused,
	// StreamsRejectedUnknownMethod, StreamsRejectedProtocolError or (over
	// 16 KiB) FramesRejectedTooLarge, so these are disjoint.
	StreamsOpened uint64
	// StreamsCompleted counts streams whose handler returned and whose
	// trailers were queued. Streams the server reset (RST_STREAM for an
	// oversized frame, a protocol error or a slow consumer) are not counted.
	StreamsCompleted uint64
	// StreamsRefused counts streams rejected by MaxConcurrentStreams, or with
	// RST_STREAM UNAVAILABLE because they arrived while the server shut down.
	StreamsRefused uint64
	// StreamsRejectedProtocolError counts HEADERS frames refused with
	// RST_STREAM PROTOCOL_ERROR before a method was looked up: an even or
	// non-increasing stream ID (PROTOCOL.md §4.2) or more than one path line
	// (§9.5). Correct clients never cause one, so any rise is a broken or
	// hostile client.
	StreamsRejectedProtocolError uint64
	// StreamsRejectedUnknownMethod counts HEADERS frames naming a method this
	// server has no handler registered for. This is the only signal that a
	// client is calling an RPC the server cannot serve: the server answers with
	// RST_STREAM(REFUSED_STREAM) and nothing else records it. For a gateway
	// that forwards per method, a non-zero value here means an RPC reached the
	// edge with no forwarder behind it.
	StreamsRejectedUnknownMethod uint64
	// RSTStreamOrphaned counts RST_STREAM frames naming a stream this server
	// never completed and no longer holds. A client that tears its socket down
	// with RPCs still in flight produces one of these per destroyed RPC, so a
	// rising rate here is the signature of client-side reconnect churn
	// rather than of anything wrong on this side.
	//
	// The word "never completed" is the whole counter. Normal completion also
	// removes the ID from streamMap, and a client may send RST_STREAM as
	// post-trailers cleanup; counting those here would turn this into a measure
	// of RPC volume. They are counted in RSTStreamAfterCompletion instead.
	RSTStreamOrphaned uint64
	// RSTStreamAfterCompletion counts RST_STREAM frames naming a stream that
	// already reached its trailers on this connection. This is BENIGN — it is
	// what a well-behaved client does to release its side of a finished RPC —
	// and it is broken out rather than dropped for two reasons: it is the
	// negative control for RSTStreamOrphaned (the two must move on disjoint
	// inputs, and a deployment where this one is zero while RPCs complete means
	// the classification is not running), and its ratio to StreamsCompleted
	// says which client library is on the other end.
	//
	// Bounded by design: each connection remembers its last
	// completedIDMemory stream IDs. A client that lets an RST trail that many
	// subsequent completions on one socket will have it counted as orphaned
	// instead — deliberately the conservative direction, and far outside the
	// millisecond window real clients use.
	RSTStreamAfterCompletion uint64
	// ConnectionsRejected counts connection requests refused by the Origin
	// policy (CheckOrigin): WebSocket upgrades answered with 403 and
	// WebTransport CONNECT requests refused the same way. Requests that pass
	// the Origin check and then fail authentication are counted in
	// AuthRejected instead; the two are disjoint. A rising rate is a
	// misconfigured AllowedOrigins or cross-site probing.
	ConnectionsRejected uint64
	// AuthRejected counts connection requests that passed the Origin check and
	// were refused by ServerOption.Authenticate — with TicketAuthenticator: a
	// missing, unknown, reused or expired ticket, or more than one ticket. A
	// rising rate is expired sessions, a ticket endpoint that is too slow for
	// the ticket lifetime, or credential guessing.
	AuthRejected uint64
	// SlowConsumerDisconnects counts connections dropped because their
	// transport did not absorb one frame within WriteTimeout. It moves under
	// either SlowConsumerPolicy: this is the connection-level cut-off.
	SlowConsumerDisconnects uint64
	// StreamsDroppedSlowConsumer counts streams reset with RST_STREAM
	// RESOURCE_EXHAUSTED under SlowConsumerResetStream, because one of their
	// outbound frames could not be queued within WriteTimeout while the
	// connection itself kept draining. Always zero under
	// SlowConsumerCloseConnection.
	StreamsDroppedSlowConsumer uint64
	// FramesRejectedTooLarge counts inbound frames over the size limits: a
	// payload over MaxPayloadSize or a HEADERS block over 16 KiB, answered
	// with RST_STREAM FRAME_SIZE_ERROR on the frame's stream, and frames so far
	// over MaxPayloadSize that the connection is closed with 1009 instead.
	FramesRejectedTooLarge uint64
	// ConnectionsClosedByServer counts connections closed via
	// CloseConnectionsWhere (logout, role revocation, tenant suspension),
	// including those that matched it while they were still being admitted.
	ConnectionsClosedByServer uint64

	// ActiveConnections is a gauge, not a counter: the connections currently
	// registered (from ServeConn's start of frame handling until ServeConn
	// returns, by which time the connection is closed or being closed). It returns to zero when every connection has
	// ended, however it ended.
	ActiveConnections int64
	// ActiveStreams is a gauge: the RPC handlers currently running. A stream
	// counts from its HEADERS until its handler returns, so a handler that
	// ignores its context's cancellation keeps counting after its connection
	// is gone — which is exactly what it still costs.
	ActiveStreams int64
}

// serverStats is the live counter set behind ServerStats. Kept unexported and
// separate so ServerStats stays a plain copyable value.
type serverStats struct {
	connectionsAccepted          atomic.Uint64
	streamsOpened                atomic.Uint64
	streamsCompleted             atomic.Uint64
	streamsRefused               atomic.Uint64
	streamsRejectedProtocolError atomic.Uint64
	streamsRejectedUnknownMethod atomic.Uint64
	rstStreamOrphaned            atomic.Uint64
	rstStreamAfterCompletion     atomic.Uint64
	connectionsRejected          atomic.Uint64
	authRejected                 atomic.Uint64
	slowConsumerDisconnects      atomic.Uint64
	streamsDroppedSlowConsumer   atomic.Uint64
	framesRejectedTooLarge       atomic.Uint64
	connectionsClosedByServer    atomic.Uint64
	activeConnections            atomic.Int64
	activeStreams                atomic.Int64
}

// Stats returns a snapshot of this server's process-lifetime transport counters.
// Safe to call concurrently. The fields are read independently, so a snapshot
// taken under load is internally consistent only to within one frame.
func (s *Server) Stats() ServerStats {
	return ServerStats{
		ConnectionsAccepted:          s.stats.connectionsAccepted.Load(),
		StreamsOpened:                s.stats.streamsOpened.Load(),
		StreamsCompleted:             s.stats.streamsCompleted.Load(),
		StreamsRefused:               s.stats.streamsRefused.Load(),
		StreamsRejectedProtocolError: s.stats.streamsRejectedProtocolError.Load(),
		StreamsRejectedUnknownMethod: s.stats.streamsRejectedUnknownMethod.Load(),
		RSTStreamOrphaned:            s.stats.rstStreamOrphaned.Load(),
		RSTStreamAfterCompletion:     s.stats.rstStreamAfterCompletion.Load(),
		ConnectionsRejected:          s.stats.connectionsRejected.Load(),
		AuthRejected:                 s.stats.authRejected.Load(),
		SlowConsumerDisconnects:      s.stats.slowConsumerDisconnects.Load(),
		StreamsDroppedSlowConsumer:   s.stats.streamsDroppedSlowConsumer.Load(),
		FramesRejectedTooLarge:       s.stats.framesRejectedTooLarge.Load(),
		ConnectionsClosedByServer:    s.stats.connectionsClosedByServer.Load(),
		ActiveConnections:            s.stats.activeConnections.Load(),
		ActiveStreams:                s.stats.activeStreams.Load(),
	}
}

// Server represents a WebSocket-based gRPC server
type Server struct {
	mu          sync.RWMutex
	methods     map[string]*methodInfo // method path -> method info
	options     ServerOption
	connections map[*wsConnection]struct{} // Track active connections for graceful shutdown
	shutdown    bool                       // Flag to indicate server is shutting down
	// draining mirrors shutdown for the read loops, which check it under a
	// connection's mu (where taking s.mu would invert the lock order).
	draining atomic.Bool
	// httpServers are the listeners started by ListenAndServe; Shutdown
	// shuts them down too. Guarded by mu.
	httpServers []*http.Server

	// stats are process-lifetime transport counters; see ServerStats.
	stats serverStats

	// revocations are the recent CloseConnectionsWhere calls, re-applied to
	// connections that were still being admitted when they ran.
	revMu       sync.Mutex
	revocations []revocation

	// testConnErrHook, when non-nil, forces handleConnection to return the given error
	// immediately after connection setup. Used only by tests to exercise the
	// connection-error close path deterministically. Never set in production.
	testConnErrHook func() error
}

// wsConnection manages a single WebSocket connection and its streams
type wsConnection struct {
	conn   FrameConn
	ctx    context.Context
	cancel context.CancelFunc
	// out is the byte-bounded outbound queue drained by writerLoop; recv is the
	// byte budget for inbound DATA not yet read by handlers. See flowcontrol.go.
	out  *sendQueue
	recv *recvBudget
	info ConnectionInfo
	// closedByServer is set whenever this side closes the transport
	// (revocation, keep-alive timeout, writer failure, shutdown) before it
	// does so: the read loop then ends quietly instead of reporting an error,
	// and only the first close sends a close code.
	closedByServer atomic.Bool
	// slowConsumer is set by writerLoop before it tears the transport down
	// because a write exceeded WriteTimeout; the read loop then ends quietly.
	slowConsumer atomic.Bool
	// lastStreamID is the highest stream ID the client opened. Read loop only.
	lastStreamID uint32
	// peerWindow is the client's per-stream receive window from its hello;
	// 0 until (unless) a hello with a usable window arrives and this server
	// has flow control enabled. Streams opened after it are flow controlled
	// in both directions.
	peerWindow atomic.Int64
	// helloSeen is set by the first stream-0 HEADERS frame; later ones are
	// ignored.
	helloSeen atomic.Bool
	// writes counts transport writes that completed and writing is set while
	// one is in progress: together they tell a stalled connection from a
	// stalled stream (see SlowConsumerResetStream).
	writes    atomic.Uint64
	writing   atomic.Bool
	mu        sync.Mutex
	streamMap map[uint32]*WebSocketServerStream
	// completedIDs and completedRing remember which stream IDs left streamMap by
	// COMPLETING rather than by being destroyed, so an RST naming one of them can
	// be told apart from an RST naming a stream the client lost. Both are guarded
	// by mu. The ring is a fixed-size FIFO of the same IDs, used only to evict the
	// oldest entry from the map — no allocation after the first
	// completedIDMemory completions, and no unbounded growth on a long-lived
	// connection.
	completedIDs  map[uint32]struct{}
	completedRing []uint32
	completedNext int
	server        *Server // Reference to server for accessing options
	// Keep-alive tracking
	lastPong   time.Time
	lastPongMu sync.Mutex
}

// completedIDMemory is how many recently-completed stream IDs a connection
// remembers so a post-trailers RST_STREAM can be told apart from an RST naming a
// stream the client destroyed. Sized for the burst, not the session: it only has
// to cover the streams that can complete between one stream's trailers and its
// client's RST, which is a round trip. 512 is three orders of magnitude of
// headroom over that and costs ~6 KB per connection.
const completedIDMemory = 512

// noteCompleted records that streamID left streamMap by COMPLETING. Caller must
// hold c.mu — it is called from the same critical section that does the delete,
// so the two can never be observed apart.
func (c *wsConnection) noteCompleted(streamID uint32) {
	if _, dup := c.completedIDs[streamID]; dup {
		return
	}
	if old := c.completedRing[c.completedNext]; old != 0 {
		delete(c.completedIDs, old)
	}
	c.completedRing[c.completedNext] = streamID
	c.completedNext = (c.completedNext + 1) % len(c.completedRing)
	c.completedIDs[streamID] = struct{}{}
}

// didComplete reports whether streamID reached its trailers on this connection
// recently enough to still be remembered. Caller must hold c.mu.
func (c *wsConnection) didComplete(streamID uint32) bool {
	_, ok := c.completedIDs[streamID]
	return ok
}

// WebSocketServerStream implements grpc.ServerStream for WebSocket transport
type WebSocketServerStream struct {
	ctx      context.Context
	cancel   context.CancelFunc // Stream-specific cancel function for RST_STREAM handling
	conn     *wsConnection
	streamID uint32
	// recvChan carries inbound DATA payloads to RecvMsg. It is NEVER closed:
	// end-of-stream is signalled on eos instead, because the read pump may
	// still be sending (DATA after DATA|EOS, or an idle-timeout close racing
	// the pump) and a send on a closed channel panics.
	recvChan chan []byte
	// overflow holds payloads of a flow-controlled stream that arrived while
	// recvChan was full. Its window bounds it, so the pump never blocks on a
	// slow handler. Invariant: overflow is non-empty only while recvChan is
	// full, so recvChan always holds the oldest payloads.
	overflowMu sync.Mutex
	overflow   [][]byte
	eos        chan struct{}
	// eosSeen is touched only by the connection's read pump.
	eosSeen bool
	// tag marks this stream's frames in the connection's send queue.
	tag *streamTag
	// reset is set once the server has reset this stream (resetStream):
	// it gets no trailers and does not count as completed.
	reset atomic.Bool
	// Inbound budget held by data buffered in recvChan; see flowcontrol.go.
	recvBudgetMu sync.Mutex
	recvPending  int64
	recvFinished bool
	// sendWin is the credit for DATA to the client; nil on streams opened
	// without a client hello (no per-stream flow control).
	sendWin *streamWindow
	// fcRecv: grant upload credit back to the client (see grantRecv).
	fcRecv       bool
	grantMu      sync.Mutex
	ungranted    int64
	method       string
	headerMu     sync.Mutex
	header       metadata.MD
	headerSent   bool
	trailer      metadata.MD
	lastActivity time.Time // Last time this stream had activity (for idle timeout)
	activityMu   sync.Mutex
}

// updateActivity updates the last activity timestamp for idle timeout tracking
func (s *WebSocketServerStream) updateActivity() {
	s.activityMu.Lock()
	s.lastActivity = time.Now()
	s.activityMu.Unlock()
}

// markEOS records the client's half-close. Called only from the read pump,
// which is also the only sender on recvChan, so every payload that preceded the
// EOS is already buffered when eos closes.
func (s *WebSocketServerStream) markEOS() {
	if !s.eosSeen {
		s.eosSeen = true
		close(s.eos)
	}
}

// SetHeader implements grpc.ServerStream. It merges md into the header
// metadata, which is sent, as in grpc-go, by SendHeader, with the first
// message (SendMsg), or — for a call that sends no message — in a HEADERS
// frame right before the trailers. It fails once the header has been sent.
func (s *WebSocketServerStream) SetHeader(md metadata.MD) error {
	s.headerMu.Lock()
	defer s.headerMu.Unlock()

	if s.headerSent {
		return fmt.Errorf("headers already sent")
	}
	s.mergeHeader(md)
	return nil
}

// SendHeader implements grpc.ServerStream. It merges md into the header
// metadata and sends it now. It fails once the header has been sent, which
// includes after the first SendMsg.
func (s *WebSocketServerStream) SendHeader(md metadata.MD) error {
	s.headerMu.Lock()
	defer s.headerMu.Unlock()

	if s.headerSent {
		return fmt.Errorf("headers already sent")
	}
	s.mergeHeader(md)
	return s.writeHeaderLocked(s.ctx, true)
}

// mergeHeader adds md to the header metadata. Caller holds headerMu.
func (s *WebSocketServerStream) mergeHeader(md metadata.MD) {
	if s.header == nil {
		s.header = metadata.MD{}
	}
	for k, v := range md {
		s.header[k] = append(s.header[k], v...)
	}
}

// flushHeader sends the header metadata if it has not been sent yet; from
// then on it counts as sent. parent bounds the wait, as in queueFrame.
func (s *WebSocketServerStream) flushHeader(parent context.Context) error {
	s.headerMu.Lock()
	defer s.headerMu.Unlock()
	if s.headerSent {
		return nil
	}
	return s.writeHeaderLocked(parent, false)
}

// writeHeaderLocked queues the HEADERS frame and marks the header sent. An
// empty header is sent only when always is set (an explicit SendHeader): the
// HEADERS frame is optional in the protocol. Caller holds headerMu.
func (s *WebSocketServerStream) writeHeaderLocked(parent context.Context, always bool) error {
	if len(s.header) == 0 && !always {
		s.headerSent = true
		return nil
	}
	var headerLines []string
	for k, values := range s.header {
		headerLines = appendMetadataLines(headerLines, k, values)
	}
	headersFrame := encodeFrame(s.streamID, FlagHEADERS, []byte(strings.Join(headerLines, "\n")))
	if err := s.queueFrame(parent, headersFrame, 0); err != nil {
		return sendError("failed to send headers", err)
	}
	s.headerSent = true
	if s.conn.server.options.EnableLogging {
		log.Printf("[wsgrpc] Sent HEADERS frame for stream %d", s.streamID)
	}
	return nil
}

// SetTrailer implements grpc.ServerStream
// Sets the trailer metadata. This will be sent with the final TRAILERS frame.
func (s *WebSocketServerStream) SetTrailer(md metadata.MD) {
	s.headerMu.Lock()
	defer s.headerMu.Unlock()

	if s.trailer == nil {
		s.trailer = metadata.MD{}
	}

	// Merge metadata
	for k, v := range md {
		s.trailer[k] = append(s.trailer[k], v...)
	}
}

// Context implements grpc.ServerStream
func (s *WebSocketServerStream) Context() context.Context {
	return s.ctx
}

// SendMsg implements grpc.ServerStream - sends a message to the client
func (s *WebSocketServerStream) SendMsg(m interface{}) error {
	// Update activity timestamp
	s.updateActivity()

	// Marshal the protobuf message
	msg, ok := m.(proto.Message)
	if !ok {
		return fmt.Errorf("message does not implement proto.Message")
	}

	data, err := proto.Marshal(msg)
	if err != nil {
		return fmt.Errorf("failed to marshal message: %w", err)
	}

	// The header metadata goes ahead of the first message.
	if err := s.flushHeader(s.ctx); err != nil {
		return err
	}

	// Per-stream credit first (inside queueFrame): a stream the client is not
	// keeping up with waits there, alone, instead of filling the connection's
	// shared queue.
	var charge int64
	if s.sendWin != nil {
		charge = s.sendWin.charge(len(data))
	}
	if err := s.queueFrame(s.ctx, encodeFrame(s.streamID, FlagDATA, data), charge); err != nil {
		return sendError("failed to send frame", err)
	}

	if s.conn.server.options.EnableLogging {
		log.Printf("[wsgrpc] Sent DATA frame for stream %d, size: %d bytes", s.streamID, len(data))
	}
	return nil
}

// RecvMsg implements grpc.ServerStream - receives a message from the client
func (s *WebSocketServerStream) RecvMsg(m interface{}) error {
	data, err := s.nextPayload()
	if err != nil {
		return err
	}
	s.consumedRecv(s.conn.recv.weight(len(data)))
	s.grantRecv(len(data))
	s.updateActivity()

	msg, ok := m.(proto.Message)
	if !ok {
		return fmt.Errorf("message does not implement proto.Message")
	}
	if err := proto.Unmarshal(data, msg); err != nil {
		return fmt.Errorf("failed to unmarshal message: %w", err)
	}

	if s.conn.server.options.EnableLogging {
		log.Printf("[wsgrpc] Received message for stream %d, size: %d bytes", s.streamID, len(data))
	}
	return nil
}

// nextPayload returns the next buffered DATA payload, io.EOF once the client
// half-closed and everything before the EOS has been read, or the context error.
func (s *WebSocketServerStream) nextPayload() ([]byte, error) {
	data, err := s.takePayload()
	if err == nil && s.fcRecv {
		s.refill()
	}
	return data, err
}

// refill moves overflowed payloads into the space RecvMsg just freed.
func (s *WebSocketServerStream) refill() {
	s.overflowMu.Lock()
	defer s.overflowMu.Unlock()
	for len(s.overflow) > 0 {
		select {
		case s.recvChan <- s.overflow[0]:
			s.overflow[0] = nil
			s.overflow = s.overflow[1:]
		default:
			return
		}
	}
	s.overflow = nil
}

func (s *WebSocketServerStream) takePayload() ([]byte, error) {
	// Buffered data first: a payload and the EOS that follows it can both be
	// ready, and select picks randomly among ready cases.
	select {
	case data := <-s.recvChan:
		return data, nil
	default:
	}
	select {
	case data := <-s.recvChan:
		return data, nil
	case <-s.eos:
		// The pump buffers every payload before it closes eos, so one more
		// non-blocking look is enough to never lose the tail of the stream.
		select {
		case data := <-s.recvChan:
			return data, nil
		default:
			return nil, io.EOF
		}
	case <-s.ctx.Done():
		return nil, s.ctx.Err()
	}
}

// send enqueues a frame for the writer, blocking while the connection's
// outbound queue is over MaxSendQueueBytes. ctx bounds the wait: pass the
// stream's context for stream data, the connection's for control frames.
func (c *wsConnection) send(ctx context.Context, frame []byte) error {
	return c.out.push(ctx, frame, nil)
}

// errSlowConsumer is what SendMsg, SendHeader and RecvMsg's credit grants
// return on a stream reset under SlowConsumerResetStream.
var errSlowConsumer = status.Error(codes.ResourceExhausted, "stream reset: the client did not consume it in time")

// errNoUnaryRequest ends a unary call whose client half-closed without sending
// the request message, as grpc-go does.
var errNoUnaryRequest = status.Error(codes.Internal, "cardinality violation: received no request message")

// sendError wraps a queueFrame error for the handler, keeping a gRPC status
// (errSlowConsumer) recognisable as one.
func sendError(what string, err error) error {
	if _, ok := statusFromErr(err); ok {
		return err
	}
	return fmt.Errorf("%s: %w", what, err)
}

// queueFrame queues one outbound frame of this stream: it takes charge bytes
// of the stream's flow-control credit (DATA only; 0 otherwise), then a place
// in the connection's send queue. parent bounds the wait: the stream's context
// for its own frames, the connection's for trailers.
//
// Under SlowConsumerResetStream both waits together get WriteTimeout. A stream
// that misses it while the connection keeps draining is reset (resetStream)
// and errSlowConsumer returned. If instead a transport write has been in
// progress, with none completing, for the whole wait, the connection is what
// is stuck: the deadline is extended, and the connection-level WriteTimeout
// in writerLoop settles it — by closing the connection, which ends this wait
// through parent, or by completing the write.
func (s *WebSocketServerStream) queueFrame(parent context.Context, frame []byte, charge int64) error {
	c := s.conn
	if c.server.options.SlowConsumerPolicy != SlowConsumerResetStream {
		if charge > 0 {
			if err := s.sendWin.acquire(parent, charge); err != nil {
				return err
			}
		}
		return c.out.push(parent, frame, s.tag)
	}
	for {
		writesBefore := c.writes.Load()
		ctx, cancel := context.WithTimeout(parent, c.server.options.WriteTimeout)
		var err error
		if charge > 0 {
			if err = s.sendWin.acquire(ctx, charge); err == nil {
				charge = 0 // credit held; a retry only waits for the queue
			}
		}
		if err == nil {
			err = c.out.push(ctx, frame, s.tag)
		}
		expired := err != nil && parent.Err() == nil && errors.Is(ctx.Err(), context.DeadlineExceeded)
		cancel()
		if !expired {
			return err
		}
		if c.writing.Load() && c.writes.Load() == writesBefore {
			continue // the connection is stalled, not this stream
		}
		if c.resetStream(s, rstResourceExhausted) {
			c.server.stats.streamsDroppedSlowConsumer.Add(1)
			log.Printf("[wsgrpc] Slow consumer: stream %d from %s could not queue a %d-byte frame within %v; stream reset",
				s.streamID, c.info.RemoteAddr, len(frame), c.server.options.WriteTimeout)
		}
		return errSlowConsumer
	}
}

// resetStream ends a live stream from the server side with RST_STREAM code:
// the RST goes out ahead of everything queued, the stream's queued frames are
// dropped and their budget released, its context is cancelled, its receive
// budget returned and it leaves the stream map. Its handler still runs to the
// end, but its trailers are not sent. Returns false if the stream was already
// reset. Must not be called with c.mu held.
func (c *wsConnection) resetStream(s *WebSocketServerStream, code uint32) bool {
	if !s.reset.CompareAndSwap(false, true) {
		return false
	}
	s.cancel()
	c.out.reset(s.tag, rstStreamFrame(s.streamID, code))
	s.finishRecv()
	c.mu.Lock()
	if c.streamMap[s.streamID] == s {
		delete(c.streamMap, s.streamID)
	}
	c.mu.Unlock()
	return true
}

// endStream ends a live stream from the server side with RST_STREAM code
// queued BEHIND the frames the stream already queued, so the client gets what
// was sent before the reset. Later frames of the stream (its trailers
// included) are refused, its context is cancelled, its receive budget
// returned and it leaves the stream map. Never blocks: the RST is not charged
// to the send budget. Returns false if the stream was already reset. Must not
// be called with c.mu held.
func (c *wsConnection) endStream(s *WebSocketServerStream, code uint32) bool {
	if !s.reset.CompareAndSwap(false, true) {
		return false
	}
	c.out.finish(s.tag, rstStreamFrame(s.streamID, code))
	s.cancel()
	s.finishRecv()
	c.mu.Lock()
	if c.streamMap[s.streamID] == s {
		delete(c.streamMap, s.streamID)
	}
	c.mu.Unlock()
	return true
}

// writerLoop is the actor goroutine that serializes all writes to the WebSocket.
//
// Every write is bounded by WriteTimeout. That bound is the slow-consumer
// policy: TCP backpressure from a client that has stopped reading would
// otherwise park this goroutine — and, through the bounded queue, every
// handler on the connection — for as long as the kernel keeps the socket.
func (c *wsConnection) writerLoop() {
	timeout := c.server.options.WriteTimeout
	for {
		frame, weight, err := c.out.pop(c.ctx)
		if err != nil {
			c.cancel()
			return
		}
		// The bound is enforced by this timer rather than by a transport
		// deadline, so the drop is recorded (counter, flag for the read loop)
		// before the transport is torn down.
		wctx, wcancel := context.WithCancel(c.ctx)
		timer := time.AfterFunc(timeout, func() {
			c.slowConsumer.Store(true)
			c.server.stats.slowConsumerDisconnects.Add(1)
			log.Printf("[wsgrpc] Slow consumer: a %d-byte frame was not written within %v; dropping connection from %s",
				len(frame), timeout, c.info.RemoteAddr)
			// A WebSocket closes its connection when wctx is cancelled; a
			// byte-stream transport is unblocked only by Close. Close here
			// rather than through the shutdown watcher, which skips the close
			// when the read loop happens to end first.
			// The connection is cancelled first: a Close that has to wait for
			// a peer that is not reading must not keep the handlers, the
			// keep-alive or the idle monitor going.
			wcancel()
			c.cancel()
			if c.closedByServer.CompareAndSwap(false, true) {
				_ = c.conn.Close(websocket.StatusGoingAway, "slow consumer")
			}
		})
		c.writing.Store(true)
		err = c.conn.WriteFrame(wctx, frame)
		// A write that returns as the timer fires still counts as dropped:
		// the timer has (or is about to) set the flag and cancel the connection.
		timedOut := !timer.Stop()
		wcancel()
		c.out.release(weight)
		if timedOut {
			return
		}
		if err != nil {
			// A failed write leaves writing set: the connection is finished,
			// and a stream whose deadline passes at the same moment must not
			// be blamed.
			if c.server.options.EnableLogging {
				log.Printf("[wsgrpc] Write error in writer loop: %v, cancelling connection", err)
			}
			c.cancel()
			return
		}
		c.writes.Add(1)
		c.writing.Store(false)
	}
}

// idleTimeoutMonitor periodically checks for idle streams and closes them
// Per PROTOCOL.md Section 10.3: "Streams with no activity for 5 minutes SHOULD be closed by the server"
func (c *wsConnection) idleTimeoutMonitor() {
	checkInterval := c.server.options.IdleCheckInterval
	ticker := time.NewTicker(checkInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			c.checkIdleStreams()
		case <-c.ctx.Done():
			return
		}
	}
}

// checkIdleStreams checks all streams and closes those idle for more than the configured timeout
func (c *wsConnection) checkIdleStreams() {
	idleTimeout := c.server.options.IdleTimeout
	now := time.Now()

	c.mu.Lock()
	defer c.mu.Unlock()

	for streamID, stream := range c.streamMap {
		stream.activityMu.Lock()
		idleDuration := now.Sub(stream.lastActivity)
		stream.activityMu.Unlock()

		if idleDuration > idleTimeout {
			if c.server.options.EnableLogging {
				log.Printf("[wsgrpc] Stream %d idle for %v, closing due to timeout", streamID, idleDuration)
			}

			// Cancel the stream's context; that also unblocks a pending RecvMsg.
			if stream.cancel != nil {
				stream.cancel()
			}
			stream.finishRecv()

			// Remove from stream map
			delete(c.streamMap, streamID)
		}
	}
}

// Close closes the connection and cleans up resources
func (c *wsConnection) Close() {
	if c.cancel != nil {
		c.cancel()
	}
	c.out.close()
}

// NewServer creates a new wsgrpc server with optional configuration
func NewServer(opts ...ServerOption) *Server {
	// Default options
	merged := ServerOption{
		InsecureSkipVerify:   false,           // Secure by default
		MaxPayloadSize:       4 * 1024 * 1024, // 4MB default
		MaxConcurrentStreams: 100,             // 100 streams default
		IdleTimeout:          5 * time.Minute, // 5 minute default idle timeout
		IdleCheckInterval:    1 * time.Minute, // 1 minute default check interval
		KeepAliveInterval:    30 * time.Second,
		KeepAliveTimeout:     10 * time.Second,
		MaxSendQueueBytes:    8 * 1024 * 1024,
		MaxRecvQueueBytes:    8 * 1024 * 1024,
		WriteTimeout:         30 * time.Second,
		StreamWindowBytes:    64 * 1024,
		EnableLogging:        false, // Logging disabled by default
	}

	// Merge provided options
	for _, o := range opts {
		if o.InsecureSkipVerify {
			merged.InsecureSkipVerify = true
		}
		if len(o.AllowedOrigins) > 0 {
			merged.AllowedOrigins = o.AllowedOrigins
		}
		if o.MaxPayloadSize != 0 {
			merged.MaxPayloadSize = o.MaxPayloadSize
		}
		if o.MaxConcurrentStreams != 0 {
			merged.MaxConcurrentStreams = o.MaxConcurrentStreams
		}
		if o.IdleTimeout != 0 {
			merged.IdleTimeout = o.IdleTimeout
		}
		if o.IdleCheckInterval != 0 {
			merged.IdleCheckInterval = o.IdleCheckInterval
		}
		if o.KeepAliveInterval != 0 {
			merged.KeepAliveInterval = o.KeepAliveInterval
		}
		if o.KeepAliveTimeout != 0 {
			merged.KeepAliveTimeout = o.KeepAliveTimeout
		}
		if len(o.UnaryInterceptors) > 0 {
			merged.UnaryInterceptors = append(merged.UnaryInterceptors, o.UnaryInterceptors...)
		}
		if len(o.StreamInterceptors) > 0 {
			merged.StreamInterceptors = append(merged.StreamInterceptors, o.StreamInterceptors...)
		}
		if o.EnableLogging {
			merged.EnableLogging = true
		}
		if len(o.Subprotocols) > 0 {
			merged.Subprotocols = o.Subprotocols
		}
		if o.MaxSendQueueBytes > 0 {
			merged.MaxSendQueueBytes = o.MaxSendQueueBytes
		}
		if o.MaxRecvQueueBytes > 0 {
			merged.MaxRecvQueueBytes = o.MaxRecvQueueBytes
		}
		if o.WriteTimeout > 0 {
			merged.WriteTimeout = o.WriteTimeout
		}
		if o.SlowConsumerPolicy != SlowConsumerCloseConnection {
			merged.SlowConsumerPolicy = o.SlowConsumerPolicy
		}
		if o.EnableCompression {
			merged.EnableCompression = true
		}
		if o.Authenticate != nil {
			merged.Authenticate = o.Authenticate
		}
		if o.StreamWindowBytes != 0 {
			merged.StreamWindowBytes = o.StreamWindowBytes
		}
		if o.WebTransportURL != "" {
			merged.WebTransportURL = o.WebTransportURL
		}
		if o.WebTransportCertHash != "" {
			merged.WebTransportCertHash = o.WebTransportCertHash
		}
	}
	merged.AllowedOrigins = normalizeOrigins(merged.AllowedOrigins)
	if merged.StreamWindowBytes > 0 {
		perStream := merged.MaxRecvQueueBytes / int64(max(merged.MaxConcurrentStreams, 1))
		merged.StreamWindowBytes = max(1, min(merged.StreamWindowBytes, perStream, maxGrantWindow))
	}

	return &Server{
		methods:     make(map[string]*methodInfo),
		options:     merged,
		connections: make(map[*wsConnection]struct{}),
	}
}

// WithUnaryInterceptor adds unary interceptors via NewServer options
func WithUnaryInterceptor(interceptors ...grpc.UnaryServerInterceptor) ServerOption {
	return ServerOption{UnaryInterceptors: interceptors}
}

// WithStreamInterceptor adds stream interceptors via NewServer options
func WithStreamInterceptor(interceptors ...grpc.StreamServerInterceptor) ServerOption {
	return ServerOption{StreamInterceptors: interceptors}
}

// RegisterService registers a gRPC service with its handlers
func (s *Server) RegisterService(sd *grpc.ServiceDesc, ss interface{}) {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Register unary methods
	for i := range sd.Methods {
		method := sd.Methods[i]
		methodPath := "/" + sd.ServiceName + "/" + method.MethodName
		s.methods[methodPath] = &methodInfo{
			unaryHandler: &method,
			srv:          ss,
		}
		if s.options.EnableLogging {
			log.Printf("[wsgrpc] Registered unary method: %s", methodPath)
		}
	}

	// Register streaming methods
	for i := range sd.Streams {
		stream := sd.Streams[i]
		methodPath := "/" + sd.ServiceName + "/" + stream.StreamName
		s.methods[methodPath] = &methodInfo{
			streamHandler: &stream,
			srv:           ss,
		}
		if s.options.EnableLogging {
			log.Printf("[wsgrpc] Registered streaming method: %s", methodPath)
		}
	}
}

// HandleWebSocket handles incoming WebSocket connections for gRPC communication.
// This is an HTTP handler that upgrades the connection to WebSocket and starts
// processing NgGoRPC frames.
func (s *Server) HandleWebSocket(w http.ResponseWriter, r *http.Request) {
	// Everything that can refuse the connection runs BEFORE the upgrade, so a
	// refused client gets an HTTP status and never a socket.
	// A server that is shutting down refuses before anything else, so no
	// ticket is redeemed for a connection that would only be closed again.
	if s.isShuttingDown() {
		http.Error(w, "server is shutting down", http.StatusServiceUnavailable)
		return
	}
	// The Origin policy (allowlist, or same host by default) runs first, so a
	// cross-site request never reaches Authenticate or redeems a ticket.
	if !s.CheckOrigin(r) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}

	authenticatedAt := time.Now()
	principal, err := s.Authenticate(r)
	if errors.Is(err, ErrShuttingDown) {
		http.Error(w, "server is shutting down", http.StatusServiceUnavailable)
		return
	}
	if err != nil {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	// Accept the WebSocket connection
	compression := websocket.CompressionDisabled
	if s.options.EnableCompression {
		compression = websocket.CompressionNoContextTakeover
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // CheckOrigin above is the policy
		Subprotocols:       s.options.Subprotocols,
		CompressionMode:    compression,
	})
	if err != nil {
		if s.options.EnableLogging {
			log.Printf("[wsgrpc] Failed to accept WebSocket connection: %v", err)
		}
		return
	}
	defer func() { _ = conn.Close(websocket.StatusInternalError, "internal error") }()

	// Set the read limit to match our MaxPayloadSize (or use a reasonable default)
	// The default WebSocket read limit is 32KB which is too small for large payloads
	readLimit := int64(s.options.MaxPayloadSize)
	if readLimit == 0 {
		readLimit = 4 * 1024 * 1024 // 4MB default
	}
	// Room for the frame header, plus a margin within which an oversized
	// frame is refused per stream instead of ending the connection.
	conn.SetReadLimit(readLimit + frameHeaderSize + oversizeSlack)

	if s.options.EnableLogging {
		// The negotiation is deliberately NOT part of this line. An offered
		// subprotocol is where the bearer-token-over-WebSocket pattern puts its
		// credential, so logging the offer would put a live credential in the
		// server log — the exact leak the pattern exists to avoid.
		log.Printf("[wsgrpc] WebSocket connection established from %s", r.RemoteAddr)
	}

	s.ServeConn(r.Context(), wsFrameConn{conn}, ConnectionInfo{
		Principal:       principal,
		Subprotocol:     conn.Subprotocol(),
		RemoteAddr:      r.RemoteAddr,
		AuthenticatedAt: authenticatedAt,
		EstablishedAt:   time.Now(),
	}, OfferedSubprotocols(r.Header))
}

// ServeConn runs the NgGoRPC protocol on an established, already admitted
// connection until it ends, then closes it. HandleWebSocket uses it for
// WebSockets; the wsgrpc/webtransport package uses it for WebTransport.
//
// offered is the client's subprotocol offer and info.Subprotocol the
// selection; both reach handlers through SubprotocolNegotiationFromContext,
// and info.Principal through PrincipalFromContext.
func (s *Server) ServeConn(ctx context.Context, conn FrameConn, info ConnectionInfo, offered []string) {
	// Handlers need the OFFER, not just the selection: the credential is in the
	// offer, and the selection is only the constant naming the contract version.
	ctx = withSubprotocolNegotiation(ctx, SubprotocolNegotiation{Offered: offered, Selected: info.Subprotocol})
	if info.Principal != nil {
		ctx = context.WithValue(ctx, principalCtxKey{}, info.Principal)
	}
	if info.EstablishedAt.IsZero() {
		info.EstablishedAt = time.Now()
	}

	// Once registered, the gauge drops when ServeConn returns: after the
	// connection is closed (or, after a slow-consumer drop, being closed by
	// the writer's timer) and its outcome logged (so a reader that sees it
	// at zero sees the logs too), and also when a panic unwinds through here.
	var registered bool
	defer func() {
		if registered {
			s.stats.activeConnections.Add(-1)
		}
	}()
	if err := s.handleConnection(ctx, conn, info, &registered); err != nil {
		if errors.Is(err, ErrShuttingDown) {
			// Admitted while Shutdown ran: never served, never counted.
			_ = conn.Close(websocket.StatusGoingAway, "server shutting down")
			return
		}
		if errors.Is(err, errClosedByServer) {
			return // CloseConnectionsWhere already sent the close frame
		}
		if errors.Is(err, errFrameTooLarge) {
			// A frame far over MaxPayloadSize (PROTOCOL.md §10.1). On a
			// WebSocket the library has already closed with 1009 itself.
			_ = conn.Close(websocket.StatusMessageTooBig, "frame too large")
			return
		}
		if errors.Is(err, io.EOF) {
			// The client hung up. A WebSocket is already closed then; on a
			// byte-stream transport only the stream may have ended, so close
			// the session as well (a no-op error on a closed WebSocket).
			_ = conn.Close(websocket.StatusNormalClosure, "goodbye")
			return
		}
		// Full detail stays server-side; the client-visible reason is generic so
		// internal error strings never reach the browser.
		log.Printf("[wsgrpc] Connection error (closing with generic reason): %v", err)
		_ = conn.Close(websocket.StatusInternalError, genericCloseReason)
		return
	}
	_ = conn.Close(websocket.StatusNormalClosure, "goodbye")
}

// handleConnection manages the lifecycle of a single WebSocket connection.
// It runs a read loop that decodes incoming frames and processes them.
func (s *Server) handleConnection(ctx context.Context, conn FrameConn, info ConnectionInfo, registered *bool) error {
	// Create cancellable context for the connection
	connCtx, cancel := context.WithCancel(ctx)

	// Create connection state with actor pattern
	wsConn := &wsConnection{
		conn:          conn,
		ctx:           connCtx,
		cancel:        cancel,
		out:           newSendQueue(s.options.MaxSendQueueBytes),
		recv:          newRecvBudget(s.options.MaxRecvQueueBytes),
		info:          info,
		streamMap:     make(map[uint32]*WebSocketServerStream),
		completedIDs:  make(map[uint32]struct{}, completedIDMemory),
		completedRing: make([]uint32, completedIDMemory),
		server:        s, // Reference to server for accessing options
		lastPong:      time.Now(),
	}

	// Register the connection — in the same critical section as the shutdown
	// check, so Shutdown either sees this connection or this connection sees
	// Shutdown, never neither.
	s.mu.Lock()
	if s.shutdown {
		s.mu.Unlock()
		cancel()
		return ErrShuttingDown
	}
	s.connections[wsConn] = struct{}{}
	s.mu.Unlock()
	s.stats.connectionsAccepted.Add(1)
	s.stats.activeConnections.Add(1)
	*registered = true

	// Ensure cleanup on exit
	defer func() {
		wsConn.Close()
		// Unregister the connection
		s.mu.Lock()
		delete(s.connections, wsConn)
		s.mu.Unlock()
		// activeConnections drops in ServeConn, after the transport is closed
		// and the outcome logged.
	}()

	// When the connection ends from this side — the writer failed or timed
	// out, or Shutdown cancelled it — the read loop is still waiting on the
	// transport. Close the transport so that wait ends and the connection's
	// queues and streams are released. (readDone is closed before the deferred
	// Close above cancels connCtx, so a normal exit never gets here.)
	readDone := make(chan struct{})
	defer close(readDone)
	go func() {
		select {
		case <-readDone:
		case <-connCtx.Done():
			select {
			case <-readDone:
				return
			default:
			}
			if wsConn.closedByServer.CompareAndSwap(false, true) {
				_ = conn.Close(websocket.StatusGoingAway, "connection closed")
			}
		}
	}()

	s.applyRecentRevocations(wsConn)

	// Start the writer goroutine (actor pattern)
	go wsConn.writerLoop()

	// Start the idle timeout monitor goroutine
	go wsConn.idleTimeoutMonitor()

	// Test-only seam: deterministically exercise the connection-error close path.
	if s.testConnErrHook != nil {
		return s.testConnErrHook()
	}

	// Start server-initiated keepalive if enabled
	if s.options.KeepAliveInterval > 0 {
		go func() {
			ticker := time.NewTicker(s.options.KeepAliveInterval)
			defer ticker.Stop()
			for {
				select {
				case <-wsConn.ctx.Done():
					return
				case <-ticker.C:
					// Record when we sent the PING
					pingSentTime := time.Now()
					// Send PING
					ping := encodeFrame(0, FlagPING, []byte{})
					if err := wsConn.send(wsConn.ctx, ping); err != nil {
						if s.options.EnableLogging {
							log.Printf("[wsgrpc] Failed to send PING: %v", err)
						}
						return
					}
					// Wait for PONG within timeout in a blocking select
					timeout := s.options.KeepAliveTimeout
					if timeout <= 0 {
						timeout = 10 * time.Second
					}
					// We can't block the loop waiting for a specific event, rely on lastPong update
					// Sleep for timeout and then check lastPong freshness
					timer := time.NewTimer(timeout)
					select {
					case <-wsConn.ctx.Done():
						timer.Stop()
						return
					case <-timer.C:
						// Check if we received a PONG after we sent the PING
						wsConn.lastPongMu.Lock()
						lastPongTime := wsConn.lastPong
						wsConn.lastPongMu.Unlock()
						if lastPongTime.Before(pingSentTime) {
							if s.options.EnableLogging {
								log.Printf("[wsgrpc] No PONG within timeout (%v). Closing connection.", timeout)
							}
							// 1001, not 1008: 1008 (policy violation) is reserved for
							// CloseConnectionsWhere, where it means "your authorisation
							// changed" and a client may act on it.
							if wsConn.closedByServer.CompareAndSwap(false, true) {
								_ = conn.Close(websocket.StatusGoingAway, "keepalive timeout")
							}
							return
						}
					}
				}
			}
		}()
	}

	for {
		data, err := conn.ReadFrame(ctx)
		if errors.Is(err, errNonBinaryMessage) {
			if s.options.EnableLogging {
				log.Printf("[wsgrpc] Warning: ignoring a non-binary WebSocket message")
			}
			continue
		}
		if errors.Is(err, errFrameTooLarge) && len(data) >= frameHeaderSize {
			s.refuseOversizedFrame(wsConn, binary.BigEndian.Uint32(data[1:5]))
			continue
		}
		if err != nil {
			if wsConn.closedByServer.Load() || wsConn.slowConsumer.Load() {
				return errClosedByServer
			}
			if errors.Is(err, errFrameTooLarge) {
				s.stats.framesRejectedTooLarge.Add(1)
				log.Printf("[wsgrpc] Closing connection from %s: a frame exceeds MaxPayloadSize by more than %d bytes",
					wsConn.info.RemoteAddr, oversizeSlack)
			}
			return fmt.Errorf("read error: %w", err)
		}

		// Decode the frame
		frame, err := decodeFrame(data, s.options.MaxPayloadSize)
		if errors.Is(err, errFrameTooLarge) {
			s.refuseOversizedFrame(wsConn, binary.BigEndian.Uint32(data[1:5]))
			continue
		}
		if err != nil {
			if s.options.EnableLogging {
				log.Printf("[wsgrpc] Frame decoding error: %v", err)
			}
			continue
		}

		// Log the decoded frame details for validation
		if s.options.EnableLogging {
			log.Printf("[wsgrpc] Received frame: StreamID=%d, Flags=0x%02x, PayloadSize=%d",
				frame.StreamID, frame.Flags, len(frame.Payload))
		}

		// Handle PING frames - respond with PONG
		if frame.Flags&FlagPING != 0 {
			if s.options.EnableLogging {
				log.Printf("[wsgrpc] Received PING, sending PONG")
			}
			pongFrame := encodeFrame(0, FlagPONG, []byte{})
			if err := wsConn.send(wsConn.ctx, pongFrame); err != nil {
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Failed to send PONG: %v", err)
				}
			}
			continue
		}

		// Handle PONG frames - update lastPong timestamp
		if frame.Flags&FlagPONG != 0 {
			wsConn.lastPongMu.Lock()
			wsConn.lastPong = time.Now()
			wsConn.lastPongMu.Unlock()
			if s.options.EnableLogging {
				log.Printf("[wsgrpc] Received PONG from client")
			}
			continue
		}

		// Per-stream credit from the client.
		if frame.Flags&FlagWINDOW_UPDATE != 0 {
			wsConn.handleWindowUpdate(frame)
			continue
		}

		// HEADERS blocks are limited to 16 KiB (PROTOCOL.md §10.1); a bigger
		// one is never parsed.
		if frame.Flags&FlagHEADERS != 0 && len(frame.Payload) > maxHeadersBytes {
			s.stats.framesRejectedTooLarge.Add(1)
			if frame.StreamID != 0 {
				log.Printf("[wsgrpc] Refused stream %d: %d-byte HEADERS exceeds %d bytes", frame.StreamID, len(frame.Payload), maxHeadersBytes)
				_ = wsConn.send(wsConn.ctx, rstStreamFrame(frame.StreamID, rstFrameSizeError))
			}
			continue
		}

		// Stream 0 HEADERS is the client's hello (per-stream flow control and
		// alternative-transport discovery), never an RPC.
		if frame.StreamID == 0 && frame.Flags&FlagHEADERS != 0 {
			if settings := s.handleHello(wsConn, frame.Payload); settings != nil {
				_ = wsConn.send(wsConn.ctx, settings)
			}
			continue
		}

		// Process frame based on type
		if frame.Flags&FlagHEADERS != 0 {
			// Client stream IDs are odd and strictly increasing (PROTOCOL.md
			// §4). Reusing a live ID would replace its stream outside the
			// MaxConcurrentStreams count and orphan the old handler.
			if frame.StreamID%2 == 0 || frame.StreamID <= wsConn.lastStreamID {
				s.stats.streamsRejectedProtocolError.Add(1)
				log.Printf("[wsgrpc] Refused stream %d: client stream IDs must be odd and increasing (last %d)", frame.StreamID, wsConn.lastStreamID)
				_ = wsConn.send(wsConn.ctx, rstStreamFrame(frame.StreamID, rstProtocolError))
				continue
			}
			wsConn.lastStreamID = frame.StreamID

			// Check concurrent streams limit
			wsConn.mu.Lock()
			streamCount := len(wsConn.streamMap)
			wsConn.mu.Unlock()

			if uint32(streamCount) >= s.options.MaxConcurrentStreams {
				s.stats.streamsRefused.Add(1)
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Max concurrent streams exceeded (%d). Rejecting stream %d", s.options.MaxConcurrentStreams, frame.StreamID)
				}
				_ = wsConn.send(wsConn.ctx, rstStreamFrame(frame.StreamID, rstResourceExhausted))
				continue
			}

			// New stream - parse headers (method path and metadata)
			headersText := string(frame.Payload)

			// Parse headers to extract method path and metadata
			md := metadata.New(nil)
			var methodPath string
			duplicatePath := false

			// Split by newlines and parse each line
			for _, line := range splitLines(headersText) {
				if len(line) == 0 {
					continue
				}

				// Split on first colon
				idx := findFirstColon(line)
				if idx == -1 {
					continue
				}

				key := trimSpace(line[:idx])
				value := trimSpace(line[idx+1:])

				if key == "path" {
					// A second path line is never legitimate. Accepting "last one
					// wins" would let a metadata value carrying a newline re-route
					// the call to another method after any client-side check.
					duplicatePath = duplicatePath || methodPath != ""
					methodPath = value
				} else {
					// Add to metadata
					md.Append(key, value)
				}
			}

			if s.options.EnableLogging {
				log.Printf("[wsgrpc] New stream %d for method: %s", frame.StreamID, truncateForLog(methodPath))
			}

			if duplicatePath {
				s.stats.streamsRejectedProtocolError.Add(1)
				log.Printf("[wsgrpc] Refused stream %d: HEADERS carried more than one path", frame.StreamID)
				_ = wsConn.send(wsConn.ctx, rstStreamFrame(frame.StreamID, rstProtocolError))
				continue
			}

			// Look up the method handler
			s.mu.RLock()
			methodInfo, ok := s.methods[methodPath]
			s.mu.RUnlock()

			if !ok {
				s.stats.streamsRejectedUnknownMethod.Add(1)
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Method not found: %s", truncateForLog(methodPath))
				}
				// Send RST_STREAM with REFUSED_STREAM (6)
				rstPayload := make([]byte, 4)
				binary.BigEndian.PutUint32(rstPayload, 6)
				rstFrame := encodeFrame(frame.StreamID, FlagRST_STREAM, rstPayload)
				if err := wsConn.send(wsConn.ctx, rstFrame); err != nil {
					if s.options.EnableLogging {
						log.Printf("[wsgrpc] Failed to send RST_STREAM: %v", err)
					}
				}
				continue
			}

			// Create context with metadata derived from connection context
			// This ensures cancellation propagates when connection closes
			streamCtx := metadata.NewIncomingContext(wsConn.ctx, md)

			// Create cancellable context for this specific stream
			// This allows individual stream cancellation via RST_STREAM
			streamCtx, streamCancel := context.WithCancel(streamCtx)

			// Create stream
			stream := &WebSocketServerStream{
				ctx:          streamCtx,
				cancel:       streamCancel,
				conn:         wsConn,
				streamID:     frame.StreamID,
				recvChan:     make(chan []byte, 10),
				eos:          make(chan struct{}),
				method:       methodPath,
				lastActivity: time.Now(),
				tag:          &streamTag{},
			}
			if w := wsConn.peerWindow.Load(); w > 0 {
				stream.sendWin = newStreamWindow(w)
				stream.fcRecv = true
			}

			// Checked under the same lock Shutdown takes to snapshot the
			// streams, so a stream is either reset by Shutdown or refused here.
			wsConn.mu.Lock()
			if s.draining.Load() {
				wsConn.mu.Unlock()
				streamCancel()
				s.stats.streamsRefused.Add(1)
				_ = wsConn.send(wsConn.ctx, rstStreamFrame(frame.StreamID, rstUnavailable))
				continue
			}
			wsConn.streamMap[frame.StreamID] = stream
			wsConn.mu.Unlock()
			s.stats.streamsOpened.Add(1)
			s.stats.activeStreams.Add(1)

			// Spawn handler goroutine
			go s.handleStream(stream, methodInfo)

		} else if frame.Flags&FlagDATA != 0 || frame.Flags == FlagEOS {
			// DATA, or a bare EOS (flags exactly EOS): the client's
			// half-close without a message (PROTOCOL.md §6.3).
			wsConn.mu.Lock()
			stream, ok := wsConn.streamMap[frame.StreamID]
			wsConn.mu.Unlock()

			if !ok {
				// Unknown or finished: nothing to deliver or half-close.
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Stream %d not found for frame 0x%02x", frame.StreamID, frame.Flags)
				}
				continue
			}

			if stream.eosSeen || (frame.Flags == FlagEOS && len(frame.Payload) > 0) {
				// Anything after the client's own EOS, and a bare EOS with
				// a payload, is a protocol error on this stream (§9.5).
				log.Printf("[wsgrpc] Stream %d from %s: protocol error (frame 0x%02x after EOS or EOS with payload); stream reset",
					frame.StreamID, wsConn.info.RemoteAddr, frame.Flags)
				wsConn.resetStream(stream, rstProtocolError)
				continue
			}

			if frame.Flags == FlagEOS {
				stream.markEOS()
				continue
			}

			// Hand the payload to the stream, charging it to the connection's
			// receive budget first. Both waits are bounded by stream.ctx, so a
			// stream nobody is draining can never wedge the shared read pump for
			// longer than it lives: the reachable case is a client-streaming
			// handler that rejects an upload after the header and returns while
			// the client is still pushing chunks. handleStream cancels stream.ctx
			// once the trailers are out, which is what releases us here.
			//
			// With per-stream flow control the client keeps each stream within
			// StreamWindowBytes, so a slow handler only stalls its own stream.
			// A client without it can still exhaust the connection budget, and
			// then this pump (and TCP) backpressures the whole connection.
			if !s.deliver(wsConn, stream, frame.Payload) {
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Stream %d finished; dropping late DATA frame", frame.StreamID)
				}
				continue
			}

			// If EOS flag is set, signal the half-close
			if frame.Flags&FlagEOS != 0 {
				stream.markEOS()
			}
		} else if frame.Flags&FlagRST_STREAM != 0 {
			// RST_STREAM frame - client is cancelling the stream
			wsConn.mu.Lock()
			stream, ok := wsConn.streamMap[frame.StreamID]
			if ok {
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Stream %d context cancelled by RST_STREAM", frame.StreamID)
				}
				// Cancel the stream's context to stop the handler; that also
				// unblocks a pending RecvMsg.
				if stream.cancel != nil {
					stream.cancel()
				}
				stream.finishRecv()
				// Remove from stream map
				delete(wsConn.streamMap, frame.StreamID)
			} else if wsConn.didComplete(frame.StreamID) {
				// Benign: the RPC already sent its trailers and the client is
				// releasing its half. Counted separately from the orphan case
				// because collapsing the two makes the orphan counter track RPC
				// volume: every completed call would count as an orphan.
				s.stats.rstStreamAfterCompletion.Add(1)
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Stream %d RST_STREAM after completion", frame.StreamID)
				}
			} else {
				// Neither live nor completed here: destroyed by a socket teardown
				// on the client, or never opened at all.
				s.stats.rstStreamOrphaned.Add(1)
				if s.options.EnableLogging {
					log.Printf("[wsgrpc] Stream %d not found for RST_STREAM frame", frame.StreamID)
				}
			}
			wsConn.mu.Unlock()
		}
	}
}

// refuseOversizedFrame answers a frame over MaxPayloadSize (PROTOCOL.md
// §10.1): its stream is ended with RST_STREAM FRAME_SIZE_ERROR, so neither the
// handler nor the caller waits for a message that will never arrive.
func (s *Server) refuseOversizedFrame(c *wsConnection, streamID uint32) {
	s.stats.framesRejectedTooLarge.Add(1)
	if s.options.EnableLogging {
		log.Printf("[wsgrpc] Stream %d: frame exceeds MaxPayloadSize; stream reset", streamID)
	}
	if streamID == 0 {
		return
	}
	c.mu.Lock()
	stream := c.streamMap[streamID]
	c.mu.Unlock()
	if stream != nil && c.resetStream(stream, rstFrameSizeError) {
		return
	}
	_ = c.send(c.ctx, rstStreamFrame(streamID, rstFrameSizeError))
}

// handleStream invokes the gRPC method handler
func (s *Server) handleStream(stream *WebSocketServerStream, methodInfo *methodInfo) {
	defer s.stats.activeStreams.Add(-1)
	var err error

	// Recover from any panic in the handler / interceptor chain so a single buggy
	// handler cannot crash the whole connection (or the process) and cannot leak the
	// panic detail to the browser. The panic detail + stack are logged server-side;
	// the client receives a clean, scrubbed Internal status (built below from err).
	func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[wsgrpc] PANIC recovered in handler for stream %d: %v\n%s",
					stream.streamID, r, debug.Stack())
				// status.Error keeps a real gRPC code; the message is generic so no
				// internal detail reaches the client. The status-extraction below will
				// read codes.Internal from this and use the generic message.
				err = status.Error(codes.Internal, genericInternalMessage)
			}
		}()
		err = s.invokeHandler(stream, methodInfo)
	}()

	// Default status OK
	statusCode := 0
	statusMsg := "OK"

	if err != nil {
		// Always log the full internal error detail server-side (operators need it),
		// regardless of EnableLogging — but never put raw internal detail on the wire.
		log.Printf("[wsgrpc] Handler error for stream %d: %v", stream.streamID, err)

		// Extract the gRPC status. The CODE is always preserved and forwarded to the
		// client. The human-facing MESSAGE is scrubbed for any error that does NOT
		// already carry an explicit gRPC status (e.g. a raw marshal/transport error or
		// a panic sentinel), so internal strings cannot leak via the trailer.
		if st, ok := statusFromErr(err); ok {
			statusCode = int(st.Code())
			statusMsg = st.Message()
		} else {
			// No explicit gRPC status on this error => treat as an internal failure and
			// scrub the message: err.Error() may carry internal detail.
			statusCode = int(codes.Internal)
			statusMsg = genericInternalMessage
		}
	}

	s.sendTrailers(stream, statusCode, statusMsg)
}

// statusFromErr returns the gRPC status only when err carries an explicit gRPC status
// (i.e. it was produced via status.Error / status.Errorf or implements GRPCStatus()).
// Plain errors (fmt.Errorf, marshal failures, transport errors) return ok=false so the
// caller scrubs them to a generic Internal message instead of leaking err.Error().
func statusFromErr(err error) (*status.Status, bool) {
	if _, ok := status.FromError(err); !ok {
		return nil, false
	}
	// status.FromError reports ok=true even for non-status errors (mapping them to
	// codes.Unknown with err.Error() as the message), which is exactly the leak path.
	// Re-check with the explicit interface so we only trust real gRPC-status errors.
	if se, ok := err.(interface{ GRPCStatus() *status.Status }); ok {
		return se.GRPCStatus(), true
	}
	return nil, false
}

// sendTrailers serializes and sends the final TRAILERS frame (grpc-status / grpc-message
// plus any handler-set trailer metadata) and cleans up the stream.
func (s *Server) sendTrailers(stream *WebSocketServerStream, statusCode int, statusMsg string) {
	// Build trailers payload with grpc-status and grpc-message
	var trailerLines []string
	trailerLines = append(trailerLines, fmt.Sprintf("grpc-status:%d", statusCode))
	trailerLines = append(trailerLines, "grpc-message:"+headerValue(statusMsg))

	// Add any custom trailer metadata set by the handler
	stream.headerMu.Lock()
	if stream.trailer != nil {
		for k, values := range stream.trailer {
			trailerLines = appendMetadataLines(trailerLines, k, values)
		}
	}
	stream.headerMu.Unlock()

	trailersPayload := []byte(strings.Join(trailerLines, "\n"))
	trailersFrame := encodeFrame(stream.streamID, FlagTRAILERS, trailersPayload)

	// On the CONNECTION context, not the stream's: a stream ended by the idle
	// monitor has a cancelled context and its client still needs the status.
	// A stream the server reset gets none (the queue refuses its frames).
	// The stream counts as completed only if its trailers were queued: a
	// stream whose connection is already gone ended without a status.
	completed := false
	if !stream.reset.Load() {
		// Header metadata set but never sent (no message, no SendHeader)
		// goes in its own HEADERS frame first, as grpc-go does.
		err := stream.flushHeader(stream.conn.ctx)
		if err == nil {
			err = stream.queueFrame(stream.conn.ctx, trailersFrame, 0)
		}
		completed = err == nil && !stream.reset.Load()
		if err != nil && s.options.EnableLogging {
			log.Printf("[wsgrpc] Failed to send trailers for stream %d: %v", stream.streamID, err)
		}
	}

	if completed {
		s.stats.streamsCompleted.Add(1)
		if s.options.EnableLogging {
			log.Printf("[wsgrpc] Stream %d completed with status %d: %s", stream.streamID, statusCode, truncateForLog(statusMsg))
		}
	}

	// The stream is over: cancel its context BEFORE unregistering it. Without
	// this the context was simply leaked (nothing else calls stream.cancel on the
	// normal completion path), and — the reason it matters beyond hygiene — the
	// read pump's send on recvChan selects on exactly this Done channel. A
	// handler that returns while the client is still sending would otherwise
	// leave the pump blocked on a buffer nobody will ever drain.
	if stream.cancel != nil {
		stream.cancel()
	}
	stream.finishRecv()

	// Clean up stream from map, and remember that this ID left the map by
	// COMPLETING. Both under one lock: an RST arriving between the delete and the
	// note would otherwise find the ID in neither place and be miscounted as the
	// reconnect-churn signal, which is the exact defect this records against.
	stream.conn.mu.Lock()
	if stream.conn.streamMap[stream.streamID] == stream {
		delete(stream.conn.streamMap, stream.streamID)
	}
	if completed {
		stream.conn.noteCompleted(stream.streamID)
	}
	stream.conn.mu.Unlock()
}

// invokeHandler dispatches to the registered unary or streaming handler (with the
// interceptor chain) and returns the handler error, if any. It is called from within a
// panic-recovering wrapper in handleStream.
func (s *Server) invokeHandler(stream *WebSocketServerStream, methodInfo *methodInfo) error {
	var err error

	// Invoke the appropriate handler based on method type
	if methodInfo.unaryHandler != nil {
		// Unary method handler with interceptor chain (if any)
		info := &grpc.UnaryServerInfo{
			Server:     methodInfo.srv,
			FullMethod: stream.method,
		}

		handler := func(ctx context.Context, req interface{}) (interface{}, error) {
			dec := func(m interface{}) error {
				err := stream.RecvMsg(m)
				if errors.Is(err, io.EOF) {
					// A unary call half-closed (bare EOS) without its request.
					return errNoUnaryRequest
				}
				return err
			}
			return methodInfo.unaryHandler.Handler(methodInfo.srv, ctx, dec, nil)
		}

		// Chain interceptors from server options
		finalHandler := handler
		if len(s.options.UnaryInterceptors) > 0 {
			// Apply in reverse order so the first in the slice is outermost
			for i := len(s.options.UnaryInterceptors) - 1; i >= 0; i-- {
				interceptor := s.options.UnaryInterceptors[i]
				next := finalHandler
				finalHandler = func(ctx context.Context, req interface{}) (interface{}, error) {
					return interceptor(ctx, req, info, next)
				}
			}
		}

		// For unary we don't have a pre-decoded request object; the handler uses RecvMsg internally.
		// We pass nil as req since dec() will populate inside the original handler.
		var resp interface{}
		resp, err = finalHandler(stream.ctx, nil)

		// Send the response message if handler succeeded
		if err == nil && resp != nil {
			if sendErr := stream.SendMsg(resp); sendErr != nil {
				err = sendErr
			}
		}
	} else if methodInfo.streamHandler != nil {
		// Streaming method handler with interceptor chain (if any)
		//
		// IsClientStream / IsServerStream are read from the registered
		// grpc.StreamDesc, which protoc-gen-go-grpc fills in from the .proto
		// (`stream` on the request and/or the response). grpc.StreamServerInfo is part
		// of the interceptor contract — go-grpc-prometheus and every other
		// ecosystem interceptor derive the RPC kind from exactly these two fields
		// — so a hard-coded value silently produces wrong observability data and
		// wrong behaviour in any interceptor that branches on the RPC kind.
		info := &grpc.StreamServerInfo{
			FullMethod:     stream.method,
			IsClientStream: methodInfo.streamHandler.ClientStreams,
			IsServerStream: methodInfo.streamHandler.ServerStreams,
		}

		h := func(srv interface{}, ss grpc.ServerStream) error {
			return methodInfo.streamHandler.Handler(srv, ss)
		}

		final := h
		if len(s.options.StreamInterceptors) > 0 {
			for i := len(s.options.StreamInterceptors) - 1; i >= 0; i-- {
				interceptor := s.options.StreamInterceptors[i]
				next := final
				final = func(srv interface{}, ss grpc.ServerStream) error {
					return interceptor(srv, ss, info, next)
				}
			}
		}

		err = final(methodInfo.srv, stream)
	} else {
		err = fmt.Errorf("no handler found for method")
	}

	return err
}

// ListenAndServe serves WebSocket connections on every path of addr. It uses
// its own handler, never http.DefaultServeMux, so it can be called more than
// once per process. Shutdown also shuts down every listener started here;
// ListenAndServe then returns http.ErrServerClosed, as it does when called
// after Shutdown.
func (s *Server) ListenAndServe(addr string) error {
	hs := &http.Server{Addr: addr, Handler: http.HandlerFunc(s.HandleWebSocket), ReadHeaderTimeout: 10 * time.Second}
	s.mu.Lock()
	if s.shutdown {
		s.mu.Unlock()
		return http.ErrServerClosed
	}
	s.httpServers = append(s.httpServers, hs)
	s.mu.Unlock()
	if s.options.EnableLogging {
		log.Printf("[wsgrpc] Server listening on %s", addr)
	}
	return hs.ListenAndServe()
}

// shutdownGrace is how long Shutdown lets the writers flush the RST_STREAM
// frames (and whatever was queued ahead of them) before it closes the
// connections. Shutdown's context can only shorten it.
const shutdownGrace = 200 * time.Millisecond

// Shutdown stops the server gracefully, bounded by ctx:
//
//  1. New connections are refused from now on: HandleWebSocket answers 503
//     before authenticating, Authenticate returns ErrShuttingDown, and a
//     connection that reaches ServeConn anyway is closed with 1001. Listeners
//     started by ListenAndServe are shut down.
//  2. Every running stream is ended with RST_STREAM UNAVAILABLE, queued behind
//     the frames the stream already queued, and its handler's context is
//     cancelled. Its trailers are not sent.
//  3. The writers get up to 200 ms (less if ctx ends first) to flush that,
//     then every connection is closed with 1001.
//
// It returns nil once every connection has been released, or ctx's error if
// ctx ends first; any error from shutting down a ListenAndServe listener is
// joined to it. Shutdown never blocks on a slow client beyond ctx.
func (s *Server) Shutdown(ctx context.Context) error {
	if s.options.EnableLogging {
		log.Printf("[wsgrpc] Server shutdown initiated")
	}

	// From here on no connection can register (handleConnection checks the
	// flag under the same lock), so the snapshot is complete.
	s.mu.Lock()
	s.shutdown = true
	s.draining.Store(true)
	conns := make([]*wsConnection, 0, len(s.connections))
	for conn := range s.connections {
		conns = append(conns, conn)
	}
	httpServers := s.httpServers
	s.httpServers = nil
	s.mu.Unlock()

	// Stop the listeners concurrently with the drain below. http.Server's
	// Shutdown does not wait for hijacked (upgraded) connections.
	httpErrs := make(chan error, len(httpServers))
	for _, hs := range httpServers {
		go func() { httpErrs <- hs.Shutdown(ctx) }()
	}

	// End every stream. Nothing here blocks: the RST_STREAM is appended to
	// the send queue outside its byte budget, and conn.mu is held only to copy
	// the stream map.
	for _, conn := range conns {
		conn.mu.Lock()
		streams := make([]*WebSocketServerStream, 0, len(conn.streamMap))
		for _, st := range conn.streamMap {
			streams = append(streams, st)
		}
		conn.mu.Unlock()
		for _, st := range streams {
			if conn.endStream(st, rstUnavailable) && s.options.EnableLogging {
				log.Printf("[wsgrpc] Sent RST_STREAM to stream %d during shutdown", st.streamID)
			}
		}
	}

	// One shared grace period for all connections to flush, cut short by ctx
	// or as soon as every queue is empty.
	if len(conns) > 0 {
		grace := time.NewTimer(shutdownGrace)
		poll := time.NewTicker(5 * time.Millisecond)
	flush:
		for !allFlushed(conns) {
			select {
			case <-ctx.Done():
				break flush
			case <-grace.C:
				break flush
			case <-poll.C:
			}
		}
		grace.Stop()
		poll.Stop()
	}
	// Cancelling a connection closes its transport with 1001 (handleConnection).
	for _, conn := range conns {
		conn.cancel()
	}

	err := s.waitForConnections(ctx)
	for range httpServers {
		err = errors.Join(err, <-httpErrs)
	}
	return err
}

// allFlushed reports whether every connection's writer is idle with nothing
// queued, or the connection is already over.
func allFlushed(conns []*wsConnection) bool {
	for _, c := range conns {
		if c.ctx.Err() == nil && !c.out.empty() {
			return false
		}
	}
	return true
}

// waitForConnections waits until every connection has been released, or ctx
// ends.
func (s *Server) waitForConnections(ctx context.Context) error {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		s.mu.RLock()
		remaining := len(s.connections)
		s.mu.RUnlock()
		if remaining == 0 {
			if s.options.EnableLogging {
				log.Printf("[wsgrpc] All connections closed, shutdown complete")
			}
			return nil
		}
		select {
		case <-ctx.Done():
			log.Printf("[wsgrpc] Shutdown context ended with %d connections remaining", remaining)
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// Helper functions for parsing headers

// truncateForLog truncates a string for logging if it's longer than 20 characters
// Returns first 20 characters followed by size info
func truncateForLog(s string) string {
	if len(s) <= 20 {
		return s
	}
	return fmt.Sprintf("%s... (size: %d)", s[:20], len(s))
}

// splitLines splits a string by newline characters
func splitLines(s string) []string {
	return strings.Split(s, "\n")
}

// findFirstColon finds the index of the first colon in a string
func findFirstColon(s string) int {
	return strings.Index(s, ":")
}

// trimSpace removes leading and trailing whitespace from a string
func trimSpace(s string) string {
	return strings.TrimSpace(s)
}

// appendMetadataLines appends "key: value" lines for one metadata key, keeping
// the HEADERS/TRAILERS block well-formed (PROTOCOL.md §9.5) whatever a handler
// put in its metadata or status message: a key that is not a token, or one of
// the reserved keys, is dropped, and CR or LF in a value becomes a space, so
// no value can add a line of its own.
func appendMetadataLines(lines []string, key string, values []string) []string {
	if !isHeaderToken(key) || key == "path" || key == "grpc-status" || key == "grpc-message" {
		return lines
	}
	for _, v := range values {
		lines = append(lines, key+": "+headerValue(v))
	}
	return lines
}

// headerValue replaces CR and LF, which would end the line early.
func headerValue(v string) string {
	if !strings.ContainsAny(v, "\r\n") {
		return v
	}
	return strings.NewReplacer("\r", " ", "\n", " ").Replace(v)
}

// isHeaderToken reports whether k is a non-empty RFC 7230 token.
func isHeaderToken(k string) bool {
	if k == "" {
		return false
	}
	for i := 0; i < len(k); i++ {
		c := k[i]
		switch {
		case 'a' <= c && c <= 'z', 'A' <= c && c <= 'Z', '0' <= c && c <= '9':
		case strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0:
		default:
			return false
		}
	}
	return true
}
