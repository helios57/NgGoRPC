package chaos_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"runtime"
	"runtime/pprof"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	toxiclient "github.com/Shopify/toxiproxy/v2/client"
	"github.com/testcontainers/testcontainers-go"
	tctoxiproxy "github.com/testcontainers/testcontainers-go/modules/toxiproxy"

	"github.com/helios57/NgGoRPC/tests/chaos/frameclient"
	"github.com/helios57/NgGoRPC/wsgrpc/v2"
)

// toxiproxyImage is the Toxiproxy server; keep its version in step with the
// github.com/Shopify/toxiproxy/v2 client in go.mod.
const toxiproxyImage = "ghcr.io/shopify/toxiproxy:2.13.0"

// proxyCount is how many proxies the container is started with. Every test
// takes one from the pool and returns it at cleanup with its toxics removed
// and its connections cut, so no connection or toxic carries over between
// tests and repeated runs (-count) reuse the same proxies.
const proxyCount = 16

// The packages whose goroutines must all be gone after each test.
var watchedPackages = []string{
	"github.com/helios57/NgGoRPC/wsgrpc/v2",
	"github.com/helios57/NgGoRPC/tests/chaos/frameclient",
}

// env is the shared fixture: one host listener that serves every test's
// wsgrpc.Server under its own path, and one Toxiproxy container whose proxies
// all point at that listener. The container reaches the host listener through
// Testcontainers' host port exposure (host.testcontainers.internal, an SSH
// tunnel), which works the same on a Linux workstation and on GitHub Actions
// without depending on the Docker bridge being reachable from the host.
type env struct {
	ctr     *tctoxiproxy.Container
	toxi    *toxiclient.Client
	httpSrv *http.Server
	mu      sync.Mutex
	servers map[string]*wsgrpc.Server
	free    []int // indexes of the proxies no test holds
	err     error
}

var (
	shared     env
	sharedOnce sync.Once
)

func TestMain(m *testing.M) {
	code := m.Run()
	shared.teardown()
	os.Exit(code)
}

// requireDocker skips the test when no Docker provider is reachable, except in
// CI (the CI variable is set), where the suite must run.
func requireDocker(t *testing.T) {
	t.Helper()
	err := func() (err error) {
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("panic: %v", r)
			}
		}()
		p, err := testcontainers.ProviderDefault.GetProvider()
		if err != nil {
			return err
		}
		defer func() { _ = p.Close() }()
		return p.Health(context.Background())
	}()
	if err == nil {
		return
	}
	if os.Getenv("CI") != "" {
		t.Fatalf("Docker is required in CI: %v", err)
	}
	t.Skipf("Docker is not available: %v", err)
}

func setup(t *testing.T) *env {
	t.Helper()
	requireDocker(t)
	sharedOnce.Do(shared.start)
	if shared.err != nil {
		t.Fatalf("chaos environment: %v", shared.err)
	}
	return &shared
}

