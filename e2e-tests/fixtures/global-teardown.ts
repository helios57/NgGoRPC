import { CoverageReport } from 'monocart-coverage-reports';
import { coverageEnabled, coverageOptions } from './coverage-options';

export default async function globalTeardown(): Promise<void> {
  if (coverageEnabled) {
    await new CoverageReport(coverageOptions).generate();
  }
}
