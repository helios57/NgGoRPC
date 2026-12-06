import type { CoverageReportOptions } from 'monocart-coverage-reports';

/**
 * V8 coverage of the client library (`frontend/projects/client/src/lib`) as it
 * runs inside the demo app during the E2E suite.
 *
 * Collection is on when COVERAGE is set (any non-empty value). The demo image
 * must then be built with source maps (`COVERAGE=1 docker compose build`, which
 * selects the demo app's `coverage` build configuration); without them the
 * bundles cannot be mapped back to the library sources.
 */
export const coverageEnabled = !!process.env['COVERAGE'];

const LIB = 'projects/client/src/lib/';

export const coverageOptions: CoverageReportOptions = {
  name: 'NgGoRPC client library (E2E)',
  outputDir: './coverage/e2e',
  // Only the demo app's own bundles; the browser also reports extensions,
  // inline snippets from page.evaluate() and so on.
  entryFilter: (entry) => /^https?:\/\/[^/]+\/[^/]+\.js(\?.*)?$/.test(entry.url),
  sourceFilter: (sourcePath) => sourcePath.includes(LIB) && !sourcePath.endsWith('.spec.ts'),
  // Source map paths are relative to the bundle URL; reduce them to the path in
  // the repository so they match the unit-test report.
  sourcePath: (filePath) => {
    const i = filePath.indexOf(LIB);
    return i === -1 ? filePath : `frontend/${filePath.slice(i)}`;
  },
  // `json` (Istanbul) is what scripts/merge-coverage.mjs merges with the unit
  // tests; `v8` is the HTML report for looking at E2E-only coverage.
  reports: ['json', 'lcovonly', 'json-summary', 'console-summary', 'v8'],
};