func (e *env) start() {
	e.servers = make(map[string]*wsgrpc.Server)
	for i := range proxyCount {
		e.free = append(e.free, i)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		e.err = err
		return
	}
	e.httpSrv = &http.Server{
		Handler:           http.HandlerFunc(e.route),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() { _ = e.httpSrv.Serve(ln) }()
	port := ln.Addr().(*net.TCPAddr).Port

	upstream := net.JoinHostPort(testcontainers.HostInternal, strconv.Itoa(port))
	opts := []testcontainers.ContainerCustomizer{testcontainers.WithHostPortAccess(port)}
	for i := range proxyCount {
		opts = append(opts, tctoxiproxy.WithProxy("p"+strconv.Itoa(i), upstream))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	e.ctr, err = tctoxiproxy.Run(ctx, toxiproxyImage, opts...)
	if err != nil {
		e.err = err
		return
	}
	uri, err := e.ctr.URI(ctx)
	if err != nil {
		e.err = err
		return
	}
	e.toxi = toxiclient.NewClient(uri)
}

func (e *env) teardown() {
	if e.ctr != nil {
		_ = testcontainers.TerminateContainer(e.ctr)
	}
	if e.httpSrv != nil {
		_ = e.httpSrv.Close()
	}
}

func (e *env) route(w http.ResponseWriter, r *http.Request) {
	e.mu.Lock()
	srv := e.servers[r.URL.Path]
	e.mu.Unlock()
	if srv == nil {
		http.NotFound(w, r)
		return
	}
	srv.HandleWebSocket(w, r)
}

// target is one test's server behind one Toxiproxy proxy.
type target struct {
	t     *testing.T
	srv   *wsgrpc.Server
	proxy *toxiclient.Proxy
	url   string // ws:// URL through the proxy
}

// newTarget starts a wsgrpc.Server with opt, serving svc, reachable through a
// proxy of its own. Cleanup shuts the server down, returns the proxy to the
// pool and then checks that no goroutine leaked.
func newTarget(t *testing.T, opt wsgrpc.ServerOption, svc *probe) *target {
	t.Helper()
	e := setup(t)
	opt.InsecureSkipVerify = true
	srv := wsgrpc.NewServer(opt)
	srv.RegisterService(svc.desc(), nil)

	e.mu.Lock()
	if len(e.free) == 0 {
		e.mu.Unlock()
		t.Fatalf("all %d proxies are in use: raise proxyCount", proxyCount)
	}
	i := e.free[0]
	e.free = e.free[1:]
	path := "/" + strings.ReplaceAll(t.Name(), "/", "_")
	e.servers[path] = srv
	e.mu.Unlock()

	proxy, err := e.toxi.Proxy("p" + strconv.Itoa(i))
	if err != nil {
		e.release(i)
		t.Fatal(err)
	}
	host, port, err := e.ctr.ProxiedEndpoint(8666 + i)
	if err != nil {
		t.Fatal(err)
	}
	tg := &target{t: t, srv: srv, proxy: proxy, url: "ws://" + net.JoinHostPort(host, port) + path}

	t.Cleanup(func() {
		// Toxics that hold data back would make the shutdown wait; disabling
		// the proxy also cuts whatever connection is left.
		_ = proxy.Disable()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		e.mu.Lock()
		delete(e.servers, path)
		e.mu.Unlock()
		if err := resetProxy(proxy); err != nil {
			t.Errorf("reset proxy p%d: %v", i, err)
		} else {
			e.release(i)
		}
		if !t.Failed() {
			verifyNoLeaks(t)
		}
	})
	return tg
}

// release returns proxy i to the pool.
func (e *env) release(i int) {
	e.mu.Lock()
	e.free = append(e.free, i)
	e.mu.Unlock()
}

// resetProxy removes every toxic and re-enables the proxy, for the next test.
func resetProxy(p *toxiclient.Proxy) error {
	toxics, err := p.Toxics()
	if err != nil {
		return err
	}
	for _, tx := range toxics {
		if err := p.RemoveToxic(tx.Name); err != nil {
			return err
		}
	}
	return p.Enable()
}

// dial connects a frame-level client through the proxy.
func (tg *target) dial(opts frameclient.Options) *frameclient.Client {
	tg.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	c, err := frameclient.Dial(ctx, tg.url, opts)
	if err != nil {
		tg.t.Fatalf("dial %s: %v", tg.url, err)
	}
	tg.t.Cleanup(c.Close)
	return c
}

// toxic adds a toxic to the proxy (stream "upstream" is client to server,
// "downstream" server to client).
func (tg *target) toxic(name, typ, stream string, attrs toxiclient.Attributes) {
	tg.t.Helper()
	if _, err := tg.proxy.AddToxic(name, typ, stream, 1, attrs); err != nil {
		tg.t.Fatalf("add %s toxic %s: %v", stream, typ, err)
	}
}

// eventually polls cond every 10 ms until it holds or within has passed, and
// returns how long it took.
func eventually(t *testing.T, within time.Duration, what string, cond func() bool) time.Duration {
	t.Helper()
	start := time.Now()
	for !cond() {
		if time.Since(start) > within {
			t.Fatalf("%s: not reached within %v", what, within)
		}
		time.Sleep(10 * time.Millisecond)
	}
	return time.Since(start)
}

// gaugesDrain waits until the server has no connection and no stream left.
func (tg *target) gaugesDrain(within time.Duration) time.Duration {
	tg.t.Helper()
	d := eventually(tg.t, within, "ActiveConnections and ActiveStreams back to 0", func() bool {
		s := tg.srv.Stats()
		return s.ActiveConnections == 0 && s.ActiveStreams == 0
	})
	return d
}

// --- Goroutine leak check ---------------------------------------------------
//
// The library's own leakcheck package is internal to its module, so this is
// the same check for this module: the goroutineleak profile (goroutines
// blocked forever on something nothing can reach any more), restricted to
// stacks that run NgGoRPC code because Testcontainers keeps goroutines of its
// own, plus a stack scan for goroutines still running wsgrpc or frameclient
// code once everything should have ended.

const leakSettle = 5 * time.Second

func verifyNoLeaks(t *testing.T) {
	t.Helper()
	var errs []error
	if r := leakedProfile(); r != "" {
		errs = append(errs, fmt.Errorf("goroutineleak profile reports leaked goroutines:\n%s", r))
	}
	if r := stillRunning(leakSettle); r != "" {
		errs = append(errs, fmt.Errorf("goroutines still running NgGoRPC code after %v:\n%s", leakSettle, r))
	}
	if err := errors.Join(errs...); err != nil {
		t.Fatal(err)
	}
}

func leakedProfile() string {
	p := pprof.Lookup("goroutineleak")
	if p == nil {
		return "the goroutineleak profile is not available in this Go toolchain"
	}
	var buf bytes.Buffer
	if err := p.WriteTo(&buf, 1); err != nil {
		return "goroutineleak profile: " + err.Error()
	}
	var ours []string
	for rec := range strings.SplitSeq(buf.String(), "\n\n") {
		if strings.Contains(rec, "NgGoRPC") {
			ours = append(ours, rec)
		}
	}
	return strings.Join(ours, "\n\n")
}

func stillRunning(settle time.Duration) string {
	deadline := time.Now().Add(settle)
	for {
		stacks := matchingStacks()
		if stacks == "" || time.Now().After(deadline) {
			return stacks
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func matchingStacks() string {
	buf := make([]byte, 1<<20)
	for {
		n := runtime.Stack(buf, true)
		if n < len(buf) {
			buf = buf[:n]
			break
		}
		buf = make([]byte, 2*len(buf))
	}
	var out []string
	// The first dump is the calling goroutine's own.
	for _, g := range strings.Split(string(buf), "\n\n")[1:] {
		if runsWatchedCode(g) {
			out = append(out, g)
		}
	}
	return strings.Join(out, "\n\n")
}

// runsWatchedCode reports whether goroutine dump g has a frame of a watched
// package in a non-test file.
func runsWatchedCode(g string) bool {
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
		for _, pkg := range watchedPackages {
			if rest, ok := strings.CutPrefix(fn, pkg+"."); ok && !strings.Contains(rest, "/") {
				return true
			}
		}
	}
	return false
}

// --- Test service -----------------------------------------------------------

// probe records what the handlers saw, for assertions on the server side.
type probe struct {
	cancelled   atomic.Int64 // handlers that ended because their context was cancelled
	floodSent   atomic.Int64 // payload bytes Flood's SendMsg accepted
	floodErr    chan error   // Flood's terminal SendMsg error
	handlersRun atomic.Int64
}

func newProbe() *probe { return &probe{floodErr: make(chan error, 4)} }
