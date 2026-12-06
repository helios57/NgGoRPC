module github.com/nggorpc/example/server

go 1.27.0

require (
	github.com/coder/websocket v1.8.15
	github.com/helios57/NgGoRPC/wsgrpc/v2 v2.0.0
	google.golang.org/grpc v1.85.0
)

replace github.com/helios57/NgGoRPC/wsgrpc/v2 => ../../wsgrpc

require (
	github.com/dunglas/httpsfv v1.1.2 // indirect
	github.com/quic-go/qpack v0.6.0 // indirect
	github.com/quic-go/quic-go v0.66.0 // indirect
	github.com/quic-go/webtransport-go v0.14.0 // indirect
	golang.org/x/crypto v0.60.0 // indirect
	golang.org/x/net v0.63.0 // indirect
	golang.org/x/sync v0.25.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
	golang.org/x/text v0.44.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20261202194610-22e8acf14972 // indirect
	google.golang.org/protobuf v1.36.12 // indirect
)
