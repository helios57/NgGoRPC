package wsgrpc

import (
	"context"
	"encoding/binary"
	"errors"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sync/semaphore"
)

// errSendQueueClosed is returned by sendQueue.push once the connection is gone.
var errSendQueueClosed = errors.New("connection send queue is closed")

// errStreamReset is returned by sendQueue.push for a frame of a stream the
// server has reset: nothing of that stream may follow its RST_STREAM.
var errStreamReset = errors.New("stream was reset by the server")

// sendQueue is a connection's outbound frame queue: FIFO, and bounded in BYTES
// rather than in frames.
//
// WHY BYTES. A frame can carry up to MaxPayloadSize (4 MiB by default), so a
// queue bounded in frames (say 100) would allow 400 MiB per connection — enough
// for one slow mobile client to take a server down during an event burst.
// Counting bytes makes the bound what it claims to be.
//
// WHAT HAPPENS WHEN IT IS FULL. push blocks, which is exactly the backpressure a
// gRPC handler expects: grpc-go's own ServerStream.SendMsg blocks when the
// HTTP/2 flow-control window is exhausted. The wait ends when the writer drains
// a frame, when the caller's context ends (stream cancelled or finished), or
// when the connection dies. It never ends in unbounded memory.
//
// The semaphore is FIFO, so a producer waiting for a large frame's worth of
// budget is not starved by a stream of small ones.
//
// Frames of a stream carry the stream's owner tag, so reset can take back
// everything of that stream that has not reached the writer yet.
type sendQueue struct {
	budget *semaphore.Weighted
	max    int64

	mu     sync.Mutex
	frames []queuedFrame
	closed bool
	// taken counts frames pop handed out that are not released yet: the
	// writer is still writing them.
	taken int
	ready chan struct{} // capacity 1: "frames is (probably) non-empty"
}

// streamTag identifies the frames of one stream in a sendQueue. reset is
// guarded by the queue's mu.
type streamTag struct {
	reset bool
}

type queuedFrame struct {
	data   []byte
	weight int64
	owner  *streamTag // nil for connection-level frames
}

func newSendQueue(maxBytes int64) *sendQueue {
	return &sendQueue{
		budget: semaphore.NewWeighted(maxBytes),
		max:    maxBytes,
		ready:  make(chan struct{}, 1),
	}
}

// weight is a frame's cost against the budget. A frame larger than the whole
// budget is charged the whole budget, so it can still be sent — alone.
func (q *sendQueue) weight(n int) int64 {
	if w := int64(n); w < q.max {
		return w
	}
	return q.max
}

// push enqueues frame, blocking while the queue is over budget. owner is the
// frame's stream, nil for a connection-level frame.
func (q *sendQueue) push(ctx context.Context, frame []byte, owner *streamTag) error {
	w := q.weight(len(frame))
	if err := q.budget.Acquire(ctx, w); err != nil {
		return err
	}
	q.mu.Lock()
	if q.closed || (owner != nil && owner.reset) {
		err := errSendQueueClosed
		if !q.closed {
			err = errStreamReset
		}
		q.mu.Unlock()
		q.budget.Release(w)
		return err
	}
	q.frames = append(q.frames, queuedFrame{data: frame, weight: w, owner: owner})
	q.mu.Unlock()
	q.signal()
	return nil
}

func (q *sendQueue) signal() {
	select {
	case q.ready <- struct{}{}:
	default: // already signalled
	}
}

// reset ends owner's stream in the queue: its frames that the writer has not
// taken yet are discarded and their budget released, rst goes to the front
// (nothing of the stream is queued ahead of it any more, and whatever the
// writer already took is written before it), and every later push for owner
// fails with errStreamReset. rst is not charged to the budget: there is at
// most one per stream, and it must not wait behind the congestion it is
// resolving. Returns false if owner was already reset.
func (q *sendQueue) reset(owner *streamTag, rst []byte) bool {
	q.mu.Lock()
	if owner.reset {
		q.mu.Unlock()
		return false
	}
	owner.reset = true
	if q.closed {
		q.mu.Unlock()
		return true
	}
	kept := make([]queuedFrame, 0, len(q.frames)+1)
	kept = append(kept, queuedFrame{data: rst})
	var released int64
	for _, f := range q.frames {
		if f.owner == owner {
			released += f.weight
			continue
		}
		kept = append(kept, f)
	}
	q.frames = kept
	q.mu.Unlock()
	if released > 0 {
		q.budget.Release(released)
	}
	q.signal()
	return true
}

