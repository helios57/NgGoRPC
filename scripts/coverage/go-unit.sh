#!/usr/bin/env bash
# Runs the wsgrpc unit tests with the race detector and writes Go coverage data
# (the binary format go tool covdata reads) to <covdata-dir>.
#
#   scripts/coverage/go-unit.sh <covdata-dir> [extra go test flags...]
#
# Coverage is measured over all wsgrpc packages from every test binary
# (-coverpkg), the same package set the E2E server build instruments, so the two
# merge. The generated protobuf package is neither tested nor measured.
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 <covdata-dir> [go test flags...]" >&2
  exit 2
fi
mkdir -p "$1"
dir=$(cd "$1" && pwd)
shift

cd "$(dirname "$0")/../../wsgrpc"
export GOWORK=off
# shellcheck disable=SC2046  # word splitting of the package list is intended
go test -race -covermode=atomic -coverpkg=./,./webtransport "$@" \
  $(go list ./... | grep -v '/generated') \
  -args -test.gocoverdir="$dir"
