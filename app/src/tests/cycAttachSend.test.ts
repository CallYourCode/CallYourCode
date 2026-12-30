import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

// File and image attachments over the persisted transfer queue (Lane A). The
// worker itself is proven in cycTransferWorker.test.ts; here the SEND path
// around it: one bubble and one durable intent per message, one transfer row
// per file, the wire only once every row is done, a definitive failure when
// any row is refused, and a reload that rebuilds rows and intent.

const shared = vi.hoisted(() => ({
  vault: new Map<string, {blob: Blob; mime: string}>(),
  previews: [] as string[],
  abandoned: [] as string[],
  settled: [] as string[],
  copies: [] as string[],
  rows: new Map<string, import('../engine/transfers/rows').TransferRow>(),
  resultHandlers: [] as ((row: import('../engine/transfers/rows').TransferRow) => void)[],
  // Keys a test holds in the real worker's enqueue gap: `enqueue` has returned
  // but the row is not written yet.
  enqueuing: new Set<string>()
}));
vi.mock('../audio/clipVault', () => ({
  park: vi.fn(async () => 'k'),
  release: vi.fn(async () => {}),
  update: vi.fn(async () => {}),
  get: vi.fn(async (key: string) => shared.vault.get(key)),
  list: vi.fn(async () => []),
  holding: vi.fn(() => () => {})
}));

vi.mock('@/features/composer/localUploadUrls', () => ({
  rememberLocalUpload: (id: string): void => {
    shared.previews.push(id);
  },
  // Mirrors the real alias: the engine uploadId joins the record only when
  // the transfer key's preview is still held (same object URL, no re-mint).
  aliasLocalUpload: (fromId: string, toId: string): boolean => {
    if (!shared.previews.includes(fromId)) return false;
    shared.previews.push(toId);
    return true;
  },
  localUploadUrl: (): undefined => undefined,
  localUploadFile: (): undefined => undefined,
  engineCopyReady: (key: string, src: string): void => {
    shared.copies.push(`${key} => ${src}`);
  },
  noEngineCopy: (key: string): void => {
    shared.copies.push(`${key} => none`);
  },
  settleLocalUpload: (id: string): void => {
    shared.settled.push(id);
  },
  abandonLocalUpload: (id: string, instead?: string): void => {
    shared.abandoned.push(instead ? `${id} => ${instead}` : id);
  }
}));

// An in-memory worker: enqueue writes a queued row; tests flip rows and fire
// the result handlers the way the real worker does.
vi.mock('../engine/transfers/worker', () => ({
  enqueue: vi.fn(
    (
      blob: Blob,
      meta: {
        key: string;
        sessionId: string;
        kind: 'upload' | 'user-audio';
        mime?: string;
        name?: string;
        durationS?: number;
        ownerCid?: string;
      }
    ) => {
      const now = Date.now();
      shared.rows.set(meta.key, {
        key: meta.key,
        sessionId: meta.sessionId,
        kind: meta.kind,
        blobKey: meta.key,
        size: blob.size,
        mime: meta.mime ?? blob.type,
        name: meta.name,
        durationS: meta.durationS,
        ownerCid: meta.ownerCid,
        sha256: 'x',
        chunk: 262144,
        acked: [],
        state: 'queued',
        attempts: 0,
        createdAt: now,
        updatedAt: now
      });
      return meta.key;
    }
  ),
  wake: vi.fn(),
  gate: vi.fn(),
  onResult: vi.fn((fn: (row: import('../engine/transfers/rows').TransferRow) => void) => {
    shared.resultHandlers.push(fn);
    return () => {};
  }),
  rowOf: (key: string) => shared.rows.get(key),
  isEnqueuing: (key: string) => shared.enqueuing.has(key),
  enqueued: async (key: string) => shared.rows.has(key),
  allRows: () => [...shared.rows.values()],
  heldKeys: () => new Set<string>(),
  prune: () => 0,
  cancel: vi.fn(() => 0),
  hydrateTransfers: async () => [...shared.rows.values()]
}));

import * as transfers from '../engine/transfers/worker';
const {vault, previews, rows, resultHandlers, enqueuing} = shared;
// What attachSend told the worker about when a row may move (at import).
const mayMove = vi.mocked(transfers.gate).mock.calls[0]?.[0];

import * as intents from '../engine/intents';
import type {SendPayload} from '../engine/intents';
import * as drain from '../engine/sync/drain';
import * as sync from '../engine/sync';
import {conns, renderSubs, sessions, type Conn} from '../engine/store/registry';
import {
  dropUncommittedUploads,
  isLocalTransferKey,
  restoreLocalPreview,
  sendAttachments,
  uploadedIdOf,
  wordsMarker,
  __resetForTest
} from '../engine/store/attachSend';
import {
  discardSend,
  hydrateSends,
  paintPendingSends,
  removeFailedSend,
  retrySend,
  sendText,
  settleSend,
  __resetForTest as resetSends
} from '../engine/store/sends';
import type {CycEngineMessage, CycEngineSession} from '../engine/store';
import type {CycUpload} from '../engine/contract';
import {HeicUnconvertible} from '../features/media/heic';

const KEY = 'ws://attach-engine.test:7790/ws';
const SID = KEY + '|p1';

function plantSession(): CycEngineSession {
  const s = {
    id: SID,
    engineKey: KEY,
    paneId: 'p1',
    tabKey: '',
    name: 'p1',
    cwd: '',
    unread: 0,
    muted: false,
    thinking: false,
    alive: true,
    messages: [] as CycEngineMessage[],
    claudeSessionId: null,
    events: [],
    agentRuns: []
  } as unknown as CycEngineSession;
  sessions.set(s.id, s);
  return s;
}

type Planted = {conn: Conn; sent: unknown[][]; can: Set<string>};
function plantConn(): Planted {
  const sent: unknown[][] = [];
  // what the engine's `can` frame said (an old engine: nothing about HEIC)
  const can = new Set<string>(['words']);
  const conn = {
    key: KEY,
    state: 'connected',
    failed: false,
    user: 'u',
    host: 'h',
    hostname: 'h',
    tabs: [],
    plugins: [],
    voiceHealthy: true,
    helloSettled: true,
    client: {
      sendText: (...a: unknown[]) => {
        sent.push(a);
        return true;
      },
      uploadUrl: (id: string) => `http://engine.test/upload/${id}`,
      can: (feature: string) => can.has(feature)
    }
  } as unknown as Conn;
  conns.push(conn);
  return {conn, sent, can};
}

