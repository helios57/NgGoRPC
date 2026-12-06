package main

import (
	"crypto/tls"
	"log"
	"os"
	"time"

	"github.com/helios57/NgGoRPC/wsgrpc/v2"
	"github.com/helios57/NgGoRPC/wsgrpc/v2/webtransport"
)

// webTransportConfig is the demo's optional WebTransport endpoint.
//
// Set WEBTRANSPORT_ADDR (UDP listen address, e.g. ":8443") and
// WEBTRANSPORT_URL (the URL browsers dial, e.g. "https://localhost:8443/wt")
// to enable it. The demo uses a self-signed certificate that browsers accept
// by hash; it is valid for 13 days and regenerated on every start. A real
// deployment uses its CA certificate instead and needs no hash.
type webTransportConfig struct {
	addr     string
	url      string
	certHash string
	cert     tls.Certificate
}

func newWebTransportConfig() *webTransportConfig {
	c := &webTransportConfig{addr: os.Getenv("WEBTRANSPORT_ADDR"), url: os.Getenv("WEBTRANSPORT_URL")}
	if c.addr == "" || c.url == "" {
		c.url = ""
		return c
	}
	cert, hash, err := webtransport.SelfSignedCertificate([]string{"localhost", "127.0.0.1", "::1"}, 13*24*time.Hour)
	if err != nil {
		log.Fatalf("[Example Server] WebTransport certificate: %v", err)
	}
	c.cert, c.certHash = cert, hash
	return c
}

// start serves WebTransport for server when it is configured, and returns the
// function that closes its UDP listener and every session (a no-op when
// WebTransport is off).
func (c *webTransportConfig) start(server *wsgrpc.Server) (closeFn func() error) {
	if c.url == "" {
		return func() error { return nil }
	}
	wt := webtransport.NewServer(server, c.addr, "/wt", &tls.Config{Certificates: []tls.Certificate{c.cert}})
	go func() {
		log.Printf("[Example Server] WebTransport on udp %s, advertised as %s", c.addr, c.url)
		if err := wt.ListenAndServe(); err != nil {
			log.Printf("[Example Server] WebTransport stopped: %v", err)
		}
	}()
	return wt.Close
}
