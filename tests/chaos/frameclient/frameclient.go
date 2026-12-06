// Package frameclient is a minimal NgGoRPC client that works at the frame
// level (PROTOCOL.md §2): one WebSocket binary message per frame, a 9-byte
// header (flags, stream ID, payload length) and the payload. It answers the
// server's PINGs, optionally negotiates per-stream flow control and returns
// credit as soon as a DATA frame arrives, and demultiplexes frames by stream.
//
// It exists for the chaos tests, which need to see exactly what crosses the
// wire (RST_STREAM codes, close codes, every DATA payload) through a proxy
// that damages the connection.
package frameclient

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/coder/websocket"
)

// Frame flags (PROTOCOL.md §3).
const (
	FlagHEADERS      = 0x01
	FlagDATA         = 0x02
	FlagTRAILERS     = 0x04
	FlagRSTStream    = 0x08
	FlagEOS          = 0x10
	FlagPING         = 0x20
	FlagPONG         = 0x40
	FlagWindowUpdate = 0x80
)

// RST_STREAM error codes used by the tests (PROTOCOL.md §5.1).
const (
	RSTCancel            = 7
	RSTResourceExhausted = 8
)

// HeaderSize is the size of the frame header.
const HeaderSize = 9

// Frame is one decoded protocol frame.
type Frame struct {
	Flags    uint8
	StreamID uint32
	Payload  []byte
}

// Encode returns the wire form of a frame.
func Encode(streamID uint32, flags uint8, payload []byte) []byte {
	b := make([]byte, HeaderSize+len(payload))
	b[0] = flags
	binary.BigEndian.PutUint32(b[1:5], streamID)
	binary.BigEndian.PutUint32(b[5:9], uint32(len(payload))) //nolint:gosec // test payloads are far below 4 GiB
	copy(b[HeaderSize:], payload)
	return b
}

// Decode parses one frame and checks that the length field matches the
// message: a frame reassembled from a fragmented byte stream must come out
// whole.
func Decode(b []byte) (Frame, error) {
	if len(b) < HeaderSize {
		return Frame{}, fmt.Errorf("frame of %d bytes is shorter than its header", len(b))
	}
	n := binary.BigEndian.Uint32(b[5:9])
	if int(n) != len(b)-HeaderSize {
		return Frame{}, fmt.Errorf("length field says %d payload bytes, message has %d", n, len(b)-HeaderSize)
	}
	return Frame{Flags: b[0], StreamID: binary.BigEndian.Uint32(b[1:5]), Payload: b[HeaderSize:]}, nil
}

// Options configures Dial.
type Options struct {
	// Window, when positive, is sent in the hello (PROTOCOL.md §7.1): the
	// server then flow-controls every stream to this many bytes. Dial waits
	// for the settings. The client grants the credit of every DATA frame back
	// as soon as it has read the frame, so it is never the slow party: only
	// the network is.
	Window int
	// ReadLimit is the largest WebSocket message accepted (default 8 MiB).
	ReadLimit int64
}

// Client is one connection. Its read loop runs until the connection ends.
type Client struct {
	conn     *websocket.Conn
	window   int
	settings string

	mu      sync.Mutex // serialises stream creation so IDs reach the wire in order
	nextID  uint32
	closed  bool     // guarded by mu: the read loop has ended, no stream may be added
	streams sync.Map // uint32 -> *Stream

	pings atomic.Int64
	done  chan struct{}
	err   error // set before done is closed
}

// Dial opens a connection to url and, with Options.Window, negotiates
// per-stream flow control.
func Dial(ctx context.Context, url string, opts Options) (*Client, error) {
	conn, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		return nil, err
	}
	limit := opts.ReadLimit
	if limit == 0 {
		limit = 8 << 20
	}
	conn.SetReadLimit(limit)
	c := &Client{conn: conn, window: opts.Window, nextID: 1, done: make(chan struct{})}
	settings := make(chan string, 1)
	go c.readLoop(settings)
	if opts.Window > 0 {
		if err := c.write(ctx, 0, FlagHEADERS, []byte("nggorpc-window: "+strconv.Itoa(opts.Window))); err != nil {
			_ = conn.CloseNow()
			return nil, err
		}
		select {
		case c.settings = <-settings:
		case <-c.done:
			return nil, fmt.Errorf("connection ended before the settings: %w", c.err)
		case <-ctx.Done():
			_ = conn.CloseNow()
			return nil, fmt.Errorf("no settings: %w", ctx.Err())
		}
	}
	return c, nil
}

// Settings returns the server's settings payload ("" without a hello).
func (c *Client) Settings() string { return c.settings }

// Pings returns how many server PINGs the client has answered.
func (c *Client) Pings() int64 { return c.pings.Load() }

// Done is closed once the connection has ended.
func (c *Client) Done() <-chan struct{} { return c.done }

// Err returns why the connection ended (nil while it is open).
func (c *Client) Err() error {
	select {
	case <-c.done:
		return c.err
	default:
		return nil
	}
}

// CloseStatus returns the WebSocket close code the connection ended with, or
// -1 if it is still open or ended without one.
func (c *Client) CloseStatus() websocket.StatusCode {
	return websocket.CloseStatus(c.Err())
}

// Close closes the connection without a close handshake and waits for the
// read loop to finish.
func (c *Client) Close() {
	_ = c.conn.CloseNow()
	<-c.done
}