const png = (n: number) => new File([new Uint8Array(n)], 'shot.png', {type: 'image/png'});
const m4a = (n: number) => new File([new Uint8Array(n)], 'take.m4a', {type: 'audio/mp4'});

function finish(key: string, uploadId: string): void {
  const r = rows.get(key)!;
  r.state = 'done';
  r.result = {
    uploadId,
    name: r.name ?? 'f',
    mime: r.mime,
    size: r.size,
    path: `/uploads/${uploadId}`,
    image: r.mime.startsWith('image/')
  } as CycUpload;
  for (const fn of resultHandlers) fn(r);
}

// The drain is async (one await per executor step): let it run.
const flush = () => vi.advanceTimersByTimeAsync(1);

function settle() {
  sync.noteSealed(KEY);
  sync.noteHost(KEY);
  sync.noteSessions(KEY);
}

const payloadOf = (cid: string) => intents.get(cid)?.payload as SendPayload | undefined;

describe('attachments over the transfer queue', () => {
  let s: CycEngineSession;
  let planted: Planted;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    rows.clear();
    vault.clear();
    enqueuing.clear();
    previews.length = 0;
    shared.abandoned.length = 0;
    shared.settled.length = 0;
    __resetForTest();
    intents.__resetForTest();
    sync.__resetLiveForTest();
    drain.__resetForTest(() => 0.5);
    resetSends();
    sessions.clear();
    s = plantSession();
    planted = plantConn();
    settle();
  });
  afterEach(() => {
    drain.__resetForTest();
    vi.useRealTimers();
    conns.length = 0;
    sessions.clear();
  });

  function sendTwo() {
    const a = png(300);
    const b = m4a(200);
    const id = sendAttachments(s.id, {
      text: 'two things',
      wireText: 'two things ' + wordsMarker('k-b'),
      files: [
        {
          key: 'k-a',
          file: a,
          name: a.name,
          mime: a.type,
          width: 40,
          height: 30,
          at: 10,
          wireAt: 10
        },
        {
          key: 'k-b',
          file: b,
          name: b.name,
          mime: b.type,
          durationS: 7,
          at: 10,
          wireAt: 10 + wordsMarker('k-b').length + 1
        }
      ],
      words: ['k-b'],
      partials: [{id: 'k-b', text: 'hello', upToS: 3}]
    });
    return {id, a, b};
  }

  // A file that moved before its message's intent row reached disk, in a tab
  // that then went, was an upload no message names: a reload while 50 photos
  // parked left 19 finished uploads for a message that came back as a draft
  // (scratchpad/photo-batch/overlap/verifier, r6-50plus3-early-noread-200).
  test("an attachment's rows move only once its intent row is past its first write", async () => {
    expect(mayMove, 'attachSend gates the worker').toBeTypeOf('function');
    const {id} = sendTwo();
    const cid = (s.messages.find((x) => x.id === id) as CycEngineMessage).cid!;
    const row = rows.get('k-a')!;
    expect(intents.awaitingFirstWrite(cid)).toBe(true);
    expect(mayMove!(row), 'its intent row is not written yet').toBe(false);
    vi.mocked(transfers.wake).mockClear();
    await intents.committed(cid);
    await flush();
    expect(intents.awaitingFirstWrite(cid)).toBe(false);
    expect(mayMove!(row)).toBe(true);
    expect(vi.mocked(transfers.wake)).toHaveBeenCalled();
    // a row no intent names (a page that went before its send was written) never moves
    expect(mayMove!({...row, key: 'k-x', ownerCid: 'no-such-send'})).toBe(false);
    // voice notes and rows of no message are not this gate's
    expect(mayMove!({...row, kind: 'user-audio', ownerCid: undefined})).toBe(true);
  });

  test('taking the drain lease drops the rows of a send whose intent never reached disk', async () => {
    const {id} = sendTwo();
    const cid = (s.messages.find((x) => x.id === id) as CycEngineMessage).cid!;
    const now = Date.now();
    for (const key of ['k-old1', 'k-old2']) {
      rows.set(key, {...rows.get('k-a')!, key, blobKey: key, ownerCid: 'cid-of-a-page-that-went', createdAt: now});
    }
    dropUncommittedUploads();
    expect(vi.mocked(transfers.cancel).mock.calls).toEqual([['cid-of-a-page-that-went']]);
    expect(intents.get(cid), 'this page\'s own send is untouched').toBeDefined();
  });

  test('the press makes one bubble, one intent and N transfer rows, and sends no wire', async () => {
    const {id} = sendTwo();
    await flush();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(m.status).toBe('sending');
    expect(m.sendPct).toBe(0);
    // Nothing moves until the files are copied and hashed: "preparing".
    expect(m.sendPrep).toBe(true);
    expect(m.wordsPending).toBe(true);
    // Placeholders: the transfer key stands in for the uploadId until finish.
    expect(m.uploads?.map((u) => u.uploadId)).toEqual(['k-a', 'k-b']);
    expect(m.upload?.image).toBe(true);
    expect(m.uploads?.[1]).toMatchObject({durationS: 7, name: 'take.m4a'});
    expect(previews).toEqual(['k-a']);

    const entry = payloadOf(m.cid!)!;
    expect(intents.get(m.cid!)).toMatchObject({kind: 'send-files', state: 'queued', localId: id});
    expect(entry.transferKeys).toEqual(['k-a', 'k-b']);
    expect(entry.attachMeta?.['k-b']).toMatchObject({name: 'take.m4a', durationS: 7, image: false});
    expect(entry.words).toEqual(['k-b']);

    expect(transfers.enqueue).toHaveBeenCalledTimes(2);
    expect(vi.mocked(transfers.enqueue).mock.calls[1][1]).toMatchObject({
      key: 'k-b',
      kind: 'upload',
      name: 'take.m4a',
      durationS: 7,
      ownerCid: m.cid
    });
    expect(planted.sent).toHaveLength(0);
  });

  test('a pending upload id is a local transfer key, never an engine id', async () => {
    const {id} = sendTwo();
    await flush();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(m.uploads?.map((u) => isLocalTransferKey(u.uploadId))).toEqual([true, true]);
    finish('k-a', 'up-A');
    finish('k-b', 'up-B');
    await flush();
    expect(m.uploads?.map((u) => u.uploadId)).toEqual(['up-A', 'up-B']);
    expect(m.uploads?.map((u) => isLocalTransferKey(u.uploadId))).toEqual([false, false]);
  });

  test('all rows done: exactly one wire with N uploadIds, markers and words by id', async () => {
    const {id} = sendTwo();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    await flush();

    finish('k-a', 'up-A');
    await flush();
    // One of two done: still no wire.
    expect(planted.sent).toHaveLength(0);
    expect(m.status).toBe('sending');

    // The last result must repaint the bubble with the progress line gone:
    // the wire's own edge changes no status, so nothing else paints.
    const paints: (number | undefined)[] = [];
    const sub = () => paints.push(m.sendPct);
    renderSubs.add(sub);
    finish('k-b', 'up-B');
    await flush();
    renderSubs.delete(sub);
    expect(paints).toContain(undefined);
    expect(planted.sent).toHaveLength(1);
    const [pane, wire, opts] = planted.sent[0] as [string, string, Record<string, unknown>];
    expect(pane).toBe('p1');
    expect(wire).toBe('two things ' + wordsMarker('up-B'));
    expect((opts.uploads as CycUpload[]).map((u) => u.uploadId)).toEqual(['up-A', 'up-B']);
    expect((opts.uploads as CycUpload[])[1]).toMatchObject({
      durationS: 7,
      at: 10 + wordsMarker('k-b').length + 1
    });
    expect((opts.uploads as CycUpload[])[0]).toMatchObject({width: 40, height: 30});
    expect(opts.words).toEqual(['up-B']);
    expect(opts.partials).toEqual([{id: 'up-B', text: 'hello', upToS: 3}]);
    expect(opts.cid).toBe(m.cid);

    // The bubble and the intent now carry the real ids; the intent is an
    // ordinary wire send from here (no transfer keys left to wait on), in
    // flight until the ack.
    expect(m.uploads?.map((u) => u.uploadId)).toEqual(['up-A', 'up-B']);
    expect(m.sendPct).toBeUndefined();
    expect(m.status).toBe('sending');
    expect(intents.get(m.cid!)?.state).toBe('inflight');
    const entry = payloadOf(m.cid!)!;
    expect(entry.transferKeys).toBeUndefined();
    expect(entry.attachMeta).toBeUndefined();
    expect(entry.wire).toBe(wire);
    expect(entry.wireUploads?.map((u) => u.uploadId)).toEqual(['up-A', 'up-B']);
    // The image preview follows the real id.
    expect(previews).toEqual(['k-a', 'up-A']);
    // A second result for an in-flight intent sends nothing more.
    finish('k-b', 'up-B');
    await flush();
    expect(planted.sent).toHaveLength(1);
    // The ack settles it.
    settleSend(m.cid);
    expect(intents.get(m.cid!)).toBeUndefined();
  });

  test("the send's own kick before the rows are written waits; it never fails the message", async () => {
    // The real `enqueue` returns at once and writes the row later: the drain
    // step the send kicks finds no row and no kept bytes for a key still being
    // enqueued. That is a row on its way, not a lost attachment.
    const held = (_blob: Blob, meta: {key: string}) => {
      enqueuing.add(meta.key);
      return meta.key;
    };
    vi.mocked(transfers.enqueue).mockImplementationOnce(held).mockImplementationOnce(held);
    const {id} = sendTwo();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    await flush();
    expect(m.status).toBe('sending');
    expect(intents.get(m.cid!)?.state).toBe('queued');
    expect(vi.mocked(transfers.wake)).toHaveBeenCalled();
    expect(planted.sent).toHaveLength(0);
    expect(rows.size).toBe(0);
  });

  test('one row gone: no wire, the bubble is definitively failed, retry fails again at once', async () => {
    const {id} = sendTwo();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    await flush();
    rows.get('k-b')!.state = 'gone';
    rows.get('k-b')!.refused = 'File too large: 2.33 GB, limit 2 GB';
    finish('k-a', 'up-A');
    await flush();
    expect(planted.sent).toHaveLength(0);
    expect(m.status).toBe('failed');
    // The refusal's own words, never an internal transfer key.
    expect(m.failReason).toBe('File too large: 2.33 GB, limit 2 GB');
    expect(m.sendGone).toBe(true);
    expect(m.sendPct).toBeUndefined();
    expect(m.sendPrep).toBeUndefined();
    expect(intents.get(m.cid!)?.state).toBe('failed');

    retrySend(s.id, id);
    await flush();
    expect(planted.sent).toHaveLength(0);
    expect(m.status).toBe('failed');
    expect(intents.get(m.cid!)?.state).toBe('failed');
  });

  // A reload: the intents come back from disk (here: planted in the live map
  // before hydrateSends paints them) with their rows.
  function plantIntent(payload: SendPayload) {
    intents.put({
      id: payload.cid,
      engineKey: KEY,
      sessionId: SID,
      kind: 'send-files',
      payload,
      // A fresh reload: the intent was made recently (its message ts is a tiny
      // fixture placeholder, not its creation time). A createdAt in 1970 would
      // trip the over-a-day expiry guard, which is a separate behaviour.
      createdAt: Date.now()
    });
  }

  test('reload: the intent rebuilds the bubble, re-queues a row whose bytes survive, then sends', async () => {
    const cid = 'cid-reload';
    const entry: SendPayload = {
      cid,
      sessionId: SID,
      ts: 1000,
      text: 'after reload',
      kind: 'text',
      wire: 'after reload ' + wordsMarker('k-b'),
      words: ['k-b'],
      transferKeys: ['k-a', 'k-b'],
      attachMeta: {
        'k-a': {
          name: 'shot.png',
          mime: 'image/png',
          size: 300,
          image: true,
          width: 40,
          height: 30,
          at: 12,
          wireAt: 12
        },
        'k-b': {
          name: 'take.m4a',
          mime: 'audio/mp4',
          size: 200,
          image: false,
          durationS: 7,
          at: 12,
          wireAt: 12
        }
      }
    };
    plantIntent(entry);
    // Row a survived the reload mid-flight; row b's row is missing but its
    // bytes are still parked.
    rows.set('k-a', {
      key: 'k-a',
      id: 'xa',
      sessionId: SID,
      kind: 'upload',
      blobKey: 'k-a',
      size: 300,
      mime: 'image/png',
      name: 'shot.png',
      ownerCid: cid,
      sha256: 'x',
      chunk: 262144,
      acked: [0],
      state: 'queued',
      attempts: 0,
      createdAt: 1000,
      updatedAt: 1000
    });
    vault.set('k-a', {blob: png(300), mime: 'image/png'});
    vault.set('k-b', {blob: m4a(200), mime: 'audio/mp4'});

    await hydrateSends();
    await flush();

    const m = s.messages.find((x) => (x as CycEngineMessage).cid === cid) as CycEngineMessage;
    expect(m).toBeDefined();
    expect(intents.get(cid)?.localId).toBe(m.id);
    expect(m.status).toBe('sending');
    expect(m.sendPct).toBe(0);
    expect(m.uploads?.map((u) => u.uploadId)).toEqual(['k-a', 'k-b']);
    expect(m.uploads?.[0]).toMatchObject({image: true, width: 40, height: 30});
    // Row b was re-queued from its bytes under the same key and owner.
    expect(transfers.enqueue).toHaveBeenCalledTimes(1);
    expect(vi.mocked(transfers.enqueue).mock.calls[0][1]).toMatchObject({
      key: 'k-b',
      ownerCid: cid,
      kind: 'upload',
      durationS: 7
    });
    expect(rows.get('k-b')?.state).toBe('queued');
    // The image preview came back from the vault.
    expect(previews).toContain('k-a');
    expect(planted.sent).toHaveLength(0);

    finish('k-a', 'up-A');
    finish('k-b', 'up-B');
    await flush();
    expect(planted.sent).toHaveLength(1);
    const [, wire, opts] = planted.sent[0] as [string, string, Record<string, unknown>];
    expect(wire).toBe('after reload ' + wordsMarker('up-B'));
    expect((opts.uploads as CycUpload[]).map((u) => u.uploadId)).toEqual(['up-A', 'up-B']);
    expect(opts.words).toEqual(['up-B']);
  });

  test('after a reload a pending photo comes back from the vault on its tile asking, with no drain pass', async () => {
    const cid = 'cid-restore';
    plantIntent({
      cid,
      sessionId: SID,
      ts: 1000,
      text: '',
      kind: 'text',
      wire: '',
      words: [],
      transferKeys: ['k-a', 'k-b', 'k-c'],
      attachMeta: {
        'k-a': {name: 'a.png', mime: 'image/png', size: 300, image: true, at: 0, wireAt: 0},
        'k-b': {name: 'b.png', mime: 'image/png', size: 300, image: true, at: 0, wireAt: 0},
        'k-c': {name: 'c.m4a', mime: 'audio/mp4', size: 200, image: false, at: 0, wireAt: 0}
      }
    });
    vault.set('k-a', {blob: png(300), mime: 'image/png'});
    // k-b's bytes are gone; k-c is not a photo
    await Promise.all([
      restoreLocalPreview('k-a'),
      restoreLocalPreview('k-a'),
      restoreLocalPreview('k-b'),
      restoreLocalPreview('k-c'),
      restoreLocalPreview('k-unknown')
    ]);
    expect(previews).toEqual(['k-a']);
    expect(vi.mocked((await import('../audio/clipVault')).get).mock.calls.map((c) => c[0])).toEqual(
      ['k-a', 'k-b']
    );
    expect(shared.abandoned.sort()).toEqual(['k-b', 'k-c', 'k-unknown']);
    // holding k-a's file did not first tell its waiting tiles that none was coming
    expect(shared.settled).toEqual([]);
    expect(isLocalTransferKey('k-a')).toBe(true);
    expect(planted.sent).toHaveLength(0);
  });

  test("after a reload a pending photo whose own upload finished paints the engine's copy", async () => {
    plantIntent({
      cid: 'cid-done',
      sessionId: SID,
      ts: 1000,
      text: '',
      kind: 'text',
      wire: '',
      words: [],
      transferKeys: ['k-d', 'k-e'],
      attachMeta: {
        'k-d': {name: 'd.png', mime: 'image/png', size: 300, image: true, at: 0, wireAt: 0},
        'k-e': {name: 'e.png', mime: 'image/png', size: 300, image: true, at: 0, wireAt: 0}
      }
    });
    for (const k of ['k-d', 'k-e'])
      rows.set(k, {
        key: k,
        id: 'x' + k,
        sessionId: SID,
        kind: 'upload',
        blobKey: k,
        size: 300,
        mime: 'image/png',
        name: k + '.png',
        ownerCid: 'cid-done',
        sha256: 'x',
        chunk: 262144,
        acked: [0],
        state: 'queued',
        attempts: 0,
        createdAt: 1000,
        updatedAt: 1000
      });
    // k-d's upload finished and the vault let its bytes go; k-e is still moving
    vault.set('k-e', {blob: png(300), mime: 'image/png'});
    finish('k-d', 'up-D');
    expect(uploadedIdOf('k-d')).toBe('up-D');
    expect(uploadedIdOf('k-e')).toBeUndefined();
    await restoreLocalPreview('k-d');
    await restoreLocalPreview('k-e');
    expect(previews).toEqual(['k-e']);
    expect(shared.abandoned).toHaveLength(1);
    expect(shared.abandoned[0]).toMatch(/^k-d => .*\/upload\/up-D$/);
  });

  test('reload with a row gone before it: failed, nothing re-queued, no wire', async () => {
    const cid = 'cid-gone';
    plantIntent({
      cid,
      sessionId: SID,
      ts: 1000,
      text: 'x',
      kind: 'text',
      wire: 'x',
      transferKeys: ['k-a'],
      attachMeta: {
        'k-a': {name: 'shot.png', mime: 'image/png', size: 300, image: true, at: 1, wireAt: 1}
      }
    });
    rows.set('k-a', {
      key: 'k-a',
      sessionId: SID,
      kind: 'upload',
      blobKey: 'k-a',
      size: 300,
      mime: 'image/png',
      ownerCid: cid,
      sha256: 'x',
      chunk: 262144,
      acked: [],
      state: 'gone',
      attempts: 0,
      createdAt: 1000,
      updatedAt: 1000
    });
    await hydrateSends();
    await flush();
    const m = s.messages.find((x) => (x as CycEngineMessage).cid === cid) as CycEngineMessage;
    expect(m.status).toBe('failed');
    expect(intents.get(cid)?.state).toBe('failed');
    expect(transfers.enqueue).not.toHaveBeenCalled();
    expect(planted.sent).toHaveLength(0);
  });

  // The owner's case (2026-12-12): a file refused for good. Its bubble names
  // the reason through every reload, never holds a later send, never sits
  // under messages sent after it, and goes for good when removed.
  test('a refused file: reason across reloads, later sends unblocked, removal is durable', async () => {
    const big = new File([new Uint8Array(10)], 'video.mp4', {type: 'video/mp4'});
    const id = sendAttachments(s.id, {
      text: '',
      wireText: '',
      files: [{key: 'k-v', file: big, name: big.name, mime: big.type, at: 0, wireAt: 0}],
      words: []
    });
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    const cid = m.cid!;
    await flush();
    rows.get('k-v')!.state = 'gone';
    rows.get('k-v')!.refused = 'File too large: 1.38 GB, limit 1 GB';
    drain.kick(KEY);
    await flush();
    expect(m).toMatchObject({status: 'failed', sendGone: true,
      failReason: 'File too large: 1.38 GB, limit 1 GB'});
    expect(intents.get(cid)).toMatchObject({state: 'failed', lastError: 'File too large: 1.38 GB, limit 1 GB'});

    // A later message is not held behind it.
    const later = sendText(s.id, 'next one');
    await flush();
    expect(planted.sent).toHaveLength(1);
    expect(planted.sent[0][1]).toBe('next one');
    expect(later).toBeTruthy();

    // A reload paints the same failed-for-good bubble from disk.
    s.messages.splice(0, s.messages.length);
    paintPendingSends(s.id);
    const again = s.messages.find((x) => (x as CycEngineMessage).cid === cid) as CycEngineMessage;
    expect(again).toMatchObject({status: 'failed', sendGone: true,
      failReason: 'File too large: 1.38 GB, limit 1 GB'});

    // Removed: the intent and its transfer rows go, and no reload brings it back.
    expect(removeFailedSend(s.id, again.id)).toBe(true);
    expect(intents.get(cid)).toBeUndefined();
    expect(vi.mocked(transfers.cancel)).toHaveBeenCalledWith(cid);
    expect(s.messages.some((x) => (x as CycEngineMessage).cid === cid)).toBe(false);
    paintPendingSends(s.id);
    expect(s.messages.some((x) => (x as CycEngineMessage).cid === cid)).toBe(false);
    // Only a failed send is removed this way.
    const sending = s.messages.find((x) => x.text === 'next one')!;
    expect(removeFailedSend(s.id, sending.id)).toBe(false);
  });

  test('reload with kept bytes that can no longer be read: failed, not waiting forever', async () => {
    // WebKit kept the vault record but its blob's file was gone: every read
    // threw NotFoundError (BZ Builder, 2026-10-08). The send held the session.
    const cid = 'cid-dead-bytes';
    plantIntent({
      cid,
      sessionId: SID,
      ts: 1000,
      text: 'x',
      kind: 'text',
      wire: 'x',
      transferKeys: ['k-a'],
      attachMeta: {
        'k-a': {name: 'shot.png', mime: 'image/png', size: 300, image: true, at: 1, wireAt: 1}
      }
    });
    const dead = png(300);
    dead.slice = () => {
      const b = new Blob(['x']);
      b.arrayBuffer = () => Promise.reject(new DOMException('The object can not be found here.', 'NotFoundError'));
      return b;
    };
    vault.set('k-a', {blob: dead, mime: 'image/png'});
    await hydrateSends();
    await flush();
    const m = s.messages.find((x) => (x as CycEngineMessage).cid === cid) as CycEngineMessage;
    expect(m.status).toBe('failed');
    expect(intents.get(cid)?.state).toBe('failed');
    expect(transfers.enqueue).not.toHaveBeenCalled();
    expect(planted.sent).toHaveLength(0);
  });

  describe('the intent settles while the executor is reading the vault (defect #7)', () => {
    const racy = (cid: string): SendPayload => ({
      cid,
      sessionId: SID,
      ts: 1000,
      text: 'racy',
      kind: 'text',
      wire: 'racy',
      transferKeys: ['k-a'],
      attachMeta: {
        'k-a': {name: 'shot.png', mime: 'image/png', size: 300, image: true, at: 1, wireAt: 1}
      }
    });

    test('the ack lands under the await: nothing is re-queued and no second wire goes', async () => {
      const cid = 'cid-race-done';
      plantIntent(racy(cid));
      vault.set('k-a', {blob: png(300), mime: 'image/png'});
      const clipVault = await import('../audio/clipVault');
      vi.mocked(clipVault.get).mockImplementationOnce(async (key: string) => {
        // the engine acked the message while the vault read was in flight
        const m = s.messages.find((x) => (x as CycEngineMessage).cid === cid) as CycEngineMessage;
        m.status = 'sent';
        settleSend(cid);
        return shared.vault.get(key) as never;
      });

      await hydrateSends();
      await flush();

      const m = s.messages.find((x) => (x as CycEngineMessage).cid === cid) as CycEngineMessage;
      expect(m.status).toBe('sent');
      expect(intents.get(cid)).toBeUndefined();
      expect(transfers.enqueue).not.toHaveBeenCalled();
      expect(planted.sent).toHaveLength(0);
    });

    test('the message is discarded under the await: no failure is painted, nothing moves', async () => {
      const cid = 'cid-race-gone';
      plantIntent(racy(cid));
      // no row and no bytes: on its own this would fail the intent...
      const clipVault = await import('../audio/clipVault');
      vi.mocked(clipVault.get).mockImplementationOnce(async () => {
        // ...but the user discarded it while the vault was read
        discardSend(cid);
        s.messages = s.messages.filter((x) => (x as CycEngineMessage).cid !== cid);
        return undefined as never;
      });

      await hydrateSends();
      await flush();

      expect(s.messages.find((x) => (x as CycEngineMessage).cid === cid)).toBeUndefined();
      expect(intents.get(cid)).toBeUndefined();
      expect(transfers.enqueue).not.toHaveBeenCalled();
      expect(planted.sent).toHaveLength(0);
    });
  });
});

