import {describe, expect, test, vi} from 'vitest';
const {rows} = vi.hoisted(() => ({rows: new Map<string, {blocks: unknown[]}>()}));
// The composition store, in memory.
vi.mock('../features/composer/persistence/vault', () => ({
  get: async (id: string) => rows.get(id) ?? null,
  save: async (id: string, blocks: unknown[]) => {
    const prev = rows.get(id) ?? null;
    rows.set(id, {blocks});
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

// The box clears the moment a send is dispatched; the send's intent row (and,
// in the same transaction, the deletion of the box's composition row) lands
// only once every file is parked and hashed: seconds for 53 photos. The clear's
// own empty write dropped the composition at once, so a reload in between held
// the photos neither in the box nor as a send (scratchpad/photo-batch/handoff,
// wip-53-sendreload1s: 22 of 53 lost).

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

describe('a composition sent from the box', () => {
  test('stays on disk until the send it went into is on disk', async () => {
    let blocks: ComposerBlock[] = [];
    const box = {
      getBlocks: () => blocks,
      setBlocks: (b: ComposerBlock[]) => (blocks = b),
      getDraft: () => '',
      setDraft: () => {}
    };
    const vb = createComposerVaultBridge({box: () => box as never});
    vb.loadDraft('s1');
    blocks = [photo('IMG_1.JPG'), photo('IMG_2.JPG')];
    await vb.persistComposition('s1');
    expect(rows.get('s1')?.blocks).toHaveLength(2);

    // Send: the alongside is made for the intent's gated write; the box clears
    const alongside = vb.sentAlongside('s1');
    blocks = [];
    await vb.persistComposition('s1');
    expect(rows.get('s1')?.blocks, 'the composition outlives the box clear').toHaveLength(2);

    // the intent row lands: its transaction deletes the composition row
    const deleted: string[] = [];
    alongside.run({objectStore: () => ({delete: (k: string) => deleted.push(k)})} as never);
    expect(deleted).toContain('s1');
    rows.delete('s1');

    // from here an empty box drops as before
    blocks = [photo('IMG_3.JPG')];
    await vb.persistComposition('s1');
    blocks = [];
    await vb.persistComposition('s1');
    expect(rows.has('s1')).toBe(false);
  });
});
