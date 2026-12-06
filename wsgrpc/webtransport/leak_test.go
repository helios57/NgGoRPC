package webtransport

import (
	"testing"

	"github.com/helios57/NgGoRPC/wsgrpc/v2/internal/leakcheck"
)

// TestMain fails the run if a test leaves goroutines of this package or of
// the server behind (see internal/leakcheck).
func TestMain(m *testing.M) {
	leakcheck.Main(m,
		"github.com/helios57/NgGoRPC/wsgrpc/v2",
		"github.com/helios57/NgGoRPC/wsgrpc/v2/webtransport")
}
