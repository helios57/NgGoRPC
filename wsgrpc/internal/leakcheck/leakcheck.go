// Package leakcheck fails tests that leave goroutines behind.
//
// It combines two checks:
//
//   - The goroutineleak profile (runtime/pprof, Go 1.26+). Writing it runs a
//     garbage collection that marks every goroutine blocked on a channel,
//     mutex or other concurrency primitive that no live goroutine can reach
//     any more: such a goroutine can never be woken, so it is leaked for
//     certain. The check has no false positives and needs no waiting, but it
//     cannot see a goroutine blocked on something that is still reachable
//     (a live connection, a global) or on network I/O.
//   - A stack scan for goroutines still running code of the packages under
//     test (non-test files only; a handler written in a test file still
//     shows the server frames that called it). It catches what the profile
//     cannot — a read loop still parked on a socket, a handler waiting on a
//     context nobody cancels — at the cost of polling while connections
//     finish tearing down.
//
// The profile is built into Go 1.27 (no GOEXPERIMENT needed); with a
// toolchain that lacks it, Leaked reports that as a failure rather than
// passing silently.
package leakcheck

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"runtime"
	"runtime/pprof"
	"strings"
	"testing"
	"time"
)

// Settle is how long Running waits for goroutines that are still winding down.
const Settle = 5 * time.Second

// Leaked returns the goroutineleak profile's report, or "" when it found no
// leaked goroutine.
func Leaked() string {
	p := pprof.Lookup("goroutineleak")
	if p == nil {
		return "the goroutineleak profile is not available in this Go toolchain"
	}
	var buf bytes.Buffer
	// Writing the profile is what runs the leak-detecting GC cycle; Count
	// reports what that cycle found.
	if err := p.WriteTo(&buf, 1); err != nil {
		return "goroutineleak profile: " + err.Error()
	}
	if p.Count() == 0 {
		return ""
	}
	return buf.String()
}

// Running polls for up to settle until no goroutine runs code from a non-test
// file of one of the packages pkgs (import paths, e.g.
// "github.com/helios57/NgGoRPC/wsgrpc/v2"; subpackages do not match), and
// returns the stacks of the ones still running after that ("" if none).
func Running(settle time.Duration, pkgs ...string) string {
	deadline := time.Now().Add(settle)
	for {
		stacks := matching(pkgs)
		if stacks == "" || time.Now().After(deadline) {
			return stacks
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func matching(pkgs []string) string {
	buf := make([]byte, 1<<20)
	for {
		n := runtime.Stack(buf, true)
		if n < len(buf) {
			buf = buf[:n]
			break
		}
		buf = make([]byte, 2*len(buf))
	}
	// The first dump is always the calling goroutine's own.
	var out []string
	for _, g := range strings.Split(string(buf), "\n\n")[1:] {
		if runsPackageCode(g, pkgs) {
			out = append(out, g)
		}
	}
	return strings.Join(out, "\n\n")
}

// runsPackageCode reports whether goroutine dump g has a frame of one of pkgs
// in a non-test file. A frame is a function line followed by a tab-indented
// "file:line" line.
func runsPackageCode(g string, pkgs []string) bool {
	lines := strings.Split(g, "\n")
	for i := 1; i+1 < len(lines); i++ {
		fn, file := lines[i], strings.TrimSpace(lines[i+1])
		if strings.HasPrefix(fn, "\t") || !strings.HasPrefix(lines[i+1], "\t") {
			continue
		}
		file, _, _ = strings.Cut(file, ":")
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		for _, pkg := range pkgs {
			if rest, ok := strings.CutPrefix(fn, pkg+"."); ok && !strings.Contains(rest, "/") {
				return true
			}
		}
	}
	return false
}

// Check runs both checks and returns an error describing any leak.
func Check(pkgs ...string) error {
	var errs []error
	if r := Leaked(); r != "" {
		errs = append(errs, fmt.Errorf("goroutineleak profile reports leaked goroutines:\n%s", r))
	}
	if r := Running(Settle, pkgs...); r != "" {
		errs = append(errs, fmt.Errorf("goroutines still running package code after %v:\n%s", Settle, r))
	}
	return errors.Join(errs...)
}

// VerifyNone fails t if the checks find a leak. Call it at the end of a test
// whose goroutines must all be gone by then.
func VerifyNone(t testing.TB, pkgs ...string) {
	t.Helper()
	if err := Check(pkgs...); err != nil {
		t.Fatal(err)
	}
}

// Main runs the tests and then the checks over the whole suite, failing the
// run if anything leaked. Use it as the body of TestMain.
func Main(m *testing.M, pkgs ...string) {
	code := m.Run()
	if code == 0 {
		if err := Check(pkgs...); err != nil {
			fmt.Fprintln(os.Stderr, "leakcheck:", err)
			code = 1
		}
	}
	os.Exit(code)
}
