import { CoverageReport } from 'monocart-coverage-reports';
import { coverageEnabled, coverageOptions } from './coverage-options';

export default async function globalSetup(): Promise<void> {
  if (coverageEnabled) {
    // Drop raw data a previous run left in the cache.
    new CoverageReport(coverageOptions).cleanCache();
  }
}
