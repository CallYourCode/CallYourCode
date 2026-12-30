import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

// Who owns the box's composition row once a send from it is pressed, checked
// against IndexedDB's own ordering rule: read-write transactions over a common
// store run one at a time, in the order they were created, whatever the page
// has or has not heard back. A fake IndexedDB below keeps exactly that rule and
// lets each test hold, release or abort any transaction, so interleavings that
// depend on timing in a browser are fixed here.
//
// The rule the app keeps (a tab killed at any point holds each message either
// in the box or as a send, never both and never neither), checked after every
// commit of every test: a send whose intent row is on disk has none of its
// photos in the composition row; a send not on disk (and not cancelled) has
// all of them there once they were first written. Before: 50 sent, then 3
// more, and a reload once both rows were on disk found the 3 (Chromium) or all
// 53 (WebKit) back in the box as well (scratchpad/photo-batch/overlap).

const H = vi.hoisted(() => {
  const KEYS: Record<string, string> = {compositions: 'sessionId', intents: 'id', clips: 'key'};
  const data = new Map<string, Map<string, unknown>>();
  const table = (name: string) => {
    let m = data.get(name);
    if (!m) data.set(name, (m = new Map()));
    return m;
  };
  type Tx = {
    n: number;
    scope: string[];
    work: FakeReq[];
    held: boolean;
    state: 'pending' | 'committed' | 'aborted';
    resolve: (v: unknown) => void;
    ret?: FakeReq;
  };
  class FakeReq {
    result: unknown = undefined;
    onsuccess: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private ls: (() => void)[] = [];
    constructor(
      public transaction: Tx,
      private exec: () => unknown
    ) {}
    addEventListener(type: string, f: () => void) {
      if (type === 'success') this.ls.push(f);
    }
    fire() {
      this.result = this.exec();
      for (const f of this.ls) f();
      this.onsuccess?.();
    }
  }
  const all: Tx[] = [];
  let n = 0;
  const h = {
    data,
    table,
    all,
    holdIf: (_scope: string[]) => false as boolean,
    onCommit: (_tx: Tx) => {},
    pending: () => all.filter((t) => t.state === 'pending'),
    reset() {
      data.clear();
      all.length = 0;
      n = 0;
      h.holdIf = () => false;
      h.onCommit = () => {};
    },
    run(tx: Tx) {
      while (tx.work.length) tx.work.shift()!.fire();
      tx.state = 'committed';
      h.onCommit(tx);
      tx.resolve(tx.ret?.result);
    },
    pump() {
      for (let progressed = true; progressed;) {
        progressed = false;
        for (const tx of all) {
          if (tx.state !== 'pending' || tx.held) continue;
          const blocked = all.some(
            (o) => o.n < tx.n && o.state === 'pending' && o.scope.some((s) => tx.scope.includes(s))
          );
          if (blocked) continue;
          h.run(tx);
          progressed = true;
        }
      }
    },
    release(tx: Tx) {
      tx.held = false;
      h.pump();
    },
    abort(tx: Tx) {
      tx.work.length = 0;
      tx.state = 'aborted';
      tx.resolve(null);
      h.pump();
    },
    transactionOn(
      store: string | string[],
      _mode: string,
      run: (s: unknown, tx: unknown) => FakeReq
    ): Promise<unknown> {
      const scope = Array.isArray(store) ? store : [store];
      return Promise.resolve().then(() => {
        const tx: Tx = {
          n: ++n,
          scope,
          work: [],
          held: h.holdIf(scope),
          state: 'pending',
          resolve: () => {}
        };
        const req = (exec: () => unknown) => {
          const r = new FakeReq(tx, exec);
          tx.work.push(r);
          return r;
        };
        const objectStore = (name: string) => ({
          get: (k: string) => req(() => table(name).get(k)),
          getAll: () => req(() => [...table(name).values()]),
          count: () => req(() => table(name).size),
          put: (v: Record<string, unknown>) =>
            req(() => (table(name).set(v[KEYS[name]] as string, v), v[KEYS[name]])),
          delete: (k: string) => req(() => void table(name).delete(k))
        });
        const done = new Promise((r) => (tx.resolve = r));
        tx.ret = run(objectStore(scope[0]), {objectStore});
        all.push(tx);
        queueMicrotask(() => h.pump());
        return done;
      });
    }
  };
  return h;
});
vi.mock('@/shared/browser', async (orig) => ({
  ...(await orig<typeof import('../shared/browser')>()),
  transactionOn: H.transactionOn
}));
import * as intents from '../engine/intents';
import {createComposerVaultBridge} from '../features/composer/persistence/vaultBridge';
import type {ComposerBlock, VoiceClip} from '../features/composer/components/messageComposer';

