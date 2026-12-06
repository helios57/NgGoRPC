package leakcheck

import (
	"runtime/pprof"
	"strings"
	"testing"
	"time"
)

// leakedHere counts the goroutines earlier runs of the test below leaked on
// purpose; they stay leaked for the life of the process (go test -count=N).
var leakedHere int

// leakCount runs the leak-detecting GC cycle and returns how many goroutines
// it found, with the profile text.
func leakCount() (int, string) {
	r := Leaked()
	return pprof.Lookup("goroutineleak").Count(), r
}

// The profile must see a goroutine blocked on a channel nothing can reach.
func TestLeakedFindsAnUnreachableBlockedGoroutine(t *testing.T) {
	if n, r := leakCount(); n != leakedHere {
		t.Fatalf("leak before the test (%d goroutines, %d from earlier runs of it): %s", n, leakedHere, r)
	}
	func() {
		ch := make(chan struct{})
		go func() { <-ch }() // nobody else holds ch: leaked by construction
	}()
	leakedHere++
	// Wait until it has blocked: until then the profile cannot report it.
	n, r := leakCount()
	for deadline := time.Now().Add(5 * time.Second); n != leakedHere && time.Now().Before(deadline); n, r = leakCount() {
		time.Sleep(5 * time.Millisecond)
	}
	if n != leakedHere || !strings.Contains(r, "TestLeakedFindsAnUnreachableBlockedGoroutine") {
		t.Fatalf("profile did not report the leaked goroutine (%d of %d): %q", n, leakedHere, r)
	}
	if err := Check(); err == nil {
		t.Fatal("Check passed with a leaked goroutine")
	}
}

func TestRunsPackageCode(t *testing.T) {
	const pkg = "example.com/m/v2"
	dump := func(fn, file string) string {
		return "goroutine 7 [select]:\n" + fn + "(0xc000)\n\t" + file + ":12 +0x1f\n" +
			"created by example.com/m/v2.(*Server).Serve in goroutine 1\n\t/src/m/server.go:9 +0x2"
	}
	for _, tc := range []struct {
		fn, file string
		want     bool
	}{
		{"example.com/m/v2.(*conn).readLoop", "/src/m/server.go", true},
		{"example.com/m/v2.TestX.func1", "/src/m/server_test.go", false}, // test code
		{"example.com/m/v2/sub.run", "/src/m/sub/run.go", false},         // subpackage
		{"example.com/other.run", "/src/other/run.go", false},
	} {
		if got := runsPackageCode(dump(tc.fn, tc.file), []string{pkg}); got != tc.want {
			t.Errorf("%s in %s: %v, want %v", tc.fn, tc.file, got, tc.want)
		}
	}
	if got := Running(0, "github.com/helios57/NgGoRPC/wsgrpc/v2/internal/leakcheck"); got != "" {
		t.Fatalf("Running found its own goroutine: %s", got)
	}
}
