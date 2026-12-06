import { test, expect, Page } from '../fixtures/test';

/**
 * Incremental client streaming and bidirectional streaming with an Observable
 * of requests (`clientStream()` / `bidiStream()`, i.e. `requestStream()` on the
 * wire), against the example server's SayHelloClientStream and
 * SayHelloBidirectional.
 *
 * Every wire-level claim is read off the frames Chromium actually sent and
 * received on the demo's main WebSocket (`page.on('websocket')`), not off the
 * client's own bookkeeping: one DATA frame per emission, a bare EOS (flags
 * 0x10, empty payload) on completion, RST_STREAM CANCEL on unsubscribe.
 */

const FLAG = { HEADERS: 0x01, DATA: 0x02, TRAILERS: 0x04, RST_STREAM: 0x08, EOS: 0x10 } as const;
const CANCEL = 7;

interface Frame {
  dir: 'sent' | 'received';
  flags: number;
  streamId: number;
  payload: Buffer;
}

/** Records every frame of the page's main `/ws` connection. Call before goto(). */
function recordFrames(page: Page): Frame[] {
  const frames: Frame[] = [];
  page.on('websocket', (ws) => {
    if (new URL(ws.url()).pathname !== '/ws') {
      return;
    }
    const add = (dir: Frame['dir']) => ({ payload }: { payload: string | Buffer }) => {
      if (typeof payload === 'string' || payload.length < 9) {
        return;
      }
      frames.push({ dir, flags: payload[0], streamId: payload.readUInt32BE(1), payload: payload.subarray(9) });
    };
    ws.on('framesent', add('sent'));
    ws.on('framereceived', add('received'));
  });
  return frames;
}

/** The stream id of the call to `method`, from the HEADERS frame the browser sent. */
async function streamIdOf(frames: Frame[], method: string): Promise<number> {
  let id = 0;
  await expect.poll(() => {
    const headers = frames.find(
      (f) => f.dir === 'sent' && f.flags & FLAG.HEADERS && f.payload.toString('utf8').includes(`/greeter.Greeter/${method}`),
    );
    id = headers?.streamId ?? 0;
    return id;
  }).toBeGreaterThan(0);
  return id;
}

/** The client's frames on one stream, without flow-control credit. */
function sentOn(frames: Frame[], streamId: number): Frame[] {
  return frames.filter((f) => f.dir === 'sent' && f.streamId === streamId && f.flags !== 0x80);
}

async function setName(page: Page, name: string): Promise<void> {
  await page.locator('#labNameInput').fill(name);
}

