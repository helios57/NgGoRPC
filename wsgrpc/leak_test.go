package wsgrpc

import (
	"testing"

	"github.com/helios57/NgGoRPC/wsgrpc/v2/internal/leakcheck"
)

// thisPackage is the import path the stack scan looks for.
const thisPackage = "github.com/helios57/NgGoRPC/wsgrpc/v2"

// TestMain fails the run if, after every test, a goroutine leaked (the
// goroutineleak profile) or is still running server code (stack scan).
func TestMain(m *testing.M) {
	leakcheck.Main(m, thisPackage)
}

// verifyNoLeaks fails t if a goroutine leaked or server code is still running.
// Connection-lifecycle tests call it once their connections are closed.
func verifyNoLeaks(t *testing.T) {
	t.Helper()
	leakcheck.VerifyNone(t, thisPackage)
}
