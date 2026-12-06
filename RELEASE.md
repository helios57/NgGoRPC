# Release Procedure

This document outlines the process for creating and publishing releases of NgGoRPC.

## Prerequisites

- Write access to the repository
- npm account with publish permissions (for npm releases)
- GitHub repository access for creating releases

## Release Steps

### 1. Prepare the Release

1. **Ensure CI is green on the release commit.** The `CI` workflow runs the Go unit tests, the
   client unit tests, the E2E suite and the network chaos suite, and enforces the coverage gates
   (`*_COVERAGE_MIN_*` in `.github/workflows/ci.yml`). To run the same locally (see
   [docs/TESTING.md](docs/TESTING.md)):
   ```bash
   scripts/coverage/go-unit.sh coverage/go/unit                                  # Go unit tests
   (cd frontend && npm run test:coverage)                                        # client unit tests
   scripts/e2e.sh                                                                # E2E (Docker)
   (cd tests/chaos && GOWORK=off go test -race -count=1 ./...)                   # chaos (Docker)
   scripts/coverage/go-report.sh <GO_COVERAGE_MIN_MERGED> coverage/go/merged coverage/go/unit coverage/go/e2e
   node e2e-tests/scripts/merge-coverage.mjs --min-lines <TS_COVERAGE_MIN_MERGED>
   ```
   Take the two thresholds from the `env` block of `ci.yml`.

2. **Update documentation**
   - Review README.md, the client README and SECURITY.md for API changes
   - Move the `CHANGELOG.md` entry from *unreleased* to the version and date (breaking changes
     first, with migration notes); bump the protocol version in `PROTOCOL.md` if the wire format
     changed

### 2. Version Bump

1. **Angular package version**: set `version` in `frontend/projects/client/package.json`. CI
   publishes with the version taken from the tag, so keep the two equal.

2. **Go module version**
   - Go takes the version from the tag (step 3). A new major version also changes the module
     path suffix in `wsgrpc/go.mod` (`…/wsgrpc/v2` → `…/wsgrpc/v3`) and every import of it.

3. **Commit version changes**
   ```bash
   git add frontend/projects/client/package.json CHANGELOG.md
   git commit -m "chore: release vX.Y.Z"
   git push origin main
   ```

### 3. Create Git Tag

1. **Tag the release** — two tags on the same commit:
   ```bash
   git tag -a vX.Y.Z -m "Release version X.Y.Z"               # npm (CI publishes on it)
   git tag -a wsgrpc/vX.Y.Z -m "wsgrpc version X.Y.Z"         # Go module in wsgrpc/
   git push origin vX.Y.Z wsgrpc/vX.Y.Z
   ```
   Go resolves a module in a subdirectory only through tags prefixed with that directory.

2. **Tag format**
   - Use semantic versioning: `vMAJOR.MINOR.PATCH`
   - `vMAJOR`: Breaking changes
   - `vMINOR`: New features (backward compatible)
   - `vPATCH`: Bug fixes (backward compatible)

### 4. Publish to npm (automatic)

On a `vX.Y.Z` tag the `Publish to NPM` job runs after `E2E Tests & Coverage` and
`Go - Network Chaos` pass. It takes the library built by `Angular - Build & Test`
(`frontend/dist/client`), sets its version from the tag and runs
`npm publish --provenance --access public` (npm trusted publishing over OIDC).

Publishing by hand is the exception, for example when CI is unavailable:

```bash
cd frontend
npm run build:lib
cd dist/client
npm publish --access public
```

### 5. Go module

Nothing to build or upload: Go fetches the source through the `wsgrpc/vX.Y.Z` tag. Check that
`go get github.com/helios57/NgGoRPC/wsgrpc/v2@vX.Y.Z` resolves.

### 6. Create GitHub Release

1. **Navigate to GitHub Releases**
   - Go to: `https://github.com/helios57/NgGoRPC/releases`
   - Click "Draft a new release"

2. **Fill in release details**
   - **Tag**: Select the tag you created (vX.Y.Z)
   - **Release title**: `NgGoRPC vX.Y.Z`
   - **Description**: Include:
     - Summary of changes
     - New features
     - Bug fixes
     - Breaking changes (if any)
     - Migration guide (if needed)

3. **Attach artifacts (optional)**
   - Upload `frontend/dist/client/` as a zip if not publishing to npm

4. **Publish release**
   - Click "Publish release"

### 7. Announce the Release

1. **Update documentation sites** (if applicable)
2. **Notify users** through appropriate channels
3. **Update any example repositories** that depend on NgGoRPC

## Version Strategy

### Major Version (X.0.0)
- Breaking API changes
- Major protocol changes
- Removal of deprecated features

### Minor Version (0.X.0)
- New features (backward compatible)
- New configuration options
- Performance improvements
- New DI providers or helpers

### Patch Version (0.0.X)
- Bug fixes
- Documentation updates
- Minor performance improvements
- Security patches

## Rollback Procedure

If a release needs to be rolled back:

1. **Delete the problematic tag**
   ```bash
   git tag -d vX.Y.Z
   git push origin :refs/tags/vX.Y.Z
   ```

2. **Unpublish from npm** (if applicable)
   ```bash
   npm unpublish nggorpc@X.Y.Z
   ```
   The published name is `nggorpc` (see `frontend/projects/client/package.json`).
   Note: npm unpublish has time restrictions (72 hours after publishing)

3. **Mark GitHub release as pre-release or delete it**

4. **Investigate and fix the issue**

5. **Create a new patch release with the fix**

## CI/CD Integration

`.github/workflows/ci.yml` runs on pushes and pull requests to `main` and `develop` and on tags. The
jobs are `Go - Build & Test`, `Go - Network Chaos`, `Angular - Build & Test`,
`E2E Tests & Coverage` and, on tags only, `Publish to NPM`. GitHub releases are created by hand
(step 6).

## Checklist

Before releasing, ensure:

- [ ] CI green: unit, E2E and chaos suites
- [ ] Coverage gates in `ci.yml` pass
- [ ] Documentation is up to date
- [ ] Version bumped in `frontend/projects/client/package.json`, `CHANGELOG.md` entry dated
- [ ] Tags `vX.Y.Z` and `wsgrpc/vX.Y.Z` pushed
- [ ] Release notes written
- [ ] Artifacts built and verified
- [ ] Release published on GitHub
- [ ] npm package published by CI
- [ ] Team notified

## Support Policy

See [SECURITY.md](SECURITY.md#supported-versions): only the latest major version (2.x) is supported.

## Questions or Issues?

For questions about the release process, contact the maintainers or open an issue.
