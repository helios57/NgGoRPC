#!/usr/bin/env bash
# Merges Go coverage data directories (GOCOVERDIR / -test.gocoverdir output),
# prints per-file statement coverage and the total, and enforces a minimum.
#
#   scripts/coverage/go-report.sh <min-percent> <out-dir> <covdata-dir>...
#
# Writes <out-dir>/covdata (merged binary data) and <out-dir>/coverage.out
# (text profile, wsgrpc packages only; the format Codecov and
# `go tool cover` read). Needs Go on PATH; runs from any directory.
set -euo pipefail

if [ $# -lt 3 ]; then
  echo "usage: $0 <min-percent> <out-dir> <covdata-dir>..." >&2
  exit 2
fi
min=$1 out=$2
shift 2

# The packages the gate is about. example/server is instrumented too (it has
# to be, see example/Dockerfile) but is not part of the library.
mod=github.com/helios57/NgGoRPC/wsgrpc/v2
pkgs="$mod,$mod/webtransport"

inputs=$(IFS=,; echo "$*")
rm -rf "$out/covdata"
mkdir -p "$out/covdata"
GOWORK=off go tool covdata merge -i="$inputs" -o="$out/covdata" -pkg="$pkgs"
GOWORK=off go tool covdata textfmt -i="$out/covdata" -o="$out/coverage.out" -pkg="$pkgs"

# Per-file table, lowest first, then the total. Blocks that occur in several
# runs (one test binary per package, plus the server) count once, covered if
# any run hit them.
summary=$(awk -F'[: ,]' 'NR > 1 {
    key = $1 ":" $2 "," $3
    stmts[key] = $4
    if ($5 > 0) hit[key] = 1
    file[key] = $1
  }
  END {
    for (k in stmts) {
      tot[file[k]] += stmts[k]; all += stmts[k]
      if (k in hit) { cov[file[k]] += stmts[k]; covered += stmts[k] }
    }
    for (f in tot) printf "%7.1f%%  %5d  %s\n", 100 * cov[f] / tot[f], tot[f] - cov[f], f
    printf "TOTAL %.1f\n", 100 * covered / all
  }' "$out/coverage.out")
echo "Go statement coverage per file (uncovered statements):"
grep -v '^TOTAL ' <<<"$summary" | sort -n
total=$(awk '/^TOTAL / { print $2 }' <<<"$summary")

echo "Total Go statement coverage: ${total}% (gate: ${min}%)"
if awk -v t="$total" -v m="$min" 'BEGIN { exit !(t < m) }'; then
  echo "::error::Go coverage ${total}% is below the ${min}% gate"
  exit 1
fi
