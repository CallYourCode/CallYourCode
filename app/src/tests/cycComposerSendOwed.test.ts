import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
const {rows} = vi.hoisted(() => ({rows: new Map<string, {blocks: {file?: File}[]}>()}));
// The composition store, in memory.
vi.mock('../features/composer/persistence/vault', () => ({
  get: async (id: string) => rows.get(id) ?? null,
  save: async (id: string, blocks: {file?: File}[], saved?: (ok: boolean) => void) => {
    const prev = rows.get(id) ?? null;
    rows.set(id, {blocks});
    saved?.(true);
    return prev;
  },
  drop: async (id: string) => {
    rows.delete(id);
  },
  holding: () => {},
  list: async () => [...rows.values()]
}));
import {createComposerVaultBridge} from '../features/composer/persistence/vaultBridge';
import type {ComposerBlock} from '../features/composer/components/messageComposer';
import {COMPOSITIONS} from '../shared/browser';

// Who cleans up the box's composition row once a send from it is pressed. The
// box clears the moment a send is dispatched; the send's intent row lands only
// once every file is parked (seconds for 53 photos). Until it lands the row
// keeps the send's blocks (a reload then finds them in the box); after, the
// row mirrors what is left, on every way the send can end: landed, dropped
// (cancelled while parking, refused), aborted (its transaction failed). A
// counter that only the landing decremented stayed up after a cancel: the
// cancelled batch and photos removed later came back after a reload
// (scratchpad/photo-batch/handoff, verifier B2).

const photo = (name: string): ComposerBlock =>
  ({
    kind: 'attach',
    staged: {
      file: new File(['x'], name, {type: 'image/jpeg'}),
      upload: null,
      progress: 0,
      done: true,
      error: null
    }
  }) as ComposerBlock;

const names = (id = 's1') => rows.get(id)?.blocks.map((b) => b.file?.name) ?? null;

function rig() {
  let blocks: ComposerBlock[] = [];
  const box = {
    getBlocks: () => blocks,
    setBlocks: (b: ComposerBlock[]) => (blocks = b),
    getDraft: () => '',
    setDraft: () => {}
  };
  const vb = createComposerVaultBridge({box: () => box as never});
  vb.loadDraft('s1');
  const set = async (next: ComposerBlock[]) => {
    blocks = next;
    // what the composer's onBlocks does on every change, then every queued
    // write has run
    await vb.persistComposition('s1');
    await vi.advanceTimersByTimeAsync(5_000);
  };
  // The intent queue's side of a send (intents.put / save): claim, the
  // transaction running `run`, then landed or aborted; or dropped unwritten.
  const send = () => {
    const a = vb.sentAlongside('s1');
    a.claim?.();
    return {
      land: () => {
        a.run({
          objectStore: (name: string) => ({
            put: (rec: {sessionId: string; blocks: {file?: File}[]}) =>
              name === COMPOSITIONS && rows.set(rec.sessionId, {blocks: rec.blocks}),
            delete: (k: string) => name === COMPOSITIONS && rows.delete(k)
          })
        } as never);
        a.landed?.();
      },
      abort: () => a.aborted?.(),
      drop: () => a.dropped?.(),
      reclaim: () => a.claim?.()
    };
  };
  return {vb, set, send, blocks: () => blocks};
}

// Every queued composition write has run (they are spaced by the bridge's
// write gap, on fake timers here).
const settle = () => vi.advanceTimersByTimeAsync(5_000);

