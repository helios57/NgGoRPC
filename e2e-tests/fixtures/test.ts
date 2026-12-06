import { test as base } from '@playwright/test';
import { CoverageReport } from 'monocart-coverage-reports';
import { coverageEnabled, coverageOptions } from './coverage-options';

export * from '@playwright/test';

/**
 * Every spec imports `test` from here instead of '@playwright/test'. With
 * COVERAGE set, the `page` fixture records V8 JS coverage for the whole test
 * and hands it to monocart; global-teardown.ts turns it into the report.
 * Without COVERAGE this is the stock `test`.
 */
export const test = base.extend({
  page: async ({ page, browserName }, use) => {
    const collect = coverageEnabled && browserName === 'chromium';
    if (collect) {
      await page.coverage.startJSCoverage({ resetOnNavigation: false });
    }
    await use(page);
    if (collect) {
      const coverage = await page.coverage.stopJSCoverage();
      await new CoverageReport(coverageOptions).add(coverage);
    }
  },
});