// The unbypassable HEIC guard at the upload chokepoint. The composer's
// stage-time conversion is only a fast preview; a staging path that skips it
// (the composer vault restore rebuilding attach blocks on reload, the evidenced
// bypass) reaches sendAttachments carrying a raw HEIC File. These prove the
// chokepoint normalizes it to JPEG before the bytes are parked and the intent
// names them, and fails the send loudly on a decode failure instead of
// shipping raw HEIC.
describe('HEIC normalized at the upload chokepoint', () => {
  let s: CycEngineSession;
  let planted: Planted;
  const heicWin = window as Window & {__cycHeicDecoder?: (b: Blob) => Promise<Blob>};

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    rows.clear();
    vault.clear();
    enqueuing.clear();
    previews.length = 0;
    shared.abandoned.length = 0;
    shared.settled.length = 0;
    __resetForTest();
    intents.__resetForTest();
    sync.__resetLiveForTest();
    drain.__resetForTest(() => 0.5);
    resetSends();
    sessions.clear();
    s = plantSession();
    planted = plantConn();
    settle();
    delete heicWin.__cycHeicDecoder;
  });
  afterEach(() => {
    drain.__resetForTest();
    vi.useRealTimers();
    conns.length = 0;
    sessions.clear();
    delete heicWin.__cycHeicDecoder;
  });

  const heic = (name = 'Screenshot 2026-01-02 at 10.30.15.heic') =>
    new File([new Uint8Array(120)], name, {type: 'image/heic'});

  // The exact AttachFile shape the composer builds from a staged attach block:
  // the mime and name come straight off the File, so a vault-restored HEIC
  // (never touched by the stage-time conversion) arrives here as image/heic.
  const sendOne = (file: File, key = 'k-h') =>
    sendAttachments(s.id, {
      text: 'look',
      wireText: 'look',
      files: [
        {
          key,
          file,
          name: file.name,
          mime: file.type || 'application/octet-stream',
          at: 5,
          wireAt: 5
        }
      ],
      words: []
    });

  const enqueuedCall = () => vi.mocked(transfers.enqueue).mock.calls[0];

  test('a HEIC sent through the send path is enqueued as JPEG with a .jpg name and the decoder bytes', async () => {
    const jpegOut = new Blob(['jpeg-out'], {type: 'image/jpeg'});
    heicWin.__cycHeicDecoder = vi.fn(async () => jpegOut);
    const src = heic();
    const id = sendOne(src);
    // The decode is async: no bytes are parked and no intent is written until
    // it lands (on master, with no chokepoint, this would enqueue image/heic).
    expect(transfers.enqueue).not.toHaveBeenCalled();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(intents.get(m.cid!)).toBeUndefined();
    await flush();

    expect(transfers.enqueue).toHaveBeenCalledTimes(1);
    const [blob, meta] = enqueuedCall();
    expect(meta).toMatchObject({
      key: 'k-h',
      kind: 'upload',
      mime: 'image/jpeg',
      name: 'Screenshot 2026-01-02 at 10.30.15.jpg'
    });
    expect((blob as File).type).toBe('image/jpeg');
    // The bytes are the decoder output, not the raw HEIC that came in.
    expect((blob as File).size).toBe(jpegOut.size);
    expect((blob as File).size).not.toBe(src.size);
    const entry = payloadOf(m.cid!)!;
    expect(entry.attachMeta?.['k-h']).toMatchObject({
      mime: 'image/jpeg',
      name: 'Screenshot 2026-01-02 at 10.30.15.jpg',
      image: true
    });
    expect(m.status).toBe('sending');
  });

  test('a vault-restored attach block carrying a HEIC converts before it is enqueued', async () => {
    const jpegOut = new Blob(['restored-jpeg'], {type: 'image/jpeg'});
    heicWin.__cycHeicDecoder = vi.fn(async () => jpegOut);
    // Exactly what vaultRecovery rebuilds: `new File([record.blob], name,
    // {type})` for a persisted attach block, straight into the send with no
    // stage-time conversion in between.
    const restored = new File([new Uint8Array(90)], 'IMG_4321.HEIC', {type: 'image/heic'});
    const id = sendOne(restored);
    await flush();

    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    const [blob, meta] = enqueuedCall();
    expect(meta).toMatchObject({mime: 'image/jpeg', name: 'IMG_4321.jpg'});
    expect((blob as File).type).toBe('image/jpeg');
    expect((blob as File).size).toBe(jpegOut.size);
    expect(m.status).toBe('sending');
  });

  test('a non-HEIC image passes through the chokepoint untouched and synchronously', async () => {
    heicWin.__cycHeicDecoder = vi.fn(async () => new Blob(['nope']));
    const shot = png(300);
    const id = sendOne(shot, 'k-p');
    // No HEIC: enqueue happens at once, no decoder is consulted.
    expect(transfers.enqueue).toHaveBeenCalledTimes(1);
    const [blob, meta] = enqueuedCall();
    expect(blob).toBe(shot);
    expect(meta).toMatchObject({key: 'k-p', mime: 'image/png', name: 'shot.png'});
    expect(heicWin.__cycHeicDecoder).not.toHaveBeenCalled();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(intents.get(m.cid!)?.kind).toBe('send-files');
  });

  test('a decode failure fails the send loudly, parks no raw HEIC, and its retry re-converts', async () => {
    heicWin.__cycHeicDecoder = vi.fn(async () => {
      throw new Error('libheif unavailable');
    });
    const id = sendOne(heic());
    await flush();

    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(m.status).toBe('failed');
    expect(m.failReason).toContain('libheif');
    expect(m.sendPct).toBeUndefined();
    // No bytes parked and no intent naming absent bytes: nothing shipped raw.
    expect(transfers.enqueue).not.toHaveBeenCalled();
    expect(intents.get(m.cid!)).toBeUndefined();
    expect(planted.sent).toHaveLength(0);

    // Tapping the failed bubble re-runs the conversion; a working decoder now
    // converts and finally enqueues the JPEG.
    const jpegOut = new Blob(['retried'], {type: 'image/jpeg'});
    heicWin.__cycHeicDecoder = vi.fn(async () => jpegOut);
    retrySend(s.id, id);
    expect(m.status).toBe('sending');
    await flush();

    expect(transfers.enqueue).toHaveBeenCalledTimes(1);
    const [blob, meta] = enqueuedCall();
    expect(meta).toMatchObject({mime: 'image/jpeg', name: 'Screenshot 2026-01-02 at 10.30.15.jpg'});
    expect((blob as File).type).toBe('image/jpeg');
    expect((blob as File).size).toBe(jpegOut.size);
    expect(intents.get(m.cid!)?.kind).toBe('send-files');
  });
});