// finish ends owner's stream in the queue like reset, but keeps the frames it
// already queued: rst goes to the BACK, after them. Every later push for owner
// fails with errStreamReset. rst is not charged to the budget, so finish never
// blocks. Returns false if owner was already reset.
func (q *sendQueue) finish(owner *streamTag, rst []byte) bool {
	q.mu.Lock()
	if owner.reset {
		q.mu.Unlock()
		return false
	}
	owner.reset = true
	if !q.closed {
		q.frames = append(q.frames, queuedFrame{data: rst})
	}
	q.mu.Unlock()
	q.signal()
	return true
}

// empty reports whether no frame is waiting for the writer or being written.
func (q *sendQueue) empty() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.frames) == 0 && q.taken == 0
}

// pop returns the oldest frame, blocking until there is one or ctx ends. The
// caller MUST call release(weight) once the frame has left the process.
func (q *sendQueue) pop(ctx context.Context) ([]byte, int64, error) {
	for {
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return nil, 0, errSendQueueClosed
		}
		if len(q.frames) > 0 {
			f := q.frames[0]
			q.frames[0] = queuedFrame{} // drop the reference for the GC
			q.frames = q.frames[1:]
			if len(q.frames) == 0 {
				q.frames = nil // let the backing array go instead of creeping forward
			}
			q.taken++
			q.mu.Unlock()
			return f.data, f.weight, nil
		}
		q.mu.Unlock()

		select {
		case <-q.ready:
		case <-ctx.Done():
			return nil, 0, ctx.Err()
		}
	}
}

func (q *sendQueue) release(weight int64) {
	q.mu.Lock()
	if q.taken > 0 {
		q.taken--
	}
	q.mu.Unlock()
	if weight > 0 {
		q.budget.Release(weight)
	}
}

// close discards anything still queued and makes every later push fail.
// Producers already blocked in push are released by their context, which is
// always derived from the connection context the caller cancels alongside this.
func (q *sendQueue) close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	q.closed = true
	for _, f := range q.frames {
		if f.weight > 0 {
			q.budget.Release(f.weight)
		}
	}
	q.frames = nil
}

// recvBudget bounds the bytes a connection holds in per-stream receive buffers
// that handlers have not consumed yet.
//
// Without it the bound was MaxConcurrentStreams x 10 frames x MaxPayloadSize —
// 4 GiB per connection at the defaults, reachable by any client that opens
// streams to handlers that read slowly. With it, the read pump stops reading
// from the socket once the budget is spent, which turns into TCP backpressure
// on the client: the same behaviour as before, at a bound that means something.
//
// Accounting is per stream (see WebSocketServerStream.holdRecv) so a stream that
// ends with data still buffered returns that data's budget exactly once.
type recvBudget struct {
	sem *semaphore.Weighted
	max int64
}

func newRecvBudget(maxBytes int64) *recvBudget {
	return &recvBudget{sem: semaphore.NewWeighted(maxBytes), max: maxBytes}
}

// recvEntryOverhead is what one buffered message costs beyond its payload:
// its frame header, exactly what the stream window charges for it, so a
// client within its windows always fits the budget (NewServer sizes windows
// to MaxRecvQueueBytes / MaxConcurrentStreams). Counting it also bounds a
// flood of empty messages.
const recvEntryOverhead = frameHeaderSize

func (b *recvBudget) weight(n int) int64 {
	if w := int64(n) + recvEntryOverhead; w < b.max {
		return w
	}
	return b.max
}

// holdRecv records that weight bytes for this stream are now buffered. It
// returns false if the stream has already finished, in which case the caller
// still owns the weight and must release it.
func (s *WebSocketServerStream) holdRecv(weight int64) bool {
	s.recvBudgetMu.Lock()
	defer s.recvBudgetMu.Unlock()
	if s.recvFinished {
		return false
	}
	s.recvPending += weight
	return true
}

