import { test, expect, Page } from '../fixtures/test';

/**
 * AuthFailed, end to end, through the demo's "Ticket Lab": a separate client on
 * the example server's /ws-secure endpoint whose `subprotocols` callback fetches
 * a single-use ticket from POST /api/ws-ticket on every connection attempt
 * (example/server/main.go, registerTicketDemo).
 *
 *  - Revocation: POST /api/logout revokes the session and closes its sockets
 *    with 1008. 1008 is a non-retryable close code by default, so the client
 *    must end in `auth_failed` and stay there — no new socket, no new ticket —
 *    until a fresh login and connect().
 *  - Refused login: without a session the ticket endpoint answers 401, the
 *    callback throws an AuthenticationError, and the client must go to
 *    `auth_failed` without ever opening a socket or asking again.
 *
 * "Does not retry" is an absence, so it is asserted over a fixed window: the
 * lab's client backs off only 500–1000 ms, so a retry would show up well
 * within NO_RETRY_WINDOW_MS.
 */

const NO_RETRY_WINDOW_MS = 3000;

interface Traffic {
  secureSockets: number;
  ticketRequests: number[]; // HTTP status of each ticket request
}

function recordTraffic(page: Page): Traffic {
  const traffic: Traffic = { secureSockets: 0, ticketRequests: [] };
  page.on('websocket', (ws) => {
    if (new URL(ws.url()).pathname === '/ws-secure') {
      traffic.secureSockets++;
    }
  });
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/ws-ticket') {
      traffic.ticketRequests.push(response.status());
    }
  });
  return traffic;
}

async function connectLoggedIn(page: Page): Promise<void> {
  await page.locator('#ticketLoginBtn').click();
  await expect(page.locator('#ticketLoggedIn')).toHaveText('true');
  await page.locator('#ticketConnectBtn').click();
  await expect(page.locator('#ticketStatus')).toHaveText('connected', { timeout: 10000 });
}

async function sayHello(page: Page): Promise<void> {
  await page.locator('#ticketSayHelloBtn').click();
  await expect(page.locator('#ticketRpcResult')).toHaveText('Hello, Ticket!');
}

test.describe('Ticket authentication and AuthFailed', () => {
  let traffic: Traffic;

  test.beforeEach(async ({ page }) => {
    page.on('console', (msg) => console.log(`[BROWSER ${msg.type()}] ${msg.text()}`));
    traffic = recordTraffic(page);
    await page.goto('/');
    await expect(page.locator('#status')).toContainText('Connected', { timeout: 10000 });
    await expect(page.locator('#ticketStatus')).toHaveText('idle');
  });

  test('a revoked session (close 1008) ends in auth_failed without reconnecting; a new login connects again', async ({ page }) => {
    await connectLoggedIn(page);
    await sayHello(page);
    await expect.poll(() => traffic.secureSockets).toBe(1);
    await expect.poll(() => traffic.ticketRequests).toEqual([200]);

    await page.locator('#ticketLogoutBtn').click();
    await expect(page.locator('#ticketLogoutResult')).toHaveText('closed 1');
    await expect(page.locator('#ticketStatus')).toHaveText('auth_failed');
    await expect(page.locator('#ticketLastError')).toHaveText('auth 1008');
    await expect(page.locator('#ticketAuthFailures')).toHaveText('1');

    // Not retried: no new socket, no new ticket, still auth_failed.
    await page.waitForTimeout(NO_RETRY_WINDOW_MS);
    expect(traffic.secureSockets).toBe(1);
    expect(traffic.ticketRequests).toEqual([200]);
    await expect(page.locator('#ticketStatus')).toHaveText('auth_failed');
    await expect(page.locator('#ticketAuthFailures')).toHaveText('1');

    // A fresh login and connect() is the way out.
    await connectLoggedIn(page);
    await expect(page.locator('#ticketLastError')).toHaveText('-');
    await expect.poll(() => traffic.secureSockets).toBe(2);
    await expect.poll(() => traffic.ticketRequests).toEqual([200, 200]);
    await sayHello(page);

    // The main connection was never affected.
    await expect(page.locator('#status')).toContainText('Connected');
  });

  test('a 401 from the ticket endpoint is an AuthenticationError: auth_failed, no socket, no retry', async ({ page }) => {
    // Not logged in: the ticket endpoint refuses.
    await page.locator('#ticketConnectBtn').click();
    await expect(page.locator('#ticketStatus')).toHaveText('auth_failed');
    await expect(page.locator('#ticketLastError')).toHaveText(/^auth /);
    await expect(page.locator('#ticketAuthFailures')).toHaveText('1');
    await expect.poll(() => traffic.ticketRequests).toEqual([401]);

    await page.waitForTimeout(NO_RETRY_WINDOW_MS);
    expect(traffic.ticketRequests).toEqual([401]);
    expect(traffic.secureSockets).toBe(0);
    await expect(page.locator('#ticketRequests')).toHaveText('1');
    await expect(page.locator('#ticketStatus')).toHaveText('auth_failed');

    // After logging in, connect() leaves auth_failed.
    await connectLoggedIn(page);
    await expect.poll(() => traffic.ticketRequests).toEqual([401, 200]);
    await expect.poll(() => traffic.secureSockets).toBe(1);
    await sayHello(page);
  });
});
