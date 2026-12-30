import {beforeEach, describe, expect, test, vi} from 'vitest';

// The parked-bytes vault and the transfer rows write to IndexedDB through one
// queue each: one read-write transaction in flight at a time, carrying every
// write asked for while the one before it ran. WebKit runs a database's
// read-write transactions one at a time in creation order, so a transaction
// per file of a 53-photo send (and one per transfer row) put every later write
// of the page behind all of them: a Cancel's composition write, the composition
// write of newly picked photos (scratchpad/photo-batch/final/durability-1-repro,
// 50 sent, 3 more picked and sent, a reload 1.5 s later lost the 3).
//
// A fake transactionOn below records every read-write transaction as it is
// created and holds it until the test lets it commit (or aborts it).
type FakeTx = {
  scope: string;
  ops: string[];
  bytes: number;
  aborted: boolean;
  commit: () => void;
  abort: () => void;
};
const H = vi.hoisted(() => ({
  txs: [] as FakeTx[],
  data: new Map<string, Map<string, unknown>>(),
  table(name: string) {
    let m = H.data.get(name);
    if (!m) H.data.set(name, (m = new Map()));
    return m;
  },
  open: () => H.txs.filter((t) => !t.aborted && t.ops.length && !(t as {done?: boolean}).done)
}));
vi.mock('@/shared/browser', () => ({
  CLIPS: 'clips',
  TRANSFERS: 'transfers',
  transactionOn: (
    store: string,
    mode: string,
    run: (s: unknown) => {result?: unknown}
  ): Promise<unknown> =>
    Promise.resolve().then(() => {
      const t = H.table(store);
      if (mode === 'readonly') {
        const r = run({getAll: () => ({result: [...t.values()]}), get: (k: string) => ({result: t.get(k)})});
        return r.result;
      }
      const writes: (() => void)[] = [];
      let resolve!: (v: unknown) => void;
      const done = new Promise((r) => (resolve = r));
      const tx: FakeTx & {done?: boolean} = {
        scope: store,
        ops: [],
        bytes: 0,
        aborted: false,
        commit: () => {
          for (const w of writes) w();
          tx.done = true;
          resolve('ok');
        },
        abort: () => {
          tx.aborted = true;
          resolve(null);
        }
      };
      run({
        transaction: tx,
        put: (v: {key: string; bytes?: number}) => {
          tx.ops.push(`put:${v.key}`);
          tx.bytes += v.bytes ?? 0;
          writes.push(() => t.set(v.key, v));
          return {};
        },
        delete: (k: string) => {
          tx.ops.push(`del:${k}`);
          writes.push(() => t.delete(k));
          return {};
        }
      });
      H.txs.push(tx);
      return done;
    })
}));
vi.mock('@/shared/logging', () => ({cyclog: () => {}, setLogAutoShip: () => {}}));

import * as clipVault from '../audio/clipVault';
import * as rows from '../engine/transfers/rows';
import type {TransferRow} from '../engine/transfers/rows';

const MB = 1024 * 1024;
const flush = () => new Promise((r) => setTimeout(r, 0));
const file = (bytes: number) => ({size: bytes, type: 'image/jpeg'}) as unknown as Blob;
const park = (key: string, bytes: number, signal?: AbortSignal) =>
  clipVault.park(
    {key, sessionId: 's', blob: file(bytes), mime: 'image/jpeg', ts: Date.now(), transfer: true, attachment: true},
    {signal}
  );
const inFlight = () => H.txs.filter((t) => !t.aborted && !(t as {done?: boolean}).done);

// Let every transaction commit as it comes, one at a time, until none is left.
async function drainAll(scope: string): Promise<FakeTx[]> {
  const seen: FakeTx[] = [];
  for (let i = 0; i < 200; i++) {
    await flush();
    const open = inFlight().filter((t) => t.scope === scope);
    if (!open.length) break;
    expect(open, 'one transaction in flight at a time').toHaveLength(1);
    seen.push(open[0]);
    open[0].commit();
  }
  return seen;
}