// consumedRecv returns weight bytes of budget for data that left the buffer —
// either read by RecvMsg or never enqueued. A no-op once the stream finished:
// finishRecv already returned everything that was pending.
func (s *WebSocketServerStream) consumedRecv(weight int64) {
	s.recvBudgetMu.Lock()
	defer s.recvBudgetMu.Unlock()
	if s.recvFinished || weight == 0 {
		return
	}
	s.recvPending -= weight
	s.conn.recv.sem.Release(weight)
}

// finishRecv returns all budget still held by this stream. Idempotent.
func (s *WebSocketServerStream) finishRecv() {
	s.recvBudgetMu.Lock()
	defer s.recvBudgetMu.Unlock()
	if s.recvFinished {
		return
	}
	s.recvFinished = true
	if s.recvPending > 0 {
		s.conn.recv.sem.Release(s.recvPending)
	}
	s.recvPending = 0
}

// deliver hands one DATA payload to stream, charging it to the connection's
// receive budget. It returns false — and holds no budget — if the stream ended
// first. Called only from the read pump.
func (s *Server) deliver(c *wsConnection, stream *WebSocketServerStream, payload []byte) bool {
	w := c.recv.weight(len(payload))
	if err := c.recv.sem.Acquire(stream.ctx, w); err != nil {
		return false
	}
	if !stream.holdRecv(w) {
		c.recv.sem.Release(w)
		return false
	}
	if stream.fcRecv {
		// The client keeps this stream inside its window, so buffering is
		// bounded and the pump must not wait for a slow handler: that wait
		// is exactly what would stall every other stream on the connection.
		stream.overflowMu.Lock()
		defer stream.overflowMu.Unlock()
		if len(stream.overflow) == 0 {
			select {
			case stream.recvChan <- payload:
				return true
			default:
			}
		}
		stream.overflow = append(stream.overflow, payload)
		return true
	}
	select {
	case stream.recvChan <- payload:
		return true
	case <-stream.ctx.Done():
		stream.consumedRecv(w)
		return false
	}
}

// ---------------------------------------------------------------------------
// Per-stream flow control
//
// The byte-bounded queues above bound MEMORY per connection, but they are
// shared: one stream that produces faster than the client reads fills the
// send queue, and every other stream on the socket waits behind it. Per-stream
// windows bound each stream's share instead, the way HTTP/2 does:
//
//   - The client's stream-0 hello announces its per-stream receive window W.
//     From then on the server may have at most W DATA bytes of a stream
//     unacknowledged; SendMsg on that stream waits for WINDOW_UPDATE credit,
//     while other streams keep flowing.
//   - The server answers with settings announcing ITS per-stream receive
//     window, and grants credit back as handlers consume uploads.
//
// A message is never split across frames, so a frame is charged
// min(len, window): an oversized message can still be sent — alone, once the
// whole window is free. Both peers apply the same rule, so credit balances.
// ---------------------------------------------------------------------------

const (
	// helloWindowKey is the hello/settings key carrying a per-stream window.
	helloWindowKey = "nggorpc-window"
	// settingsWebTransportKey advertises the server's WebTransport endpoint.
	settingsWebTransportKey = "nggorpc-webtransport"
	// settingsWebTransportCertHashKey carries the base64 SHA-256 of a
	// self-signed WebTransport certificate (serverCertificateHashes).
	settingsWebTransportCertHashKey = "nggorpc-webtransport-cert-hash"

	// maxWindow is the largest window or increment the protocol allows.
	maxWindow = 1<<31 - 1
	// maxGrantWindow is the largest window this server announces. Credit is
	// granted in batches of up to 1.5 windows, and a batch must fit in one
	// increment.
	maxGrantWindow = 1 << 30
)

// streamWindow is the credit a sender holds for one stream.
type streamWindow struct {
	mu    sync.Mutex
	avail int64
	max   int64
	wake  chan struct{} // closed and replaced whenever credit arrives
}

func newStreamWindow(size int64) *streamWindow {
	return &streamWindow{avail: size, max: size, wake: make(chan struct{})}
}

// charge is what a DATA frame with an n-byte payload costs against the
// window: the whole frame, header included (PROTOCOL.md §7.2), so even empty
// messages consume credit.
func (w *streamWindow) charge(n int) int64 { return frameCharge(n, w.max) }

// frameCharge is min(frame size, window) for an n-byte payload.
func frameCharge(n int, window int64) int64 {
	return min(int64(n)+frameHeaderSize, window)
}