func (c *Client) write(ctx context.Context, streamID uint32, flags uint8, payload []byte) error {
	return c.conn.Write(ctx, websocket.MessageBinary, Encode(streamID, flags, payload))
}

// Send writes one raw frame.
func (c *Client) Send(ctx context.Context, streamID uint32, flags uint8, payload []byte) error {
	return c.write(ctx, streamID, flags, payload)
}

func (c *Client) readLoop(settings chan<- string) {
	defer func() {
		// Under mu, so Open either registered its stream before this (and
		// its frames channel is closed here) or sees closed and adds none.
		c.mu.Lock()
		c.closed = true
		c.streams.Range(func(_, v any) bool {
			close(v.(*Stream).frames)
			return true
		})
		c.mu.Unlock()
		close(c.done)
	}()
	for {
		_, b, err := c.conn.Read(context.Background())
		if err != nil {
			c.err = err
			return
		}
		f, err := Decode(b)
		if err != nil {
			c.err = err
			_ = c.conn.CloseNow()
			return
		}
		switch {
		case f.StreamID == 0 && f.Flags&FlagPING != 0:
			c.pings.Add(1)
			_ = c.write(context.Background(), 0, FlagPONG, nil)
		case f.StreamID == 0 && f.Flags&FlagHEADERS != 0:
			select {
			case settings <- string(f.Payload):
			default:
			}
		case f.StreamID != 0:
			v, ok := c.streams.Load(f.StreamID)
			if !ok {
				continue
			}
			s := v.(*Stream)
			if f.Flags&FlagDATA != 0 && c.window > 0 {
				charge := min(len(b), c.window)
				inc := make([]byte, 4)
				binary.BigEndian.PutUint32(inc, uint32(charge)) //nolint:gosec // charge <= window, an int31
				_ = c.write(context.Background(), f.StreamID, FlagWindowUpdate, inc)
			}
			s.frames <- f
		}
	}
}

// Stream is one RPC from the client's side.
type Stream struct {
	ID     uint32
	c      *Client
	frames chan Frame
}

// Open starts an RPC on a new stream: HEADERS with the method path, then the
// request as DATA|EOS when request is non-nil.
func (c *Client) Open(ctx context.Context, path string, request []byte) (*Stream, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, fmt.Errorf("connection ended: %w", c.err)
	}
	s := &Stream{ID: c.nextID, c: c, frames: make(chan Frame, 1<<14)}
	c.streams.Store(s.ID, s)
	c.nextID += 2
	if err := c.write(ctx, s.ID, FlagHEADERS, []byte("path: "+path)); err != nil {
		return nil, err
	}
	if request != nil {
		if err := c.write(ctx, s.ID, FlagDATA|FlagEOS, request); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// Send writes a DATA frame on the stream, with EOS when last is set.
func (s *Stream) Send(ctx context.Context, payload []byte, last bool) error {
	flags := uint8(FlagDATA)
	if last {
		flags |= FlagEOS
	}
	return s.c.write(ctx, s.ID, flags, payload)
}

// Recv returns the stream's next frame. It fails once the connection has
// ended and every frame received before has been returned.
func (s *Stream) Recv(ctx context.Context) (Frame, error) {
	select {
	case f, ok := <-s.frames:
		if !ok {
			return Frame{}, fmt.Errorf("%w: %w", ErrConnectionEnded, s.c.err)
		}
		return f, nil
	case <-ctx.Done():
		return Frame{}, ctx.Err()
	}
}

// ErrConnectionEnded is returned by Recv after the connection has ended.
var ErrConnectionEnded = errors.New("connection ended")

// Result is how an RPC ended, with every response message it carried.
type Result struct {
	Messages [][]byte
	// Status is grpc-status from the trailers, -1 if none arrived.
	Status int
	// Message is grpc-message from the trailers.
	Message string
	// RST is the RST_STREAM code, -1 if the stream was not reset.
	RST int64
}

// Collect reads the stream to its end: TRAILERS, RST_STREAM, the connection
// ending or ctx. onData, when set, sees each response payload as it arrives.
func (s *Stream) Collect(ctx context.Context, onData func([]byte)) (Result, error) {
	r := Result{Status: -1, RST: -1}
	for {
		f, err := s.Recv(ctx)
		if err != nil {
			return r, err
		}
		if f.Flags&FlagDATA != 0 {
			r.Messages = append(r.Messages, f.Payload)
			if onData != nil {
				onData(f.Payload)
			}
		}
		if f.Flags&FlagRSTStream != 0 {
			if len(f.Payload) == 4 {
				r.RST = int64(binary.BigEndian.Uint32(f.Payload))
			} else {
				r.RST = 0
			}
			return r, nil
		}
		if f.Flags&FlagTRAILERS != 0 {
			for line := range strings.SplitSeq(string(f.Payload), "\n") {
				k, v, _ := strings.Cut(line, ":")
				switch strings.TrimSpace(k) {
				case "grpc-status":
					r.Status, _ = strconv.Atoi(strings.TrimSpace(v))
				case "grpc-message":
					r.Message = strings.TrimSpace(v)
				}
			}
			return r, nil
		}
	}
}

// Call runs an RPC with one request message to its end.
func (c *Client) Call(ctx context.Context, path string, request []byte) (Result, error) {
	s, err := c.Open(ctx, path, request)
	if err != nil {
		return Result{Status: -1, RST: -1}, err
	}
	return s.Collect(ctx, nil)
}