describe('the composition a send from the box leaves on disk', () => {
  beforeEach(() => {
    rows.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  test('stays whole while the send is not on disk, and goes when it lands', async () => {
    const {set, send} = rig();
    const A = photo('A.JPG');
    const B = photo('B.JPG');
    await set([A, B]);
    const s = send();
    await set([]); // the box clears at the send
    expect(names(), 'a reload now finds both in the box').toEqual(['A.JPG', 'B.JPG']);
    s.land();
    expect(names(), 'landed: resumable as a send, not a draft').toBeNull();
    await settle();
    expect(names()).toBeNull();
  });

  test('a send whose row lands while the box still holds its blocks (a text send) is not saved back as a draft', async () => {
    const {set, send, vb} = rig();
    const A = photo('A.JPG');
    await set([A]);
    const s = send();
    s.land(); // the box clears only after the write has settled
    await vb.persistComposition('s1');
    await settle();
    expect(names()).toBeNull();
    await set([]);
    expect(names()).toBeNull();
  });

  test('cancelled before its row landed: the cancelled photos leave the row', async () => {
    const {set, send} = rig();
    await set([photo('A.JPG'), photo('B.JPG')]);
    const s = send();
    await set([]);
    s.drop();
    await settle();
    expect(names(), 'a reload after the cancel finds an empty box').toBeNull();
  });

  test('after a cancel, photos picked and removed by hand stay removed', async () => {
    const {set, send} = rig();
    await set([photo('A.JPG')]);
    const s = send();
    await set([]);
    s.drop();
    await settle();
    const C = photo('C.JPG');
    const D = photo('D.JPG');
    await set([C, D]);
    expect(names()).toEqual(['C.JPG', 'D.JPG']);
    await set([D]);
    await set([]);
    await settle();
    expect(names()).toBeNull();
  });

  test('new photos added while a send is owed: kept with it, and alone once it lands or drops', async () => {
    for (const end of ['land', 'drop'] as const) {
      rows.clear();
      const {set, send} = rig();
      await set([photo('A.JPG')]);
      const s = send();
      await set([]);
      const C = photo('C.JPG');
      await set([C]);
      expect(names()).toEqual(['A.JPG', 'C.JPG']);
      if (end === 'land') s.land();
      else s.drop();
      await settle();
      expect(names(), `after ${end}`).toEqual(['C.JPG']);
    }
  });

  test('a photo added and removed again while a send is owed does not come back', async () => {
    const {set, send} = rig();
    await set([photo('A.JPG')]);
    const s = send();
    await set([]);
    await set([photo('C.JPG')]);
    await set([]);
    expect(names()).toEqual(['A.JPG']);
    s.land();
    await settle();
    expect(names()).toBeNull();
  });

  test('overlapping sends: each landing takes only its own blocks, in either order', async () => {
    for (const order of [
      [0, 1],
      [1, 0]
    ]) {
      rows.clear();
      const {set, send} = rig();
      await set([photo('A.JPG'), photo('B.JPG')]);
      const first = send();
      await set([]);
      await set([photo('C.JPG')]);
      const second = send();
      await set([]);
      expect(names()).toEqual(['A.JPG', 'B.JPG', 'C.JPG']);
      const sends = [first, second];
      sends[order[0]].land();
      expect(names()).toEqual(order[0] === 0 ? ['C.JPG'] : ['A.JPG', 'B.JPG']);
      sends[order[1]].land();
      expect(names()).toBeNull();
      await settle();
      expect(names()).toBeNull();
    }
  });

  test('a failed transaction keeps the blocks on disk until the engine takes the send', async () => {
    const {vb, set, send} = rig();
    await set([photo('A.JPG')]);
    const s = send();
    await set([]);
    s.abort();
    await settle();
    expect(names(), 'the send is in this page only: a reload keeps it in the box').toEqual([
      'A.JPG'
    ]);
    vb.dropDraft('s1');
    await settle();
    expect(names()).toBeNull();
  });

  test('a send dropped and then retried (its HEIC conversion) is owed again', async () => {
    const {set, send} = rig();
    await set([photo('A.JPG')]);
    const s = send();
    await set([]);
    s.drop();
    await settle();
    expect(names()).toBeNull();
    s.reclaim();
    await settle();
    expect(names()).toEqual(['A.JPG']);
    s.land();
    await settle();
    expect(names()).toBeNull();
  });
});