// acquire takes n bytes of credit, waiting until the peer has granted enough.
func (w *streamWindow) acquire(ctx context.Context, n int64) error {
	for {
		w.mu.Lock()
		if w.avail >= n {
			w.avail -= n
			w.mu.Unlock()
			return nil
		}
		wake := w.wake
		w.mu.Unlock()
		select {
		case <-wake:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// add returns credit. It never grows the window past its announced size, so a
// peer that over-grants cannot make the server buffer more than it agreed to.
func (w *streamWindow) add(inc int64) {
	w.mu.Lock()
	w.avail = min(w.avail+inc, w.max)
	close(w.wake)
	w.wake = make(chan struct{})
	w.mu.Unlock()
}

// windowUpdateFrame encodes a WINDOW_UPDATE granting inc bytes on streamID.
func windowUpdateFrame(streamID uint32, inc int64) []byte {
	payload := make([]byte, 4)
	binary.BigEndian.PutUint32(payload, uint32(inc))
	return encodeFrame(streamID, FlagWINDOW_UPDATE, payload)
}

// parseWindow reads a window size or increment: a decimal in [1, maxWindow].
func parseWindow(v string) (int64, bool) {
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 1 || n > maxWindow {
		return 0, false
	}
	return n, true
}

// handleHello processes the client's stream-0 HEADERS frame and returns the
// settings frame to send back, or nil for a repeated hello (only the first one
// counts). Every first hello is answered, so settings tell a client that this
// server speaks protocol 1.2 (PROTOCOL.md §7.1). The server's window is in
// them only when both sides do per-stream flow control: this server has it
// enabled and the hello carried a usable window.
func (s *Server) handleHello(c *wsConnection, payload []byte) []byte {
	if !c.helloSeen.CompareAndSwap(false, true) {
		return nil
	}
	var window int64
	for _, line := range splitLines(string(payload)) {
		idx := findFirstColon(line)
		if idx < 0 {
			continue
		}
		if trimSpace(line[:idx]) == helloWindowKey {
			if w, ok := parseWindow(trimSpace(line[idx+1:])); ok {
				window = w
			}
		}
	}
	var lines []string
	if window > 0 && s.options.StreamWindowBytes > 0 {
		c.peerWindow.Store(window)
		lines = append(lines, helloWindowKey+": "+strconv.FormatInt(s.options.StreamWindowBytes, 10))
	}
	if u := s.options.WebTransportURL; u != "" {
		lines = append(lines, settingsWebTransportKey+": "+u)
		if h := s.options.WebTransportCertHash; h != "" {
			lines = append(lines, settingsWebTransportCertHashKey+": "+h)
		}
	}
	return encodeFrame(0, FlagHEADERS, []byte(strings.Join(lines, "\n")))
}

// handleWindowUpdate applies client credit to a stream's send window.
func (c *wsConnection) handleWindowUpdate(f *Frame) {
	if f.StreamID == 0 || len(f.Payload) != 4 {
		return
	}
	inc := int64(binary.BigEndian.Uint32(f.Payload))
	if inc < 1 || inc > maxWindow {
		return
	}
	c.mu.Lock()
	stream := c.streamMap[f.StreamID]
	c.mu.Unlock()
	if stream != nil && stream.sendWin != nil {
		stream.sendWin.add(inc)
	}
}

// grantRecv returns per-stream credit to the client for consumed upload data.
// Credit is batched — a WINDOW_UPDATE goes out once half the window is
// consumed — except when the handler has drained everything buffered: then the
// client may be blocked on exactly this credit, so it goes out at once. That
// rule is what makes batching deadlock-free when messages are large.
func (s *WebSocketServerStream) grantRecv(payloadLen int) {
	window := s.conn.server.options.StreamWindowBytes
	if !s.fcRecv || window <= 0 {
		return
	}
	s.grantMu.Lock()
	s.ungranted += frameCharge(payloadLen, window)
	var inc int64
	if s.ungranted >= window/2 || len(s.recvChan) == 0 {
		inc, s.ungranted = s.ungranted, 0
	}
	s.grantMu.Unlock()
	if inc > 0 {
		_ = s.queueFrame(s.ctx, windowUpdateFrame(s.streamID, inc), 0)
	}
}
