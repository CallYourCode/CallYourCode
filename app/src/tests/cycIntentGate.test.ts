import {beforeEach, describe, expect, test, vi} from 'vitest';
const {disk} = vi.hoisted(() => ({disk: [] as {id: string; state: string; attempts: number}[]}));
// The intents store on "disk": every put is recorded as it lands.
vi.mock('@/shared/browser', async (orig) => ({
  ...(await orig<typeof import('../shared/browser')>()),
  transactionOn: (_store: string | string[], _mode: string, run: (s: any, tx: any) => unknown) =>
    Promise.resolve().then(() => {
      run(
        {
          put: (v: any) => disk.push({id: v.id, state: v.state, attempts: v.attempts}),
          delete: () => ({})
        },
        {objectStore: () => ({delete: () => ({})})}
      );
      return 'ok';
    })
}));
import * as intents from '../engine/intents';

// A send-files intent's row reaches disk only after every file's bytes and
// transfer row have (its `after`). The drain marks the row inflight and counts
// its attempts while the files are still parking; those saves wrote the row at
// once, so a reload in that window found an intent naming files that were never
// parked and failed the send: "22 files are no longer on this device" for a
// reload 1 s after Send of 53 photos (scratchpad/photo-batch/handoff).

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('a gated intent row', () => {
  beforeEach(() => {
    intents.__resetForTest();
    disk.length = 0;
  });
  test('stays off disk, whatever is saved meanwhile, until its gate opens; then lands with its latest state', async () => {
    let open!: (v: boolean) => void;
    const gate = new Promise<boolean>((r) => (open = r));
    let alongside = 0;
    intents.put(
      {
        id: 'cid-1',
        engineKey: 'ws://e/ws',
        sessionId: 'ws://e/ws|p',
        kind: 'send-files',
        payload: {}
      },
      {after: gate, alongside: {stores: [], run: () => alongside++}}
    );
    intents.setState('cid-1', 'inflight');
    intents.noteAttempt('cid-1');
    intents.noteAttempt('cid-1');
    intents.setState('cid-1', 'queued');
    await flush();
    expect(disk).toEqual([]);
    expect(alongside).toBe(0);
    open(true);
    await flush();
    expect(disk[0]?.id).toBe('cid-1');
    expect(alongside).toBe(1);
    expect(disk[disk.length - 1]).toEqual({id: 'cid-1', state: 'queued', attempts: 2});
    // the saves made while the gate held are ONE write after it, not four
    expect(disk.length).toBeLessThanOrEqual(2);
    await expect(intents.committed('cid-1')).resolves.toBe(true);
  });
  test('a row with no gate is written at once, as before', async () => {
    intents.put({
      id: 'cid-2',
      engineKey: 'ws://e/ws',
      sessionId: 'ws://e/ws|p',
      kind: 'send-text',
      payload: {}
    });
    intents.setState('cid-2', 'inflight');
    await flush();
    expect(disk.map((d) => d.state)).toEqual(['inflight', 'inflight']);
  });
  test('a gated row removed before its gate opens never reaches disk', async () => {
    let open!: (v: boolean) => void;
    const gate = new Promise<boolean>((r) => (open = r));
    intents.put(
      {
        id: 'cid-3',
        engineKey: 'ws://e/ws',
        sessionId: 'ws://e/ws|p',
        kind: 'send-files',
        payload: {}
      },
      {after: gate}
    );
    intents.noteAttempt('cid-3');
    intents.remove('cid-3');
    open(true);
    await flush();
    expect(disk.filter((d) => d.id === 'cid-3')).toEqual([]);
  });
});
