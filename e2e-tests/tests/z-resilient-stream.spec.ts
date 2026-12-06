import { test, expect, APIRequestContext, Page } from '../fixtures/test';
import { execSync } from 'child_process';

/**
 * resilientStream() across a backend restart, and the nggorpc/signals view of
 * the outage.
 *
 * The demo's "Resumable server stream" runs `resilientStream()` over the example
 * server's SayHelloStream in its resumable mode (example/server/streaming_demo.go):
 * the request is the last sequence number the page has seen, and the server
 * continues with the next one. The page lists every request its factory built
 * as `<attempt>:<lastSeen>` and counts messages that repeat or skip a number.
 * The server reports, per process, how many of those streams are running and
 * from which number each one started (GET /demo/seq-streams).
 *
 * Two kinds of outage:
 *
 *  - A crash (`docker kill`): the connection just drops.
 *  - A graceful restart (`docker stop`, SIGTERM): wsgrpc's Server.Shutdown
 *    resets every running stream with RST_STREAM UNAVAILABLE, which the client
 *    reports as a retryable UNAVAILABLE error, so resilientStream() resumes.
 *
 * The file name starts with `z-` so the restarts run after the other specs, like
 * z-network-resilience.spec.ts.
 */

const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:8080';

interface SeqStreams {
  active: number;
  starts: number[];
}

async function seqStreams(request: APIRequestContext): Promise<SeqStreams> {
  try {
    const response = await request.get(`${BACKEND_URL}/demo/seq-streams`, { timeout: 2000 });
    return response.ok() ? ((await response.json()) as SeqStreams) : { active: -1, starts: [] };
  } catch {
    return { active: -1, starts: [] }; // backend still starting
  }
}

interface Outage {
  stop: () => void;
  start: () => void;
  /** How many times the stream may be re-issued across this outage. */
  maxReissues: number;
}

const crash: Outage = {
  stop: () => execSync('docker kill nggorpc-backend', { timeout: 15000 }),
  start: () => execSync('docker start nggorpc-backend', { timeout: 30000 }),
  maxReissues: 1,
};

const gracefulRestart: Outage = {
  stop: () => execSync('docker stop nggorpc-backend', { timeout: 15000 }),
  start: () => execSync('docker start nggorpc-backend', { timeout: 30000 }),
  maxReissues: 2,
};

async function resumesAcross(page: Page, request: APIRequestContext, outage: Outage): Promise<void> {
  const lastSeq = page.locator('#resumeLastSeq');
  const seq = async () => Number(await lastSeq.textContent());
  const attempt = async () => Number(await page.locator('#reconnectAttempt').textContent());

  await page.locator('#resumeStartBtn').click();
  await expect.poll(seq).toBeGreaterThanOrEqual(5);
  await expect(page.locator('#resumeRequests')).toHaveText('0:0');
  await expect.poll(() => seqStreams(request)).toEqual({ active: 1, starts: [0] });
  await expect(page.locator('#reconnectAttempt')).toHaveText('0');

  outage.stop();

  // The outage, as injectConnection() reports it: not connected, and the
  // reconnect attempt counting up while the backend stays down.
  await expect(page.locator('#isConnected')).toHaveText('false', { timeout: 10000 });
  await expect(page.locator('#status')).toContainText('Reconnecting');
  await expect.poll(attempt, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
  const firstAttempt = await attempt();
  await expect.poll(attempt, { timeout: 20000 }).toBeGreaterThan(firstAttempt);
  await expect(page.locator('#status')).toContainText('(attempt ');

  // Nothing arrives during the outage, and the stream is still running.
  const seqBefore = await seq();
  expect(seqBefore).toBeGreaterThanOrEqual(5);
  await expect(page.locator('#resumeError')).toHaveText('-');
  await expect(page.locator('#resumeStopBtn')).toBeEnabled();

  outage.start();

  await expect(page.locator('#status')).toContainText('Connected', { timeout: 30000 });
  await expect(page.locator('#reconnectAttempt')).toHaveText('0');
  await expect(page.locator('#isConnected')).toHaveText('true');

  // Resumed: the factory was asked once more, with the last value seen, and
  // the sequence continues without a repeat or a hole.
  await expect.poll(seq, { timeout: 10000 }).toBeGreaterThan(seqBefore + 3);
  // A crash re-issues once (the call waits in the queue until the reconnect).
  // A graceful shutdown resets the stream before it closes the connection, so
  // the first re-issue can still reach the closing server and be refused; the
  // next one succeeds after the reconnect. Every re-issue carries the last value
  // seen, and the server ends up with exactly one stream (checked below).
  const requests = (await page.locator('#resumeRequests').textContent())!.trim().split(' ');
  expect(requests[0]).toBe('0:0');
  expect(requests.length).toBeGreaterThanOrEqual(2);
  expect(requests.length).toBeLessThanOrEqual(outage.maxReissues + 1);
  requests.slice(1).forEach((r, i) => expect(r).toBe(`${i + 1}:${seqBefore}`));
  await expect(page.locator('#resumeDuplicates')).toHaveText('0');
  await expect(page.locator('#resumeGaps')).toHaveText('0');

  // Exactly one stream on the restarted server, resumed from that value.
  await expect.poll(() => seqStreams(request)).toEqual({ active: 1, starts: [seqBefore] });

  await page.locator('#resumeStopBtn').click();
  await expect.poll(() => seqStreams(request)).toEqual({ active: 0, starts: [seqBefore] });
}

async function resetSeqStreams(request: APIRequestContext): Promise<number> {
  try {
    return (await request.delete(`${BACKEND_URL}/demo/seq-streams`, { timeout: 2000 })).status();
  } catch {
    return -1; // backend still starting
  }
}

test.describe('resilientStream across a backend outage', () => {
  test.beforeAll(() => {
    // `docker kill` loses the coverage counters of the process it kills (they
    // are written on a graceful exit), so end the current one gracefully first:
    // the killed process then only ever ran this spec.
    execSync('docker restart nggorpc-backend', { timeout: 30000 });
  });

  test.beforeEach(async ({ page, request }) => {
    page.on('console', (msg) => console.log(`[BROWSER ${msg.type()}] ${msg.text()}`));
    await page.goto('/');
    await expect(page.locator('#status')).toContainText('Connected', { timeout: 15000 });
    await expect.poll(() => resetSeqStreams(request)).toBe(204);
  });

  test.afterEach(() => {
    // Leave the backend running for whatever comes next, even after a failure.
    execSync('docker start nggorpc-backend', { timeout: 30000 });
  });

  test('a crashed backend: resumes from the last seen value with one re-issued stream; reconnectAttempt counts the outage', async ({ page, request }) => {
    await resumesAcross(page, request, crash);
  });

  test('a graceful backend restart: resumes from the last seen value', async ({ page, request }) => {
    await resumesAcross(page, request, gracefulRestart);
  });
});