// HEIC to an engine that converts it itself (its `can` frame says "heic"): the
// original goes as it is, nothing is decoded on this device, and the send is
// only built once the engine's finish answers with the JPEG it made and the
// original under it. An engine that took the bytes without converting them is
// a definitive failure, never a raw HEIC handed to the agent.
describe('HEIC originals to an engine that converts them', () => {
  let s: CycEngineSession;
  let planted: Planted;
  const heicWin = window as Window & {__cycHeicDecoder?: (b: Blob) => Promise<Blob>};

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    rows.clear();
    vault.clear();
    enqueuing.clear();
    previews.length = 0;
    shared.abandoned.length = 0;
    shared.settled.length = 0;
    shared.copies.length = 0;
    __resetForTest();
    intents.__resetForTest();
    sync.__resetLiveForTest();
    drain.__resetForTest(() => 0.5);
    resetSends();
    sessions.clear();
    s = plantSession();
    planted = plantConn();
    planted.can.add('heic');
    settle();
    heicWin.__cycHeicDecoder = vi.fn(async () => {
      throw new Error('nothing may be decoded on this device');
    });
  });
  afterEach(() => {
    drain.__resetForTest();
    vi.useRealTimers();
    conns.length = 0;
    sessions.clear();
    delete heicWin.__cycHeicDecoder;
  });

  const heicBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 1, 2, 3]);
  const send = (files: File[]) =>
    sendAttachments(s.id, {
      text: 'look',
      wireText: 'look',
      files: files.map((file, i) => ({
        key: `k-${i}`,
        file,
        name: file.name,
        mime: file.type || 'application/octet-stream',
        at: 4,
        wireAt: 4
      })),
      words: []
    });

  // The engine's /upload reply for a HEIC it converted.
  const finishConverted = (key: string, jpegId: string, origId: string) => {
    const r = rows.get(key)!;
    r.state = 'done';
    r.result = {
      uploadId: jpegId,
      name: (r.name ?? 'x').replace(/\.(heic|heif)$/i, '') + '.jpg',
      mime: 'image/jpeg',
      size: 999,
      path: `/uploads/${jpegId}`,
      image: true,
      width: 48,
      height: 64,
      original: {uploadId: origId, name: r.name ?? 'x', mime: r.mime, size: r.size, path: `/uploads/${origId}`}
    } as CycUpload;
    for (const fn of resultHandlers) fn(r);
  };

  test('the original is enqueued as it is, typed as HEIC, with nothing decoded here', async () => {
    const typed = new File([heicBytes], 'IMG_0001.HEIC', {type: 'image/heic'});
    // a picker that dropped the type: the name says HEIF
    const bare = new File([heicBytes], 'IMG_0002.heif', {type: ''});
    const id = send([typed, bare]);
    // synchronous, like any other file: no conversion to wait for
    expect(transfers.enqueue).toHaveBeenCalledTimes(2);
    const [[b0, m0], [b1, m1]] = vi.mocked(transfers.enqueue).mock.calls;
    expect(b0).toBe(typed);
    expect(b1).toBe(bare);
    expect(m0).toMatchObject({key: 'k-0', mime: 'image/heic', name: 'IMG_0001.HEIC'});
    expect(m1).toMatchObject({key: 'k-1', mime: 'image/heif', name: 'IMG_0002.heif'});
    expect(heicWin.__cycHeicDecoder).not.toHaveBeenCalled();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    await flush();
    expect(payloadOf(m.cid!)?.attachMeta).toMatchObject({
      'k-0': {mime: 'image/heic', name: 'IMG_0001.HEIC', image: true},
      'k-1': {mime: 'image/heif', name: 'IMG_0002.heif', image: true}
    });
  });

  test("the wire names the engine's JPEG with the original under it, and the HEIC is never aliased to it", async () => {
    const heic = new File([heicBytes], 'IMG_0006.HEIC', {type: 'image/heic'});
    const shot = png(50);
    const id = send([heic, shot]);
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    await flush();
    finishConverted('k-0', 'jpg-1', 'orig-1');
    finish('k-1', 'png-1');
    await flush();
    expect(planted.sent).toHaveLength(1);
    const extra = planted.sent[0][2] as {uploads?: CycUpload[]};
    expect(extra.uploads?.map((u) => u.uploadId)).toEqual(['jpg-1', 'png-1']);
    expect(extra.uploads?.[0]).toMatchObject({
      name: 'IMG_0006.jpg',
      mime: 'image/jpeg',
      width: 48,
      height: 64,
      original: {uploadId: 'orig-1', name: 'IMG_0006.HEIC', mime: 'image/heic'}
    });
    // the moment its own upload finished, a tile that cannot paint the HEIC was
    // told where the engine's JPEG is; nothing like it for the PNG
    expect(shared.copies).toEqual(['k-0 => http://engine.test/upload/jpg-1']);
    // the PNG's engine id paints from its local file; the JPEG comes from the engine
    expect(previews).toContain('png-1');
    expect(previews).not.toContain('jpg-1');
    expect(m.uploads?.[0]?.uploadId).toBe('jpg-1');
  });

  test('an engine that kept the HEIC without converting it fails the message, gone, and sends nothing', async () => {
    const heic = new File([heicBytes], 'IMG_0007.HEIC', {type: 'image/heic'});
    const id = send([heic]);
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    await flush();
    finish('k-0', 'raw-1'); // an old engine's reply: the HEIC stored as it came
    await flush();
    expect(planted.sent).toHaveLength(0);
    expect(m.status).toBe('failed');
    expect(m.sendGone).toBe(true);
    expect(m.failReason).toBe(
      'IMG_0007.HEIC reached an engine that does not convert HEIC, so nothing was sent; remove it and attach again'
    );
  });

  test('an engine that does not say "heic" gets the JPEG made here, as before', async () => {
    planted.can.delete('heic');
    const jpegOut = new Blob(['jpeg-out'], {type: 'image/jpeg'});
    heicWin.__cycHeicDecoder = vi.fn(async () => jpegOut);
    send([new File([heicBytes], 'IMG_0008.HEIC', {type: 'image/heic'})]);
    expect(transfers.enqueue).not.toHaveBeenCalled();
    await flush();
    const [blob, meta] = vi.mocked(transfers.enqueue).mock.calls[0];
    expect(meta).toMatchObject({mime: 'image/jpeg', name: 'IMG_0008.jpg'});
    expect((blob as File).size).toBe(jpegOut.size);
  });
});

