/* THE UPLOAD WINDOW FOLLOWS THE PATH (upload-priority round 2).
 *
 * transfers/putWindow.ts sizes how many segment PUTs may be unanswered on one
 * engine pipe from the queueing delay its answers carry (LEDBAT-style): grow
 * while the answers come back near the path's base round trip, shrink once they
 * carry more than QUEUE_TARGET_MS of queue, floor WINDOW_MIN, ceiling
 * WINDOW_MAX, FIFO slots so two uploads alternate, reset on a new pipe.
 * The worker-level behaviour on simulated paths is in cycTransferWorker.test.ts.
 *
 *   app/node_modules/.bin/vitest run src/tests/cycPutWindow.test.ts
 */
import {describe, expect, test} from 'vitest';
import {PutWindow, QUEUE_TARGET_MS, WINDOW_MAX, WINDOW_MIN} from '../engine/transfers/putWindow';

const T = QUEUE_TARGET_MS;

describe('PutWindow', () => {
  test('starts at the floor and grows one segment per answer while no queue builds (slow start)', () => {
    const w = new PutWindow();
    expect(w.limit()).toBe(WINDOW_MIN);
    w.ack(200, true);
    w.ack(200, true);
    w.ack(205, true);
    expect(w.limit()).toBe(WINDOW_MIN + 3);
  });

  test('a window that is not in use does not grow', () => {
    const w = new PutWindow();
    for (let i = 0; i < 10; i++) w.ack(200, false);
    expect(w.limit()).toBe(WINDOW_MIN);
  });

  test('queueing delay over the target shrinks it, at most halving per round of answers, never under the floor', () => {
    const w = new PutWindow();
    w.ack(100, true); // base 100 ms
    for (let i = 0; i < 14; i++) w.ack(100, true);
    expect(w.limit()).toBeGreaterThanOrEqual(12);
    const big = w.cwnd;
    // every answer now carries 10x the target of queue
    const round = Math.floor(big);
    for (let i = 0; i < round; i++) w.ack(100 + 10 * T, true);
    expect(w.cwnd).toBeGreaterThanOrEqual(big / 2 - 1);
    expect(w.cwnd).toBeLessThan(big);
    for (let i = 0; i < 200; i++) w.ack(100 + 10 * T, true);
    expect(w.limit()).toBe(WINDOW_MIN);
  });

  test('settles where the queueing delay meets the target: grows under it, shrinks over it', () => {
    const w = new PutWindow();
    w.ack(300, true);
    w.ack(300 + T, true); // leaves slow start: half the target crossed
    const at = w.cwnd;
    for (let i = 0; i < 6; i++) w.ack(300 + T / 3, true);
    expect(w.cwnd).toBeGreaterThan(at);
    const up = w.cwnd;
    for (let i = 0; i < 6; i++) w.ack(300 + 2 * T, true);
    expect(w.cwnd).toBeLessThan(up);
  });

  test('one slow answer among normal ones does not shrink it (filtered over the last few)', () => {
    const w = new PutWindow();
    w.ack(100, true);
    w.ack(100 + T, true); // out of slow start
    for (let i = 0; i < 20; i++) w.ack(110, true);
    const before = w.cwnd;
    w.ack(5_000, true); // the engine sat on one PUT
    expect(w.cwnd).toBeGreaterThanOrEqual(before);
  });

  test('never above the ceiling', () => {
    const w = new PutWindow();
    for (let i = 0; i < 500; i++) w.ack(50, true);
    expect(w.limit()).toBe(WINDOW_MAX);
  });

  test('reset forgets the path: floor window, and the next answers set a new base', () => {
    const w = new PutWindow();
    for (let i = 0; i < 10; i++) w.ack(50, true);
    expect(w.limit()).toBeGreaterThan(WINDOW_MIN);
    w.reset();
    expect(w.limit()).toBe(WINDOW_MIN);
    // the new pipe is slower: 400 ms is its empty-path round trip, not a queue
    w.ack(400, true);
    w.ack(400, true);
    expect(w.limit()).toBe(WINDOW_MIN + 2);
  });

  test('slots are FIFO: a waiter is never overtaken, and a grown window wakes several in order', async () => {
    const w = new PutWindow();
    await w.take();
    await w.take();
    expect(w.used).toBe(2);
    const order: string[] = [];
    const a = w.take().then(() => order.push('a'));
    const b = w.take().then(() => order.push('b'));
    const c = w.take().then(() => order.push('c'));
    // a newcomer while others wait queues behind them, even if a slot frees
    w.give();
    const d = w.take().then(() => order.push('d'));
    await Promise.resolve();
    expect(order).toEqual(['a']);
    // the window grows by two: the next two waiters, in order
    w.ack(100, true);
    w.ack(100, true);
    await Promise.all([b, c]);
    expect(order).toEqual(['a', 'b', 'c']);
    w.give();
    await d;
    expect(order).toEqual(['a', 'b', 'c', 'd']);
    await a;
  });
});
