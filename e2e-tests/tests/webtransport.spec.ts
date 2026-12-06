import { test, expect, Page } from '../fixtures/test';

/**
 * WebTransport with WebSocket fallback, against the real Go server.
 *
 * The backend advertises https://localhost:8443/wt (self-signed, accepted by
 * certificate hash) on the WebSocket connection. A fresh page therefore starts
 * on WebSocket, and the next page load uses WebTransport. An endpoint that does
 * not answer must cost one short timeout and end on WebSocket.
 */

const KEY = 'nggorpc.webtransport:ws://localhost:8352/ws';

async function connected(page: Page): Promise<void> {
  await expect(page.locator('#status')).toContainText('Connected', { timeout: 15000 });
}

async function sayHello(page: Page, name: string): Promise<void> {
  await page.locator('#greetingNameInput').fill(name);
  await page.locator('#sayHelloBtn').click();
  await expect(page.locator('#greetingResponse')).toHaveText(`Hello, ${name}!`, { timeout: 5000 });
}

test.describe('WebTransport', () => {
  test.beforeEach(async ({ page }) => {
    page.on('console', msg => console.log(`[BROWSER ${msg.type()}] ${msg.text()}`));
  });

  test('is learned over WebSocket and used on the next page load', async ({ page }) => {
    await page.goto('/');
    const supported = await page.evaluate(() => typeof WebTransport !== 'undefined');
    test.skip(!supported, 'this browser has no WebTransport');
    await connected(page);
    await expect(page.locator('#transport')).toHaveText('Transport: websocket');
    await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), KEY)).toContain('https://localhost:8443/wt');

    await page.reload();
    await connected(page);
    await expect(page.locator('#transport')).toHaveText('Transport: webtransport');
    await sayHello(page, 'QUIC');

    // A server stream runs over the same session.
    await page.locator('#startBtn').click();
    await expect.poll(async () => Number(await page.locator('#counter').textContent()), { timeout: 10000 }).toBeGreaterThan(1);
    await page.locator('#stopBtn').click();
  });

  test('falls back to WebSocket when the endpoint is unreachable', async ({ page }) => {
    await page.addInitScript((k) => {
      localStorage.setItem(k, JSON.stringify({ url: 'https://localhost:8444/wt' }));
    }, KEY);
    const start = Date.now();
    await page.goto('/');
    await connected(page);
    expect(Date.now() - start).toBeLessThan(10000);
    await expect(page.locator('#transport')).toHaveText('Transport: websocket');
    await sayHello(page, 'Fallback');
  });
});