// A HEIC where neither this browser nor the engine can convert it. Before,
// the conversion waited on heic2any, which never settles under the app's
// policy, so the send sat "preparing" for good. Now it fails at once in words
// that say what to do, nothing raw is parked, and its retry decides again: an
// engine that has since connected and says "heic" gets the original.
describe('HEIC with no converter anywhere', () => {
  let s: CycEngineSession;
  let planted: Planted;
  const heicWin = window as Window & {__cycHeicDecoder?: (b: Blob) => Promise<Blob>};
  const heicBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 1, 2, 3]);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    rows.clear();
    vault.clear();
    enqueuing.clear();
    previews.length = 0;
    shared.abandoned.length = 0;
    shared.settled.length = 0;
    shared.copies.length = 0;
    __resetForTest();
    intents.__resetForTest();
    sync.__resetLiveForTest();
    drain.__resetForTest(() => 0.5);
    resetSends();
    sessions.clear();
    s = plantSession();
    planted = plantConn();
    settle();
    // the page's decode, as in a browser without HEIC under the served policy
    heicWin.__cycHeicDecoder = vi.fn(async () => {
      throw new HeicUnconvertible();
    });
  });
  afterEach(() => {
    drain.__resetForTest();
    vi.useRealTimers();
    conns.length = 0;
    sessions.clear();
    delete heicWin.__cycHeicDecoder;
  });

  const sendOne = () => {
    const f = new File([heicBytes], 'IMG_0009.HEIC', {type: 'image/heic'});
    return sendAttachments(s.id, {
      text: 'look',
      wireText: 'look',
      files: [{key: 'k-h', file: f, name: f.name, mime: f.type, at: 4, wireAt: 4}],
      words: []
    });
  };

  test('an engine not heard from yet: the send fails at once saying to retry once it is connected; nothing raw is parked', async () => {
    planted.conn.state = 'disconnected';
    planted.conn.helloSettled = false;
    planted.can.add('heic'); // a stale list is not an answer while it is not connected
    const id = sendOne();
    await flush();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(m.status).toBe('failed');
    expect(m.failReason).toBe(
      "this browser can't convert HEIC photos, and the engine is not connected to convert them: retry once it is"
    );
    expect(m.sendGone).toBeUndefined();
    expect(transfers.enqueue).not.toHaveBeenCalled();
    expect(intents.get(m.cid!)).toBeUndefined();
    // its album tile, which cannot paint the HEIC here, is told no JPEG is coming
    expect(shared.copies).toEqual(['k-h => none']);
  });

  test('an engine that said it does not convert HEIC: the send fails at once, saying to update it or send a JPEG', async () => {
    const id = sendOne();
    await flush();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(m.status).toBe('failed');
    expect(m.failReason).toBe(
      "this browser can't convert HEIC photos and this engine doesn't either: update the engine, or send the photo as a JPEG"
    );
    expect(transfers.enqueue).not.toHaveBeenCalled();
  });

  test('its retry decides again: connected now and saying "heic", the engine gets the original untouched', async () => {
    planted.conn.state = 'disconnected';
    planted.conn.helloSettled = false;
    const id = sendOne();
    await flush();
    const m = s.messages.find((x) => x.id === id) as CycEngineMessage;
    expect(m.status).toBe('failed');
    planted.conn.state = 'connected';
    planted.conn.helloSettled = true;
    planted.can.add('heic');
    retrySend(s.id, id);
    await flush();
    expect(transfers.enqueue).toHaveBeenCalledTimes(1);
    const [blob, meta] = vi.mocked(transfers.enqueue).mock.calls[0];
    expect((blob as File).name).toBe('IMG_0009.HEIC');
    expect((blob as File).size).toBe(heicBytes.length);
    expect(meta).toMatchObject({key: 'k-h', mime: 'image/heic', name: 'IMG_0009.HEIC'});
    expect(payloadOf(m.cid!)?.attachMeta?.['k-h']).toMatchObject({mime: 'image/heic', image: true});
    expect(m.status).toBe('sending');
  });
});
