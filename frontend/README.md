# frontend

Angular 22 workspace for the NgGoRPC browser side. It has two projects:

| Project | Path | What it is |
|---|---|---|
| `client` | `projects/client` | The publishable library (`nggorpc` on npm), with the secondary entry points `signals/`, `ngrx/` and `multi-tab/`; see its [README](projects/client/README.md) |
| `demo-app` | `projects/demo-app` | Zoneless demo app that the E2E suite drives against the Go example server |

The demo imports the library as `nggorpc`. A path alias in `tsconfig.json` points that import at
the library source, so the demo always runs the current code.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Run the demo dev server on http://localhost:4200. The dev server proxies `/ws` and `/api` to the example Go server on http://localhost:8080 (`projects/demo-app/proxy.conf.json`), so start that first (`cd example/server && go run .`). |
| `npm run build:lib` | Build the library to `dist/client` (`@angular/build:library`, partial compilation, APF) |
| `npm run build` | Build the library, then the demo, to `dist/demo-app` |
| `npm test` | Run the library unit tests once: Vitest browser mode in headless Chromium (Playwright provider) via `@angular/build:unit-test`. Needs the browser once: `npx playwright install chromium` |
| `npm run test:watch` | Unit tests in watch mode |
| `npm run test:coverage` | Unit tests with V8 coverage. Writes `coverage/client/` (`coverage-final.json`, `coverage-summary.json`, `lcov.info`) and prints a per-file table. CI gates on it and merges it with E2E coverage; see `../docs/TESTING.md`. |
| `npm run lint` | ESLint (flat config) with the signal and template rules described below |
| `npm run proto:generate` | Regenerate the demo's `ts-proto` code from `../proto/greeter.proto` |

## Conventions

The code follows the current Angular style guide, and ESLint enforces what it can:

- **Zoneless.** There is no zone.js and no `NgZone`. View state lives in signals or `computed`, and
  RxJS streams reach templates through `toSignal`, `rxResource`, or `rxMethod` + `patchState`.
- **Components.** Standalone (the default), `OnPush`, `inject()` rather than constructor parameters,
  built-in control flow (`@if`/`@for`), and class or style bindings rather than `ngClass`/`ngStyle`.
- **Forms.** Signal Forms (`form()` with `[formField]`), not `ngModel`.
- **File names.** No type suffix: `app.ts` exports `App`. `ng generate` produces this style with the
  workspace defaults.

End-to-end tests live in `../e2e-tests` and run Playwright against the Docker Compose stack
(`../scripts/e2e.sh`).