let seq = 0;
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
const photos = (tag: string, k: number) =>
  Array.from({length: k}, (_, i) => photo(`${tag}${i}.JPG`));
const voice = (name: string): ComposerBlock =>
  ({
    kind: 'voice',
    clip: {durationS: 1, text: name, blob: null} as VoiceClip,
    staged: {
      file: new File(['v'], name, {type: 'audio/webm'}),
      upload: null,
      progress: 0,
      done: true,
      error: null,
      durationS: 1
    }
  }) as ComposerBlock;
const nameOf = (b: ComposerBlock) =>
  b.kind === 'attach' || b.kind === 'voice' ? (b.staged as {file: File}).file.name : '';

// The composition row's files, as on the fake disk.
const rowNames = (): string[] | null => {
  const r = H.table('compositions').get('s1') as
    {blocks: {kind: string; file?: File; clip?: VoiceClip}[]} | undefined;
  return r ? r.blocks.map((b) => (b.file ? b.file.name : (b.clip?.text ?? b.kind))) : null;
};

type Sent = {cid: string; names: string[]; open: (ok?: boolean) => void; cancelled: boolean};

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
  const sends: Sent[] = [];
  const violations: string[] = [];
  const firstWritten = new Set<string>();
  // the rule, after every commit
  H.onCommit = () => {
    const row = new Set(rowNames() ?? []);
    for (const s of sends) {
      const durable = H.table('intents').has(s.cid);
      if (durable) {
        const both = s.names.filter((x) => row.has(x));
        if (both.length) violations.push(`${s.cid} on disk and in the box: ${both.join(',')}`);
      } else if (!s.cancelled) {
        if (s.names.every((x) => row.has(x))) firstWritten.add(s.cid);
        else if (firstWritten.has(s.cid))
          violations.push(`${s.cid} neither on disk nor in the box`);
      }
    }
  };
  // what the composer's onBlocks does on every change
  const set = (next: ComposerBlock[]) => {
    blocks = next;
    void vb.persistComposition('s1');
  };
  // Send: the box's blocks go into a send-files intent whose row waits for its
  // files (the gate), with the bridge's alongside; then the box clears.
  const send = (): Sent => {
    const names = blocks.map(nameOf);
    const cid = `cid-${++seq}`;
    let gate!: (ok: boolean) => void;
    const after = new Promise<boolean>((r) => (gate = r));
    const alongside = vb.sentAlongside('s1');
    intents.put(
      {id: cid, engineKey: 'ws://e/ws', sessionId: 'ws://e/ws|s1', kind: 'send-files', payload: {}},
      {after, alongside}
    );
    const s: Sent = {cid, names, open: (ok = true) => gate(ok), cancelled: false};
    sends.push(s);
    set([]);
    return s;
  };
  const cancel = (s: Sent) => {
    s.cancelled = true;
    intents.remove(s.cid);
  };
  return {vb, set, send, cancel, violations, blocks: () => blocks};
}

// every queued write has run (writes are spaced by the bridge's write gap)
const settle = async () => {
  for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(400);
};
const sendTxs = () =>
  H.pending().filter((t) => t.scope.includes('intents') && t.scope.length === 3);

