// Merges the client library's unit-test coverage (Vitest, Istanbul JSON) with
// its E2E coverage (monocart, Istanbul JSON) into one report.
//
//   node scripts/merge-coverage.mjs [--min-lines <pct>]
//
// Inputs (paths relative to the repository root):
//   frontend/coverage/client/coverage-final.json   npm run test:coverage
//   e2e-tests/coverage/e2e/coverage-final.json     COVERAGE=1 playwright test
// Output: coverage/ts/{lcov.info,coverage-summary.json,coverage-final.json,index.html}
//
// Both inputs are keyed by source file; the keys are normalised to
// frontend/projects/client/src/lib/<file>.ts so the same file from the two runs
// merges. Istanbul merges statements, branches and functions by source location.
// The two runs convert V8 data to Istanbul differently (Vitest vs monocart), so
// their statement, branch and function maps only partly coincide and the union
// counts some of them twice. Lines are stable across both, which is why the
// gate is on lines: exits non-zero when merged line coverage is below --min-lines.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoverageReport } from 'monocart-coverage-reports';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LIB = 'projects/client/src/lib/';

const minIdx = process.argv.indexOf('--min-lines');
const minLines = minIdx === -1 ? undefined : Number(process.argv[minIdx + 1]);

const inputs = {
  unit: 'frontend/coverage/client/coverage-final.json',
  e2e: 'e2e-tests/coverage/e2e/coverage-final.json',
};

function load(file) {
  const abs = path.join(root, file);
  if (!existsSync(abs)) {
    console.error(`missing coverage input: ${file}`);
    process.exit(1);
  }
  const data = JSON.parse(readFileSync(abs, 'utf8'));
  const out = {};
  for (const [key, fileCoverage] of Object.entries(data)) {
    const i = key.indexOf(LIB);
    if (i === -1 || key.endsWith('.spec.ts')) continue;
    const rel = `frontend/${key.slice(i)}`;
    out[rel] = { ...fileCoverage, path: rel };
  }
  return out;
}

const mcr = new CoverageReport({
  name: 'NgGoRPC client library (unit + E2E)',
  outputDir: path.join(root, 'coverage/ts'),
  baseDir: root,
  reports: ['json', 'lcovonly', 'json-summary', 'html', 'console-details'],
});
for (const file of Object.values(inputs)) {
  await mcr.add(load(file));
}
const result = await mcr.generate();

const lines = result.summary.lines.pct;
console.log(`Merged client line coverage: ${lines}%`);
if (minLines !== undefined && !(lines >= minLines)) {
  console.error(`Merged line coverage ${lines}% is below the ${minLines}% gate`);
  process.exit(1);
}
