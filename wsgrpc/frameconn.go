package wsgrpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/coder/websocket"
)

// FrameConn is the message transport under one NgGoRPC connection: something
// that carries whole NgGoRPC frames in order, in both directions.
//
// The server ships two implementations: a WebSocket (one frame per binary
// message, used by HandleWebSocket) and one bidirectional WebTransport stream
// (frames back to back, see the wsgrpc/webtransport package). Everything above
// this interface — streams, flow control, keep-alive, revocation — is shared.
//
// Implementations must allow one concurrent reader and one concurrent writer;
// Close may be called concurrently with both.
type FrameConn interface {
	// ReadFrame returns the next complete frame (header included), and
	// io.EOF when the peer closed the connection normally.
	ReadFrame(ctx context.Context) ([]byte, error)
	// WriteFrame writes one complete frame. A blocked write must return once
	// Close is called; it may also return when ctx is done.
	WriteFrame(ctx context.Context, frame []byte) error
	// Close ends the connection with a WebSocket-style close code and a
	// reason the client can see. It must make a blocked ReadFrame return.
	Close(code websocket.StatusCode, reason string) error
}

// wsFrameConn adapts a WebSocket: one NgGoRPC frame per binary message.
type wsFrameConn struct {
	conn *websocket.Conn
}

// errNonBinaryMessage is returned for text messages, which carry no frame.
var errNonBinaryMessage = errors.New("non-binary WebSocket message")

func (w wsFrameConn) ReadFrame(ctx context.Context) ([]byte, error) {
	typ, data, err := w.conn.Read(ctx)
	if err != nil {
		if errors.Is(err, websocket.ErrMessageTooBig) {
			// Over the read limit: the library has closed with 1009.
			return nil, fmt.Errorf("%w: %w", errFrameTooLarge, err)
		}
		switch websocket.CloseStatus(err) {
		case websocket.StatusNormalClosure, websocket.StatusGoingAway:
			return nil, io.EOF // the client hung up
		}
		return nil, err
	}
	if typ != websocket.MessageBinary {
		return nil, errNonBinaryMessage
	}
	return data, nil
}

func (w wsFrameConn) WriteFrame(ctx context.Context, frame []byte) error {
	return w.conn.Write(ctx, websocket.MessageBinary, frame)
}

func (w wsFrameConn) Close(code websocket.StatusCode, reason string) error {
	return w.conn.Close(code, reason)
}

// StreamFrameConn carries frames back to back over an ordered byte stream,
// such as a WebTransport bidirectional stream. Each frame is self-delimiting
// (its 9-byte header holds the payload length), so no extra framing is
// needed. closeFn ends the underlying session with a close code and reason.
type StreamFrameConn struct {
	r          *bufio.Reader
	w          io.Writer
	closeFn    func(code websocket.StatusCode, reason string) error
	maxPayload uint32
	header     [frameHeaderSize]byte
}

// frameHeaderSize is the fixed NgGoRPC frame header: flags, stream ID, length.
const frameHeaderSize = 9

// NewStreamFrameConn wraps rw. Frames whose payload exceeds maxPayload are
// refused by ReadFrame before anything is allocated for them.
func NewStreamFrameConn(rw io.ReadWriter, maxPayload uint32, closeFn func(code websocket.StatusCode, reason string) error) *StreamFrameConn {
	return &StreamFrameConn{r: bufio.NewReader(rw), w: rw, closeFn: closeFn, maxPayload: maxPayload}
}

// errFrameTooLarge reports a frame whose payload exceeds the limit. When it
// comes with the frame's header, the frame was skipped and only its stream is
// refused (RST_STREAM FRAME_SIZE_ERROR); without one, the connection ends.
var errFrameTooLarge = errors.New("frame payload exceeds the maximum size")

// oversizeSlack is how far past the payload limit a frame may go and still
// be skipped rather than end the connection — the same margin the WebSocket
// read limit leaves.
const oversizeSlack = 1024

// ReadFrame reads one frame. ctx is not consulted: Close ends a blocked read.
func (c *StreamFrameConn) ReadFrame(_ context.Context) ([]byte, error) {
	if _, err := io.ReadFull(c.r, c.header[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(c.header[5:9])
	if n > c.maxPayload {
		if n-c.maxPayload > oversizeSlack {
			return nil, errFrameTooLarge
		}
		if _, err := io.CopyN(io.Discard, c.r, int64(n)); err != nil {
			return nil, io.ErrUnexpectedEOF
		}
		return append([]byte(nil), c.header[:]...), errFrameTooLarge
	}
	if n <= eagerAlloc {
		frame := make([]byte, frameHeaderSize+int(n))
		copy(frame, c.header[:])
		if _, err := io.ReadFull(c.r, frame[frameHeaderSize:]); err != nil {
			return nil, err
		}
		return frame, nil
	}
	// A large length field is only a claim: grow the buffer as the payload
	// actually arrives, so a peer cannot pin MaxPayloadSize by sending a header.
	buf := bytes.NewBuffer(make([]byte, 0, frameHeaderSize+eagerAlloc))
	buf.Write(c.header[:])
	if _, err := io.CopyN(buf, c.r, int64(n)); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	return buf.Bytes(), nil
}

// eagerAlloc is the largest payload ReadFrame allocates in full up front.
const eagerAlloc = 64 << 10

// SetMaxPayload changes the payload limit for subsequent ReadFrame calls, for
// example to read a small opening frame under a tighter limit than the RPCs.
func (c *StreamFrameConn) SetMaxPayload(n uint32) { c.maxPayload = n }

// WriteFrame writes one frame. The caller serialises writes (one writer
// goroutine per connection); deadlines come from the underlying stream.
func (c *StreamFrameConn) WriteFrame(ctx context.Context, frame []byte) error {
	if dl, ok := ctx.Deadline(); ok {
		if d, ok := c.w.(interface{ SetWriteDeadline(time.Time) error }); ok {
			_ = d.SetWriteDeadline(dl)
		}
	}
	_, err := c.w.Write(frame)
	return err
}

// Close ends the session with code and reason.
func (c *StreamFrameConn) Close(code websocket.StatusCode, reason string) error {
	return c.closeFn(code, reason)
}