describe('the composition row against overlapping sends, at IndexedDB commit order', () => {
  beforeEach(() => {
    H.reset();
    intents.__resetForTest();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  test('50 then 3: both send transactions created before either is heard back, a row write created between them', async () => {
    const r = rig();
    r.set(photos('A', 5));
    await settle();
    const a = r.send();
    await settle();
    r.set(photos('B', 2));
    await settle();
    expect(rowNames()).toEqual([
      'A0.JPG',
      'A1.JPG',
      'A2.JPG',
      'A3.JPG',
      'A4.JPG',
      'B0.JPG',
      'B1.JPG'
    ]);
    const b = r.send();
    await settle();
    H.holdIf = (scope) => scope.includes('intents') && scope.length === 3;
    a.open();
    await settle();
    const extra = photo('C.JPG');
    r.set([extra]); // a row write created after A's transaction
    await settle();
    b.open();
    await settle();
    r.set([]); // and one after B's
    await settle();
    const [ta, tb] = sendTxs();
    expect(sendTxs()).toHaveLength(2);
    H.release(ta);
    await settle();
    H.release(tb);
    await settle();
    expect(r.violations).toEqual([]);
    expect(H.table('intents').has(a.cid) && H.table('intents').has(b.cid)).toBe(true);
    expect(rowNames()).toBeNull();
  });

  test('a box save that began before a send transaction was created is decided at its own commit', async () => {
    const r = rig();
    r.set(photos('A', 3));
    await settle();
    const a = r.send();
    await settle();
    // the save starts (its recordings and room are prepared first) and, in the
    // same turn, the send's files finish parking: its transaction is created
    // before the save's own
    r.set([photo('N.JPG')]);
    a.open();
    await settle();
    expect(r.violations).toEqual([]);
    expect(rowNames()).toEqual(['N.JPG']);
  });

  test('a send transaction that aborts: rows written after it keep its photos, nothing lost at any commit', async () => {
    const r = rig();
    r.set(photos('A', 3));
    await settle();
    const a = r.send();
    await settle();
    r.set(photos('B', 2));
    await settle();
    const b = r.send();
    await settle();
    H.holdIf = (scope) => scope.includes('intents') && scope.length === 3;
    a.open();
    b.open();
    await settle();
    const [ta, tb] = sendTxs();
    a.cancelled = false;
    H.abort(ta); // A's row never reaches disk: its photos must stay in the box
    await settle();
    H.release(tb);
    await settle();
    expect(r.violations).toEqual([]);
    expect(H.table('intents').has(a.cid)).toBe(false);
    expect(rowNames()).toEqual(['A0.JPG', 'A1.JPG', 'A2.JPG']);
    // once the engine takes the in-memory send, the draft goes
    r.vb.dropDraft('s1');
    await settle();
    expect(rowNames()).toBeNull();
  });

  test('cancelled before its transaction exists, and while it commits: its photos leave, new ones stay', async () => {
    const r = rig();
    r.set(photos('A', 3));
    await settle();
    const a = r.send();
    await settle();
    r.set([photo('N.JPG')]);
    await settle();
    r.cancel(a);
    await settle();
    expect(rowNames()).toEqual(['N.JPG']);
    const b = r.send();
    await settle();
    H.holdIf = (scope) => scope.includes('intents') && scope.length === 3;
    b.open();
    await settle();
    const [tb] = sendTxs();
    r.cancel(b); // the user cancels while its transaction is committing
    H.release(tb);
    await settle();
    expect(r.violations).toEqual([]);
    expect(rowNames()).toBeNull();
    // photos picked and removed later stay removed
    r.set([photo('X.JPG')]);
    await settle();
    r.set([]);
    await settle();
    expect(rowNames()).toBeNull();
  });

  test("recordings: a send's own parked copy goes with it, a recording made after the press stays", async () => {
    const r = rig();
    const v1 = voice('first take');
    r.set([v1, photo('A.JPG')]);
    await settle();
    const k1 = r.vb.vaultKeyOf.get((v1 as {staged: {file: File}}).staged.file)!;
    expect(H.table('clips').has(k1)).toBe(true);
    const a = r.send();
    await settle();
    const v2 = voice('second take');
    r.set([v2]);
    await settle();
    const k2 = r.vb.vaultKeyOf.get((v2 as {staged: {file: File}}).staged.file)!;
    expect(rowNames()).toEqual(['first take', 'A.JPG', 'second take']);
    a.open();
    await settle();
    expect(r.violations).toEqual([]);
    expect(H.table('clips').has(k1)).toBe(false);
    expect(H.table('clips').has(k2)).toBe(true);
    expect(rowNames()).toEqual(['second take']);
  });

  test('a send whose row lands while the box still holds its blocks (a text send) is not saved back', async () => {
    const r = rig();
    const blocks = photos('T', 2);
    r.set(blocks);
    await settle();
    const alongside = r.vb.sentAlongside('s1');
    intents.put(
      {
        id: 'cid-text',
        engineKey: 'ws://e/ws',
        sessionId: 'ws://e/ws|s1',
        kind: 'send-text',
        payload: {}
      },
      {alongside}
    );
    await settle(); // landed; the box has not cleared yet
    void r.vb.persistComposition('s1');
    await settle();
    expect(rowNames()).toBeNull();
    r.set([]);
    await settle();
    expect(rowNames()).toBeNull();
  });

  test('a send dropped and then retried (its HEIC conversion) is owed again', async () => {
    const r = rig();
    r.set([photo('A.JPG')]);
    await settle();
    const alongside = r.vb.sentAlongside('s1');
    r.set([]);
    await settle();
    alongside.claim?.('cid-retry');
    await settle();
    expect(rowNames()).toEqual(['A.JPG']);
    alongside.dropped?.();
    await settle();
    expect(rowNames()).toBeNull();
    alongside.claim?.('cid-retry');
    await settle();
    expect(rowNames()).toEqual(['A.JPG']);
  });

  // WebKit runs every read-write transaction of the database one at a time in
  // the order they were created. A Cancel while the send's files were still
  // parking wrote the row without them only after a sweep read and behind the
  // cancel's own cleanup writes; a reload 200 ms after the tap found all 53
  // photos in the box again (scratchpad/photo-batch/final/durability-1-repro).
  test('a cancel while its files park: the first transaction the cancel makes takes its photos out of the row', async () => {
    const r = rig();
    r.set(photos('A', 3));
    await settle();
    const a = r.send();
    await settle();
    expect(rowNames()).toEqual(['A0.JPG', 'A1.JPG', 'A2.JPG']);
    // a file of the send being parked: its transaction is in flight
    H.holdIf = () => true;
    void H.transactionOn('clips', 'readwrite', (s) =>
      (s as {put: (v: unknown) => unknown}).put({key: 'park-in-flight'}) as never
    );
    await vi.advanceTimersByTimeAsync(0);
    const [park] = H.pending();
    const before = H.all.length;
    r.cancel(a);
    // the cancel's own cleanup (transfer rows, parked bytes), right after it
    void H.transactionOn('clips', 'readwrite', (s) =>
      (s as {delete: (k: string) => unknown}).delete('park-in-flight') as never
    );
    await vi.advanceTimersByTimeAsync(0);
    const first = H.all.filter((t) => t.n > before).sort((x, y) => x.n - y.n)[0];
    expect(first.scope, 'the first write of the cancel').toContain('compositions');
    H.holdIf = () => false;
    H.release(park);
    H.release(first);
    // nothing after it has run: a reload now holds no cancelled photo
    expect(H.all.filter((t) => t.n > first.n && t.state === 'committed')).toEqual([]);
    expect(rowNames()).toBeNull();
    for (const t of H.pending()) H.release(t);
    await settle();
    expect(r.violations).toEqual([]);
    expect(rowNames()).toBeNull();
    expect(H.table('intents').has(a.cid)).toBe(false);
  });
});
