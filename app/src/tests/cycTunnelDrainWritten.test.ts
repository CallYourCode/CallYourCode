/* THE TUNNEL DRAIN SEES THE FRAME IT WAS ASKED ABOUT (upload-priority).
 *
 * The transfer worker sends a segment PUT and then awaits client.tunnelDrain,
 * the pipe's bufferedAmount low-water gate. But a send only queues the frame on
 * the client's seal chain; the sealed bytes reach the WebSocket a few awaits
 * later. A drain read off bufferedAmount at once saw a buffer without that
 * frame and resolved, so the gate never held: on the rig, 9.5 MB sat in
 * bufferedAmount against a 256 KiB low-water mark while a chat line waited
 * 14 to 17 s behind it. The drain must first let every written frame reach the
 * socket, then wait for the socket to fall under its mark.
 *
 *   app/node_modules/.bin/vitest run src/tests/cycTunnelDrainWritten.test.ts
 */
import {describe, expect, test, vi} from 'vitest';
import {WsEngineClient} from '../engine/client';

const LOW = 256 * 1024;

type Guts = {closed: boolean; pipe: unknown; sec: unknown; writeRaw(raw: string): boolean};

function sealedClient() {
  const c = new WsEngineClient('ws://drain-written.test/ws', {schedule: vi.fn()});
  const g = c as unknown as Guts;
  g.closed = false;
  let buffered = 0;
  const waiters: Array<() => void> = [];
  const pipe = {
    open: true,
    send: vi.fn((s: string) => {
      buffered += s.length;
      return true;
    }),
    drain: vi.fn(() =>
      buffered <= LOW ? Promise.resolve() : new Promise<void>((r) => waiters.push(r))
    ),
    close: vi.fn()
  };
  // the wire took `n` bytes off the socket buffer
  const wire = (n: number) => {
    buffered = Math.max(0, buffered - n);
    if (buffered <= LOW) for (const w of waiters.splice(0)) w();
  };
  g.pipe = pipe;
  g.sec = {
    ready: true,
    // sealing is async (WebCrypto): the sealed frame lands a task later
    chan: {seal: (x: unknown) => new Promise((r) => setTimeout(() => r(x), 0))},
    writeChain: Promise.resolve(),
    userHost: 'u@h',
    pastedUh: null
  };
  return {c, g, pipe, wire, buffered: () => buffered};
}

describe('tunnelDrain waits for the written frames, then for the socket', () => {
  test('a segment over the low-water mark holds the drain until the wire takes it', async () => {
    const {c, g, pipe, wire, buffered} = sealedClient();
    // one transfer segment's frame: bigger than the low-water mark
    expect(g.writeRaw(JSON.stringify({t: 'req', id: 't1', b: 'x'.repeat(LOW + 50_000)}))).toBe(true);
    let drained = false;
    void c.tunnelDrain().then(() => {
      drained = true;
    });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    // the sealed frame IS on the socket now, over the mark: the gate holds
    expect(pipe.send).toHaveBeenCalledTimes(1);
    expect(buffered()).toBeGreaterThan(LOW);
    expect(drained).toBe(false);
    // the wire moves it: the gate opens
    wire(buffered());
    await new Promise((r) => setTimeout(r, 0));
    expect(drained).toBe(true);
  });

  test('with nothing written the drain resolves at once (no stall on an idle pipe)', async () => {
    const {c} = sealedClient();
    let drained = false;
    void c.tunnelDrain().then(() => {
      drained = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(drained).toBe(true);
  });
});
