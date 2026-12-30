import {describe, expect, test, vi} from 'vitest';

// THE OUTGOING ATTACHMENTS OF ONE MESSAGE CANNOT EVICT EACH OTHER FROM THE VAULT.
//
// The real transfer worker and the real clipVault, over an in-memory stand-in
// for IndexedDB (jsdom has none): one Map per object store, so the transfer
// rows and the parked bytes are both real records. Each attachment is parked
// in the vault, then hashed (seconds per GiB), then its transfer row is
// written. A sibling parked inside that window runs the vault's cap sweep; the
// first file's bytes must be held through it, or its transfer later finds
// nothing to send.
const dbs = new Map<string, Map<string, Record<string, unknown>>>();
const dbOf = (name: string) => {
  let m = dbs.get(name);
  if (!m) dbs.set(name, (m = new Map()));
  return m;
};
vi.mock('@/shared/browser', () => ({
  CLIPS: 'clips',
  TRANSFERS: 'transfers',
  transactionOn: async (store: string, _mode: string, run: (s: unknown) => unknown) => {
    const db = dbOf(store);
    const fake = {
      getAll: () => ({result: [...db.values()]}),
      get: (k: string) => ({result: db.get(k)}),
      put: (r: {key: string}) => {
        db.set(r.key, r as unknown as Record<string, unknown>);
        return {result: r.key};
      },
      delete: (k: string) => {
        db.delete(k);
        return {result: undefined as unknown};
      }
    };
    return (run(fake) as {result: unknown}).result;
  }
}));
vi.mock('../features/media/imageCache', () => ({
  putImage: vi.fn(),
  cachedImageUrl: vi.fn(async () => null)
}));
vi.mock('../engine/sync/drain', () => ({fail: () => {}, kick: () => {}}));

import * as clipVault from '../audio/clipVault';
import {enqueue, enqueued, heldKeys, __resetForTest} from '../engine/transfers/worker';

const MB = 1024 * 1024;

// A blob that reports `size` and whose slices read back one small buffer. The
// first read of a slice waits on `gate` when one is given: the hash of this
// file is still running while the test parks its sibling.
function bigBlob(size: number, gate?: Promise<void>): Blob {
  const slice = (): Blob =>
    ({
      size: 1,
      type: 'video/quicktime',
      arrayBuffer: async () => {
        if (gate) await gate;
        return new Uint8Array(1).buffer;
      }
    }) as unknown as Blob;
  return {size, type: 'video/quicktime', slice} as unknown as Blob;
}

describe('outgoing attachments in the clip vault', () => {
  test('a file still hashing is held: its sibling parking over the vault cap cannot evict it', async () => {
    dbs.clear();
    __resetForTest();
    const unhold = clipVault.holding(() => heldKeys(), 'transfer');
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const sid = 'ws://vault-hold.test:9000/ws|p1';

    // file 1 (70 MB): parked, then hashing, held open by the gate
    enqueue(bigBlob(70 * MB, gate), {key: 'f1', sessionId: sid, kind: 'upload', ownerCid: 'm1'});
    await vi.waitFor(() => expect(dbOf('clips').has('f1')).toBe(true));
    expect(dbOf('transfers').has('f1'), 'file 1 row is not written while it hashes').toBe(false);

    // file 2 (70 MB) of the same message parks: 140 MB is over the 120 MB cap.
    // (Its hash waits for file 1's: one file is hashed at a time.)
    enqueue(bigBlob(70 * MB), {key: 'f2', sessionId: sid, kind: 'upload', ownerCid: 'm1'});
    await vi.waitFor(() => expect(dbOf('clips').has('f2')).toBe(true));
    expect(dbOf('clips').has('f1'), "file 1's bytes were evicted by its sibling's park").toBe(true);

    open();
    expect(await enqueued('f1')).toBe(true);
    expect(await enqueued('f2')).toBe(true);
    expect(dbOf('transfers').has('f1')).toBe(true);
    expect(dbOf('transfers').has('f2')).toBe(true);
    expect(dbOf('clips').has('f2')).toBe(true);
    expect((await clipVault.get('f1'))?.bytes).toBe(70 * MB);
    unhold();
  });
});