describe('the clip vault writes in groups, one transaction at a time', () => {
  beforeEach(() => {
    H.txs.length = 0;
    H.data.clear();
  });

  test('53 photos parked at once: one transaction in flight, each carrying at most 8 MiB, in order', async () => {
    const sizes = Array.from({length: 53}, (_, i) => Math.round((1.3 + (i % 5) * 0.5) * MB));
    // the send's files are held (the worker holds every key it is still preparing)
    const unhold = clipVault.holding(() => new Set(sizes.map((_, i) => `p${i}`)), 'transfer');
    const parked = sizes.map((b, i) => park(`p${i}`, b));
    const groups = await drainAll('clips');
    expect(await Promise.all(parked)).toEqual(sizes.map((_, i) => `p${i}`));
    expect(groups.length, 'a handful of transactions, not one per file').toBeLessThan(53 / 2);
    for (const g of groups) expect(g.bytes).toBeLessThanOrEqual(8 * MB);
    expect(groups.flatMap((g) => g.ops)).toEqual(sizes.map((_, i) => `put:p${i}`));
    expect(H.table('clips').size).toBe(53);
    unhold();
  });

  test('a file bigger than a group goes alone; a release asked meanwhile goes in the next group', async () => {
    const big = park('big', 20 * MB);
    const small = park('small', 1 * MB);
    const gone = clipVault.release('old', 'test', {}, {byTransfer: true});
    const groups = await drainAll('clips');
    expect(groups.map((g) => g.ops)).toEqual([['put:big'], ['put:small', 'del:old']]);
    expect(await big).toBe('big');
    expect(await small).toBe('small');
    expect(await gone).toBe(true);
  });

  test('a park let go before its group is made copies nothing; a group whose every park is let go is aborted', async () => {
    const send = new AbortController();
    const first = park('a0', 2 * MB, send.signal);
    const group2 = [1, 2, 3, 4].map((i) => park(`a${i}`, 2 * MB, send.signal));
    const last = park('a5', 2 * MB, send.signal);
    const other = park('other', 1 * MB);
    await flush();
    const [g1] = inFlight();
    expect(g1.ops).toEqual(['put:a0']);
    g1.commit();
    expect(await first).toBe('a0');
    await flush();
    const [g2] = inFlight();
    expect(g2.ops).toEqual(['put:a1', 'put:a2', 'put:a3', 'put:a4']);
    send.abort(); // the send was cancelled while its second group was written
    expect(g2.aborted, 'the group of the cancelled send stops at once').toBe(true);
    expect(await Promise.all(group2)).toEqual([false, false, false, false]);
    const groups = await drainAll('clips');
    expect(await last, 'let go before its group: never copied').toBe(false);
    expect(groups.map((g) => g.ops), 'only the other file is copied after').toEqual([['put:other']]);
    expect(await other).toBe('other');
    expect([...H.table('clips').keys()]).toEqual(['a0', 'other']);
  });
});

const row = (key: string): TransferRow => ({
  key,
  sessionId: 's',
  kind: 'upload',
  blobKey: key,
  size: 1,
  mime: 'image/jpeg',
  sha256: '',
  chunk: 262144,
  acked: [],
  state: 'queued',
  attempts: 0,
  createdAt: Date.now(),
  updatedAt: Date.now()
});

describe('the transfer rows write in groups, one transaction at a time', () => {
  beforeEach(() => {
    H.txs.length = 0;
    H.data.clear();
  });

  test('a row per file and a progress write per chunk answer: one transaction in flight, the rest in the next', async () => {
    const r0 = row('r0');
    const first = rows.put(r0);
    await flush();
    expect(inFlight().map((t) => t.ops)).toEqual([['put:r0']]);
    const later = [1, 2, 3, 4, 5].map((i) => rows.put(row(`r${i}`)));
    for (let n = 0; n < 20; n++) {
      r0.acked = [...r0.acked, n];
      void rows.put(r0);
    }
    rows.remove('r5');
    await flush();
    expect(inFlight(), 'nothing more is written while one is in flight').toHaveLength(1);
    const groups = await drainAll('transfers');
    expect(groups.map((g) => g.ops)).toEqual([
      ['put:r0'],
      ['put:r1', 'put:r2', 'put:r3', 'put:r4', 'del:r5', 'put:r0']
    ]);
    expect(await first).toBe(true);
    expect(await Promise.all(later)).toEqual([true, true, true, true, true]);
    expect((H.table('transfers').get('r0') as TransferRow).acked).toHaveLength(20);
    expect(H.table('transfers').has('r5')).toBe(false);
  });

  test('a group whose every row is removed while it is written (a cancelled send) is aborted; the next deletes them', async () => {
    const keep = rows.put(row('keep'));
    const mine = ['c1', 'c2'].map((k) => rows.put(row(k)));
    await flush();
    inFlight()[0].commit();
    expect(await keep).toBe(true);
    await flush();
    const [g] = inFlight();
    expect(g.ops).toEqual(['put:c1', 'put:c2']);
    rows.remove('c1');
    expect(g.aborted, 'one of its rows is still wanted').toBe(false);
    rows.remove('c2');
    expect(g.aborted, 'nothing in it is wanted any more').toBe(true);
    expect(await Promise.all(mine)).toEqual([false, false]);
    const groups = await drainAll('transfers');
    expect(groups.map((t) => t.ops)).toEqual([['del:c1', 'del:c2']]);
    expect([...H.table('transfers').keys()]).toEqual(['keep']);
  });
});
