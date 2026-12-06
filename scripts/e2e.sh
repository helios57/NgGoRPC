#!/usr/bin/env bash
# Runs the Playwright E2E suite against the docker compose stack, with coverage.
#
#   scripts/e2e.sh [playwright test args...]
#
# Builds coverage-enabled images (COVERAGE=1), runs Playwright inside the
# official image (version pinned to e2e-tests' @playwright/test), then stops the
# backend gracefully so it writes its Go coverage counters, and copies them out.
# Outputs:
#   coverage/go/e2e/              Go coverage data of the example server
#   e2e-tests/coverage/e2e/       client library coverage (monocart)
# Exit status is Playwright's. The compose containers have fixed names, so only
# one run can be active per Docker host.
set -uo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root" || exit 1

PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.65.2-noble
export COVERAGE=1

docker compose build && docker compose up -d || exit 1
if ! timeout 90 bash -c 'until curl -sf http://localhost:8352 >/dev/null; do sleep 2; done'; then
  echo "frontend did not come up on :8352" >&2
  docker compose logs
  docker compose down
  exit 1
fi
sleep 3

DOCKER_GID=$(stat -c '%g' /var/run/docker.sock)
# --network host  reach the compose-published ports (frontend :8352, backend :8080)
# --ipc=host      recommended for Chromium in Docker
# docker socket + CLI: the network-resilience specs `docker stop/start` the backend
docker run --rm --network host --ipc=host \
  -u "$(id -u):$(id -g)" --group-add "$DOCKER_GID" \
  -e HOME=/work -e CI="${CI:-true}" -e COVERAGE=1 -e BASE_URL=http://localhost:8352 \
  -v "$root/e2e-tests":/work -w /work \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /usr/bin/docker:/usr/bin/docker:ro \
  "$PLAYWRIGHT_IMAGE" \
  sh -c 'npm ci && npx playwright test "$@"' sh "$@"
rc=$?

# SIGTERM -> graceful shutdown -> the instrumented server writes its counters.
docker compose stop
rm -rf coverage/go/e2e
mkdir -p coverage/go/e2e
if ! docker cp nggorpc-backend:/coverage/. coverage/go/e2e/ || [ -z "$(ls coverage/go/e2e)" ]; then
  echo "no Go coverage data from the backend" >&2
  [ "$rc" -eq 0 ] && rc=1
fi
if [ "$rc" -ne 0 ]; then
  docker compose logs backend | tail -50
fi
docker compose down
exit "$rc"