test.describe('Incremental client and bidirectional streaming', () => {
  let frames: Frame[];

  test.beforeEach(async ({ page }) => {
    page.on('console', (msg) => console.log(`[BROWSER ${msg.type()}] ${msg.text()}`));
    frames = recordFrames(page);
    await page.goto('/');
    await expect(page.locator('#status')).toContainText('Connected', { timeout: 10000 });
    // The frame assertions read the WebSocket; a fresh browser context never starts on WebTransport.
    await expect(page.locator('#transport')).toHaveText('Transport: websocket');
  });

  test('client stream: one DATA frame per emission, bare EOS on completion, aggregated answer', async ({ page }) => {
    await page.locator('#csStartBtn').click();
    await expect(page.locator('#csStatus')).toHaveText('open');
    const id = await streamIdOf(frames, 'SayHelloClientStream');

    for (const [i, name] of ['Ada', 'Grace', 'Linus'].entries()) {
      await setName(page, name);
      await page.locator('#csSendBtn').click();
      await expect(page.locator('#csSent')).toHaveText(String(i + 1));
      // Sent now, one frame per click — not buffered until completion.
      await expect.poll(() => sentOn(frames, id).filter((f) => f.flags & FLAG.DATA).length).toBe(i + 1);
      const data = sentOn(frames, id).filter((f) => f.flags & FLAG.DATA);
      expect(data[i].flags).toBe(FLAG.DATA); // no EOS on a message sent before completion
      expect(data[i].payload.toString('utf8')).toContain(name);
    }
    // No answer before half-close: the server is still in its Recv() loop.
    expect(frames.some((f) => f.dir === 'received' && f.streamId === id && f.flags & FLAG.DATA)).toBe(false);
    await expect(page.locator('#csResult')).toHaveText('-');

    await page.locator('#csCompleteBtn').click();
    await expect(page.locator('#csResult')).toHaveText('Hello, Ada, Grace, Linus! (3 names)');
    await expect(page.locator('#csStatus')).toHaveText('complete');

    const sent = sentOn(frames, id);
    const eos = sent[sent.length - 1];
    expect(eos.flags).toBe(FLAG.EOS);
    expect(eos.payload.length).toBe(0);
    expect(sent.map((f) => f.flags)).toEqual([FLAG.HEADERS, FLAG.DATA, FLAG.DATA, FLAG.DATA, FLAG.EOS]);
    // The call ended with TRAILERS, not a reset.
    expect(frames.some((f) => f.dir === 'received' && f.streamId === id && f.flags & FLAG.TRAILERS)).toBe(true);
    expect(frames.some((f) => f.streamId === id && f.flags & FLAG.RST_STREAM)).toBe(false);
  });

  test('client stream with zero messages: HEADERS then bare EOS, and the server still answers', async ({ page }) => {
    await page.locator('#csStartBtn').click();
    const id = await streamIdOf(frames, 'SayHelloClientStream');
    await page.locator('#csCompleteBtn').click();

    await expect(page.locator('#csResult')).toHaveText('Hello, nobody! (0 names)');
    await expect(page.locator('#csStatus')).toHaveText('complete');
    const sent = sentOn(frames, id);
    expect(sent.map((f) => f.flags)).toEqual([FLAG.HEADERS, FLAG.EOS]);
    expect(sent[1].payload.length).toBe(0);
  });

  test('bidi: each response arrives before the next request, then half-close completes the call', async ({ page }) => {
    await page.locator('#bidiStartBtn').click();
    await expect(page.locator('#bidiStatus')).toHaveText('open');
    const id = await streamIdOf(frames, 'SayHelloBidirectional');
    const responses = page.locator('#bidiResponses li');

    const names = ['Ada', 'Grace', 'Linus'];
    for (const [i, name] of names.entries()) {
      await setName(page, name);
      await page.locator('#bidiSendBtn').click();
      await expect(responses).toHaveCount(i + 1);
      await expect(responses.nth(i)).toHaveText(`Hello, ${name}! (#${i + 1})`);
      // Interleaved: exactly as many requests on the wire as answers received,
      // and the call is still open (no EOS yet).
      const sent = sentOn(frames, id);
      expect(sent.filter((f) => f.flags & FLAG.DATA)).toHaveLength(i + 1);
      expect(sent.some((f) => f.flags & FLAG.EOS)).toBe(false);
      await expect(page.locator('#bidiStatus')).toHaveText('open');
    }

    await page.locator('#bidiCompleteBtn').click();
    await expect(page.locator('#bidiStatus')).toHaveText('complete');
    await expect(page.locator('#bidiError')).toHaveText('-');
    const sent = sentOn(frames, id);
    expect(sent.map((f) => f.flags)).toEqual([FLAG.HEADERS, FLAG.DATA, FLAG.DATA, FLAG.DATA, FLAG.EOS]);
    expect(sent[sent.length - 1].payload.length).toBe(0);
    expect(frames.some((f) => f.dir === 'received' && f.streamId === id && f.flags & FLAG.TRAILERS)).toBe(true);
  });

  test('bidi: cancelling mid-stream sends RST_STREAM CANCEL and the connection stays usable', async ({ page }) => {
    await page.locator('#bidiStartBtn').click();
    const id = await streamIdOf(frames, 'SayHelloBidirectional');
    await setName(page, 'Before cancel');
    await page.locator('#bidiSendBtn').click();
    await expect(page.locator('#bidiResponses li')).toHaveText(['Hello, Before cancel! (#1)']);

    let newSockets = 0;
    page.on('websocket', () => newSockets++);
    await page.locator('#bidiCancelBtn').click();
    await expect(page.locator('#bidiStatus')).toHaveText('cancelled');
    await expect.poll(() => sentOn(frames, id).filter((f) => f.flags & FLAG.RST_STREAM).length).toBe(1);
    const rst = sentOn(frames, id).find((f) => f.flags & FLAG.RST_STREAM)!;
    expect(rst.payload.readUInt32BE(0)).toBe(CANCEL);
    // Cancelled, not half-closed.
    expect(sentOn(frames, id).some((f) => f.flags & FLAG.EOS)).toBe(false);

    // Same connection, next call.
    await page.locator('#greetingNameInput').fill('After cancel');
    await page.locator('#sayHelloBtn').click();
    await expect(page.locator('#greetingResponse')).toHaveText('Hello, After cancel!');
    await expect(page.locator('#status')).toContainText('Connected');
    expect(newSockets).toBe(0);

    // And a new bidi stream on it works too.
    await page.locator('#bidiStartBtn').click();
    await setName(page, 'Again');
    await page.locator('#bidiSendBtn').click();
    await expect(page.locator('#bidiResponses li')).toHaveText(['Hello, Again! (#1)']);
    await page.locator('#bidiCompleteBtn').click();
    await expect(page.locator('#bidiStatus')).toHaveText('complete');
    expect(newSockets).toBe(0);
  });
});
