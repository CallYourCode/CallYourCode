import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

// The rows store is an in-memory stand-in here (no IndexedDB in jsdom); every
// worker step reads and writes through it, so the test inspects final state.
const store = new Map<string, import('../engine/transfers/rows').TransferRow>();
let hydrateRows: import('../engine/transfers/rows').TransferRow[] = [];
vi.mock('../engine/transfers/rows', () => ({
  all: () => [...store.values()].sort((a, b) => a.createdAt - b.createdAt),
  get: (k: string) => store.get(k),
  put: (r: import('../engine/transfers/rows').TransferRow) => {
    r.updatedAt = Date.now();
    store.set(r.key, r);
  },
  remove: (k: string) => store.delete(k),
  hydrate: async () => {
    for (const r of hydrateRows) store.set(r.key, r);
    return [...store.values()];
  },
  heldKeys: () => new Set<string>()
}));

vi.mock('../audio/clipVault', () => ({
  park: vi.fn(async () => 'k'),
  get: vi.fn(async () => undefined),
  release: vi.fn(async () => {})
}));

// The image cache write is observed, not performed (no IndexedDB in jsdom).
vi.mock('../features/media/imageCache', () => ({
  putImage: vi.fn(),
  cachedImageUrl: vi.fn(async () => null)
}));

// An album tile waiting for an engine copy of a refused file is let go.
vi.mock('../features/composer/localUploadUrls', () => ({noEngineCopy: vi.fn()}));

// The intent drain is proven on its own; here only that a definitive refusal
// of a row fails the owning intent (drain.fail) is recorded.
const outboxFailed: string[] = [];
vi.mock('../engine/sync/drain', () => ({
  fail: (id: string): void => {
    outboxFailed.push(id);
  },
  kick: (): void => {}
}));

import * as clipVault from '../audio/clipVault';
import {putImage} from '../features/media/imageCache';
import {noEngineCopy} from '../features/composer/localUploadUrls';
import * as rows from '../engine/transfers/rows';
import type {TransferRow} from '../engine/transfers/rows';
import {conns, sessions, type Conn} from '../engine/store/registry';
import {
  wake,
  enqueue,
  enqueued,
  hydrateTransfers,
  prune,
  cancel,
  reclaim,
  __resetForTest,
  CHUNK,
  STEP_DEADLINE_MS
} from '../engine/transfers/worker';
import {QUEUE_TARGET_MS, WINDOW_MAX, WINDOW_MIN} from '../engine/transfers/putWindow';
import type {CycEngineMessage, CycEngineSession} from '../engine/store';
import * as sync from '../engine/sync';

const KEY = 'ws://xfer-engine.test:9000/ws';
const SID = KEY + '|p1';

type FakeClient = {
  transferBegin: ReturnType<typeof vi.fn>;
  transferPut: ReturnType<typeof vi.fn>;
  transferGet: ReturnType<typeof vi.fn>;
  transferFinish: ReturnType<typeof vi.fn>;
  transferDelete?: ReturnType<typeof vi.fn>;
  tunnelDrain: ReturnType<typeof vi.fn>;
  uploadUrl: ReturnType<typeof vi.fn>;
};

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

function plantConn(state: Conn['state'], client: FakeClient): Conn {
  const conn = {
    key: KEY,
    state,
    failed: false,
    user: 'u',
    host: 'h',
    hostname: 'h',
    tabs: [],
    plugins: [],
    voiceHealthy: true,
    helloSettled: true,
    client
  } as unknown as Conn;
  conns.push(conn);
  // A planted 'connected' conn is a settled engine in the sync manager's eyes.
  if (state === 'connected') {
    sync.noteSealed(KEY);
    sync.noteHost(KEY);
    sync.noteSessions(KEY);
  }
  return conn;
}

function fakeClient(over: Partial<FakeClient> = {}): FakeClient {
  return {
    transferBegin: vi.fn(async () => ({id: 'xid', chunk: CHUNK, have: [] as number[]})),
    transferPut: vi.fn(async () => ({have: [] as number[]})),
    transferGet: vi.fn(async () => ({have: [] as number[], size: 0, chunk: CHUNK, done: false})),
    transferFinish: vi.fn(async () => ({ok: true, status: 200, body: {msgId: 'srv-1'}})),
    // A real drain gate on every client: with no throttle it resolves at once,
    // so the pipelined loop's backpressure await is exercised in every test, not
    // left as an undefined no-op. The throttled-channel suite plants one that
    // gates.
    tunnelDrain: vi.fn(async () => {}),
    uploadUrl: vi.fn(
      (id: string) => 'http://xfer-engine.test:9000/upload/' + encodeURIComponent(id)
    ),
    ...over
  };
}

// jsdom Blob has no arrayBuffer(), which the worker's sha256 reads its slices
// with, so the blob and every slice of it get one (a real browser Blob has it).
const readableBlob = (arr: Uint8Array, type: string): Blob => {
  const b = new Blob([arr as BlobPart], {type});
  (b as unknown as {arrayBuffer: () => Promise<ArrayBuffer>}).arrayBuffer = async () =>
    arr.slice().buffer as ArrayBuffer;
  (b as unknown as {slice: Blob['slice']}).slice = (start = 0, end = arr.length, t?: string) =>
    readableBlob(arr.subarray(start, end), t ?? '');
  return b;
};

// Two chunks: a blob just over one CHUNK.
const twoChunkBlob = (type = 'audio/webm') => readableBlob(new Uint8Array(CHUNK + 100), type);

// A blob of exactly n chunks (the last one short), for the pipelining proofs.
const nChunkBlob = (n: number, type = 'audio/webm') =>
  readableBlob(new Uint8Array(Math.max(0, n - 1) * CHUNK + 100), type);
const nChunkSize = (n: number) => Math.max(0, n - 1) * CHUNK + 100;

function row(over: Partial<TransferRow> = {}): TransferRow {
  const now = Date.now();
  return {
    key: 'c1',
    sessionId: SID,
    kind: 'user-audio',
    blobKey: 'c1',
    size: CHUNK + 100,
    mime: 'audio/webm',
    sha256: 'ab',
    chunk: CHUNK,
    acked: [],
    state: 'queued',
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    ...over
  };
}

// let the microtasks the worker chains settle (advanceTimers also drains the
// promise queue, so a crypto/FileReader resolve that is not a bare microtask
// still lands)
const flush = async () => {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  }
};

// Seed a queued row straight into the store (skipping enqueue's async sha, whose
// real path is covered end to end by the playwright spec) and wake the worker.
function seed(r: TransferRow): void {
  store.set(r.key, r);
  wake();
}

describe('transfer worker', () => {
  let conn: Conn;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    store.clear();
    hydrateRows = [];
    outboxFailed.length = 0;
    sessions.clear();
    conns.length = 0;
    __resetForTest();
    sync.__resetLiveForTest();
    (window as unknown as {__cycTransferBackoffMs?: number}).__cycTransferBackoffMs = 5;
    plantSession();
  });
  afterEach(() => {
    vi.useRealTimers();
    conns.length = 0;
    sessions.clear();
    delete (window as unknown as {__cycTransferBackoffMs?: number}).__cycTransferBackoffMs;
  });

  test('resumes from acked after hydrate: GET resyncs, only the missing chunk is PUT', async () => {
    // A row left mid-flight before a reload: id known, chunk 0 already acked.
    const client = fakeClient({
      transferGet: vi.fn(async () => ({have: [0], size: CHUNK + 100, chunk: CHUNK, done: false})),
      transferPut: vi.fn(async () => ({have: [0, 1]}))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    hydrateRows = [row({id: 'xid', acked: [0]})];

    await hydrateTransfers();
    await flush();

    // begin is NOT called (id already known); GET resyncs have first...
    expect(client.transferBegin).not.toHaveBeenCalled();
    expect(client.transferGet).toHaveBeenCalledWith('xid', expect.anything());
    // ...then only the missing chunk (1) is PUT, never chunk 0 again.
    expect(client.transferPut).toHaveBeenCalledTimes(1);
    expect(client.transferPut.mock.calls[0][1]).toBe(1);
    expect(client.transferFinish).toHaveBeenCalledTimes(1);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('re-begin after a lost reply reads the engine have and PUTs only the missing chunks', async () => {
    // The first begin's reply was lost on a flap: the row has no id, but the
    // engine holds chunk 0 already. The re-begin is idempotent on the content
    // id and reports have=[0]; only chunk 1 moves, chunk 0 never goes again.
    const client = fakeClient({
      transferBegin: vi.fn(async () => ({id: 'xid', chunk: CHUNK, have: [0]})),
      transferPut: vi.fn(async () => ({have: [0, 1]}))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    expect(client.transferBegin).toHaveBeenCalledTimes(1);
    expect(client.transferPut).toHaveBeenCalledTimes(1);
    expect(client.transferPut.mock.calls[0][1]).toBe(1);
    expect(client.transferFinish).toHaveBeenCalledTimes(1);
    expect(store.get('c1')!.state).toBe('done');

    // And a fresh transfer (the engine has nothing) still sends every chunk.
    store.clear();
    conns.length = 0;
    const client2 = fakeClient({
      transferBegin: vi.fn(async () => ({id: 'xid2', chunk: CHUNK, have: []})),
      transferPut: vi.fn(async (_id: string, n: number) => ({have: n === 0 ? [0] : [0, 1]}))
    });
    conn = plantConn('connected', client2);
    seed(row({key: 'c2', blobKey: 'c2'}));
    await flush();
    expect(client2.transferPut.mock.calls.map((c) => c[1])).toEqual([0, 1]);
    expect(store.get('c2')!.state).toBe('done');
  });

  test('the connected edge outruns the backoff: a queued row retries at once and its attempts reset', async () => {
    // A long backoff, so only the edge (never the timer) can drive a retry
    // inside this test.
    (window as unknown as {__cycTransferBackoffMs?: number}).__cycTransferBackoffMs = 10_000;
    let begins = 0;
    const client = fakeClient({
      transferBegin: vi.fn(async () => {
        begins++;
        if (begins <= 2) throw new Error('pipe died under the begin');
        return {id: 'xid', chunk: CHUNK, have: []};
      }),
      transferPut: vi.fn(async (_id: string, n: number) => ({have: n === 0 ? [0] : [0, 1]}))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);

    seed(row());
    await flush();
    // First attempt failed: queued behind a 10 s backoff.
    expect(client.transferBegin).toHaveBeenCalledTimes(1);
    expect(store.get('c1')!.state).toBe('queued');
    expect(store.get('c1')!.attempts).toBe(1);

    // The pipe flaps: down, then settled again. No timer time passes, yet the
    // edge clears the backoff and retries now.
    sync.noteDown(KEY);
    sync.noteSealed(KEY);
    sync.noteHost(KEY);
    sync.noteSessions(KEY);
    await flush();
    expect(client.transferBegin).toHaveBeenCalledTimes(2);
    // The edge reset attempts to 0 before the retry; its own failure set 1
    // again (without the reset it would read 2).
    expect(store.get('c1')!.attempts).toBe(1);

    // A second edge retries again, and this one lands.
    sync.noteDown(KEY);
    sync.noteSealed(KEY);
    sync.noteHost(KEY);
    sync.noteSessions(KEY);
    await flush();
    expect(client.transferBegin).toHaveBeenCalledTimes(3);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('the disconnected edge cuts the step in flight; the reconnect resumes from the engine acked chunks', async () => {
    const puts: number[] = [];
    let hang = true;
    const client = fakeClient({
      transferBegin: vi.fn(async () => ({id: 'xid', chunk: CHUNK, have: []})),
      transferPut: vi.fn((_id: string, n: number) => {
        puts.push(n);
        if (hang && n === 1) return new Promise<{have: number[]}>(() => {}); // dies on the wire
        return Promise.resolve({have: n === 0 ? [0] : [0, 1]});
      }),
      transferGet: vi.fn(async () => ({have: [0], size: CHUNK + 100, chunk: CHUNK, done: false}))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);

    seed(row());
    await flush();
    // Chunk 0 acked, chunk 1 in flight and hanging on a dead pipe.
    expect(store.get('c1')!.state).toBe('active');
    expect(store.get('c1')!.acked).toEqual([0]);

    // The pipe is known dead: the edge cuts the step at once, no 30 s wait,
    // and the row parks queued with its id and acked kept.
    hang = false;
    sync.noteDown(KEY);
    await flush();
    expect(store.get('c1')!.state).toBe('queued');
    expect(store.get('c1')!.id).toBe('xid');
    expect(store.get('c1')!.acked).toEqual([0]);

    // Reconnect: the GET resyncs have from the engine and only the missing
    // chunk goes again; chunk 0 is never re-PUT.
    sync.noteSealed(KEY);
    sync.noteHost(KEY);
    sync.noteSessions(KEY);
    await flush();
    expect(client.transferGet).toHaveBeenCalledTimes(1);
    expect(puts).toEqual([0, 1, 1]);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('no polling while offline; the connected-edge wake drives it', async () => {
    const client = fakeClient();
    conn = plantConn('disconnected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);

    seed(row());
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    // Offline: nothing was attempted and no timer polls for a reconnect.
    expect(client.transferBegin).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // The connected edge comes from the sync module (sealed AND host AND
    // sessions landed), which the worker subscribes to; nothing else wakes it.
    conn.state = 'connected';
    conn.helloSettled = false;
    sync.noteSealed(conn.key);
    sync.noteHost(conn.key);
    await flush();
    expect(client.transferBegin).not.toHaveBeenCalled(); // not settled yet
    conn.helloSettled = true;
    sync.noteSessions(conn.key);
    await flush();
    await flush();
    expect(client.transferBegin).toHaveBeenCalledTimes(1);
    expect(client.transferFinish).toHaveBeenCalledTimes(1);
  });

  test('vault bytes are released only after finish succeeds', async () => {
    let resolveFinish!: (v: {ok: boolean; status: number; body: unknown}) => void;
    const client = fakeClient({
      transferBegin: vi.fn(async () => ({id: 'xid', chunk: CHUNK, have: []})),
      transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]})),
      transferFinish: vi.fn(
        () => new Promise<{ok: boolean; status: number; body: unknown}>((r) => (resolveFinish = r))
      )
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);

    seed(row());
    await flush();
    // Chunks moved, finish pending: the recording is NOT released yet.
    expect(client.transferFinish).toHaveBeenCalled();
    expect(vi.mocked(clipVault.release)).not.toHaveBeenCalled();

    resolveFinish({ok: true, status: 200, body: {msgId: 'srv-1'}});
    await flush();
    // ...and it is the worker's own release (byTransfer), the one the vault
    // accepts for a key a transfer holds.
    expect(vi.mocked(clipVault.release)).toHaveBeenCalledWith(
      'c1',
      expect.any(String),
      expect.any(Object),
      {byTransfer: true}
    );
    expect(store.get('c1')!.result).toMatchObject({msgId: 'srv-1'});
  });

  // Own image bytes go into the image cache at finish, keyed by the engine
  // URL the echoed message resolves to (client.uploadUrl), BEFORE the vault
  // releases them: a reload paints the bubble from the cache, no fetch.
  test('a finished image upload is written to the image cache under its engine URL before the vault release', async () => {
    const order: string[] = [];
    vi.mocked(putImage).mockImplementationOnce(() => {
      order.push('cache');
    });
    vi.mocked(clipVault.release).mockImplementationOnce(async () => {
      order.push('release');
      return true;
    });
    const client = fakeClient({
      transferFinish: vi.fn(async () => ({
        ok: true,
        status: 200,
        body: {uploadId: 'srv-up-7', name: 'shot.png', mime: 'image/png', size: CHUNK + 100}
      }))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob('image/png')} as never);

    seed(row({kind: 'upload', mime: 'image/png', name: 'shot.png'}));
    await flush();

    expect(store.get('c1')!.state).toBe('done');
    expect(putImage).toHaveBeenCalledTimes(1);
    const [url, blob] = vi.mocked(putImage).mock.calls[0];
    expect(url).toBe('http://xfer-engine.test:9000/upload/srv-up-7');
    expect(client.uploadUrl).toHaveBeenCalledWith('srv-up-7');
    expect(blob.size).toBe(CHUNK + 100);
    expect(blob.type).toBe('image/png');
    expect(order).toEqual(['cache', 'release']);
  });

  test('no image cache write for a voice note or a non-image upload', async () => {
    conn = plantConn('connected', fakeClient());
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    expect(store.get('c1')!.state).toBe('done');
    expect(putImage).not.toHaveBeenCalled();

    const client = fakeClient({
      transferFinish: vi.fn(async () => ({
        ok: true,
        status: 200,
        body: {uploadId: 'srv-up-8', name: 'notes.pdf', mime: 'application/pdf', size: CHUNK + 100}
      }))
    });
    conns.length = 0;
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob('application/pdf')} as never);
    seed(
      row({key: 'c2', blobKey: 'c2', kind: 'upload', mime: 'application/pdf', name: 'notes.pdf'})
    );
    await flush();
    expect(store.get('c2')!.state).toBe('done');
    expect(putImage).not.toHaveBeenCalled();
  });

  // A HEIC sent as its original to an engine that converts it: the finish's
  // uploadId is the engine's JPEG, so the HEIC bytes in hand must never be
  // cached under that URL (a browser that cannot decode HEIC would paint the
  // album's tile broken from the cache).
  test('a HEIC the engine converted is not cached under its JPEG id', async () => {
    const client = fakeClient({
      transferFinish: vi.fn(async () => ({
        ok: true,
        status: 200,
        body: {uploadId: 'srv-jpg-1', name: 'IMG_1.jpg', mime: 'image/jpeg', size: 900,
          original: {uploadId: 'srv-heic-1', name: 'IMG_1.HEIC', mime: 'image/heic', size: CHUNK + 100}}
      }))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob('image/heic')} as never);
    seed(row({kind: 'upload', mime: 'image/heic', name: 'IMG_1.HEIC'}));
    await flush();
    expect(store.get('c1')!.state).toBe('done');
    expect(putImage).not.toHaveBeenCalled();
    expect(clipVault.release).toHaveBeenCalled();
  });

  test("a HEIC the engine could not convert (fronted 415) is gone with the engine's own words", async () => {
    const s = sessions.get(SID)!;
    const m = {id: 'o415', role: 'user', kind: 'text', text: '', ts: 1, status: 'sending', cid: 'o415',
      sendPct: 0} as CycEngineMessage;
    s.messages.push(m);
    conn = plantConn('connected', fakeClient({
      transferFinish: vi.fn(async () => ({ok: false, status: 415, fronted: true,
        body: {error: 'the HEIC photo is 10000 x 8000 (80 MP), over the 50 MP this engine converts'}}))
    }));
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob('image/heic')} as never);
    seed(row({key: 'k415', blobKey: 'k415', kind: 'upload', ownerCid: 'o415', mime: 'image/heic'}));
    await flush();
    const said = 'the HEIC photo is 10000 x 8000 (80 MP), over the 50 MP this engine converts';
    // its album tile, waiting for an engine copy that will never come, is let go
    expect(noEngineCopy).toHaveBeenCalledWith('k415');
    expect(store.get('k415')!.state).toBe('gone');
    expect(store.get('k415')!.refused).toBe(said);
    expect(m).toMatchObject({status: 'failed', sendGone: true, failReason: said});
  });

  test('gone only on a definitive 4xx (size cap), and it releases the bytes', async () => {
    const err = Object.assign(new Error('too large'), {status: 413});
    const client = fakeClient({transferBegin: vi.fn(async () => Promise.reject(err))});
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);

    seed(row());
    await flush();
    const r = store.get('c1')!;
    expect(r.state).toBe('gone');
    expect(vi.mocked(clipVault.release)).toHaveBeenCalled();
    // The owning intent is failed with it (definitive on disk).
    expect(outboxFailed).toEqual(['c1']);
  });

  for (const status of [400, 422]) {
    test(`a ${status} from the transfer routes is gone too`, async () => {
      const err = Object.assign(new Error('refused'), {status});
      const client = fakeClient({
        transferPut: vi.fn(async () => Promise.reject(err))
      });
      conn = plantConn('connected', client);
      vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
      seed(row());
      await flush();
      expect(store.get('c1')!.state).toBe('gone');
      expect(vi.getTimerCount()).toBe(0);
    });
  }

  test("the fronted route's own 4xx at finish (x-cyc-fronted) is gone; 409 is a resync", async () => {
    // 415 is /upload's own refusal, handed back through finish verbatim and
    // marked fronted by the engine's x-cyc-fronted: 1 header.
    const client = fakeClient({
      transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]})),
      transferFinish: vi.fn(async () => ({
        ok: false,
        status: 415,
        body: {error: 'bad type'},
        fronted: true
      }))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row({kind: 'upload'}));
    await flush();
    expect(store.get('c1')!.state).toBe('gone');
    expect(outboxFailed).toEqual(['c1']);

    // 409 (engine says incomplete): never gone; backs off, GET resyncs, done.
    store.clear();
    outboxFailed.length = 0;
    let fin = 0;
    const client2 = fakeClient({
      transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]})),
      transferGet: vi.fn(async () => ({have: [0], size: CHUNK + 100, chunk: CHUNK, done: false})),
      transferFinish: vi.fn(async () => {
        fin++;
        return fin === 1
          ? {ok: false, status: 409, body: null}
          : {ok: true, status: 200, body: {msgId: 'm'}};
      })
    });
    conns.length = 0;
    conn = plantConn('connected', client2);
    seed(row({key: 'c2', blobKey: 'c2'}));
    await flush();
    expect(store.get('c2')!.state).toBe('queued');
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(client2.transferGet).toHaveBeenCalledTimes(1);
    expect(store.get('c2')!.state).toBe('done');
    expect(outboxFailed).toEqual([]);
  });

  for (const status of [401, 403, 429]) {
    test(`a ${status} at finish WITHOUT x-cyc-fronted is the transfer route's own: retried, never gone`, async () => {
      let fin = 0;
      const client = fakeClient({
        transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]})),
        transferFinish: vi.fn(async () => {
          fin++;
          return fin === 1
            ? {ok: false, status, body: {error: 'not now'}, fronted: false}
            : {ok: true, status: 200, body: {msgId: 'srv-3'}, fronted: true};
        })
      });
      conn = plantConn('connected', client);
      vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
      seed(row());
      await flush();
      expect(store.get('c1')!.state).toBe('queued');
      expect(outboxFailed).toEqual([]);
      expect(vi.mocked(clipVault.release)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(50);
      await flush();
      expect(store.get('c1')!.state).toBe('done');
      expect(client.transferFinish).toHaveBeenCalledTimes(2);
    });
  }

  test('a 422 at finish is gone even without the fronted mark; a fronted 4xx of any code is gone', async () => {
    const client = fakeClient({
      transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]})),
      transferFinish: vi.fn(async () => ({
        ok: false,
        status: 422,
        body: {error: 'hash mismatch'},
        fronted: false
      }))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    expect(store.get('c1')!.state).toBe('gone');
    expect(outboxFailed).toEqual(['c1']);

    store.clear();
    outboxFailed.length = 0;
    conns.length = 0;
    const client2 = fakeClient({
      transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]})),
      transferFinish: vi.fn(async () => ({
        ok: false,
        status: 429,
        body: {error: 'slow down'},
        fronted: true
      }))
    });
    conn = plantConn('connected', client2);
    seed(row({key: 'c2', blobKey: 'c2'}));
    await flush();
    expect(store.get('c2')!.state).toBe('gone');
    expect(outboxFailed).toEqual(['c2']);
  });

  test('prune removes done and gone rows of the settled message only, never live ones', async () => {
    const now = Date.now();
    store.set('v1', row({key: 'v1', blobKey: 'v1', state: 'done', createdAt: now}));
    store.set(
      'a1',
      row({
        key: 'a1',
        blobKey: 'a1',
        kind: 'upload',
        ownerCid: 'm1',
        state: 'done',
        createdAt: now + 1
      })
    );
    store.set(
      'a2',
      row({
        key: 'a2',
        blobKey: 'a2',
        kind: 'upload',
        ownerCid: 'm1',
        state: 'gone',
        createdAt: now + 2
      })
    );
    store.set(
      'a3',
      row({
        key: 'a3',
        blobKey: 'a3',
        kind: 'upload',
        ownerCid: 'm1',
        state: 'queued',
        createdAt: now + 3
      })
    );
    store.set(
      'o1',
      row({
        key: 'o1',
        blobKey: 'o1',
        kind: 'upload',
        ownerCid: 'm2',
        state: 'done',
        createdAt: now + 4
      })
    );

    // the voice note's own key is its cid
    expect(prune('v1')).toBe(1);
    expect(store.has('v1')).toBe(false);
    // the attachment message: its done + gone rows go, the queued one stays
    expect(prune('m1')).toBe(2);
    expect([...store.keys()].sort()).toEqual(['a3', 'o1']);
    // another message's rows are untouched, and a second prune is a no-op
    expect(prune('m1')).toBe(0);
    expect(store.has('o1')).toBe(true);
  });

  test('cancel removes queued AND active rows of the discarded message, releases their bytes, DELETEs a begun id', async () => {
    const client = fakeClient({transferDelete: vi.fn(async () => {})});
    conn = plantConn('connected', client);
    const now = Date.now();
    // A voice note still queued (engine was offline when it was discarded).
    store.set('v1', row({key: 'v1', blobKey: 'v1', state: 'queued', createdAt: now}));
    // An attachment message: one row active with an engine id, one queued, one done.
    store.set(
      'a1',
      row({
        key: 'a1',
        blobKey: 'a1',
        kind: 'upload',
        ownerCid: 'm1',
        state: 'active',
        id: 'xa1',
        createdAt: now + 1
      })
    );
    store.set(
      'a2',
      row({
        key: 'a2',
        blobKey: 'a2',
        kind: 'upload',
        ownerCid: 'm1',
        state: 'queued',
        createdAt: now + 2
      })
    );
    store.set(
      'a3',
      row({
        key: 'a3',
        blobKey: 'a3',
        kind: 'upload',
        ownerCid: 'm1',
        state: 'done',
        createdAt: now + 3
      })
    );
    // Another message's queued row must be untouched.
    store.set(
      'o1',
      row({
        key: 'o1',
        blobKey: 'o1',
        kind: 'upload',
        ownerCid: 'm2',
        state: 'queued',
        createdAt: now + 4
      })
    );

    expect(cancel('v1')).toBe(1);
    expect(store.has('v1')).toBe(false);
    expect(vi.mocked(clipVault.release)).toHaveBeenCalledWith(
      'v1',
      expect.any(String),
      expect.any(Object),
      {byTransfer: true}
    );

    expect(cancel('m1')).toBe(3);
    expect([...store.keys()].sort()).toEqual(['o1']);
    // The live rows' bytes are released by the worker's own release; the done
    // row released its bytes at finish already, so it is not released again.
    const released = vi
      .mocked(clipVault.release)
      .mock.calls.map((c) => c[0])
      .sort();
    expect(released).toEqual(['a1', 'a2', 'v1']);
    // Only the row the engine had begun gets a DELETE, once.
    expect(client.transferDelete).toHaveBeenCalledTimes(1);
    expect(client.transferDelete).toHaveBeenCalledWith('xa1');
    // A second cancel is a no-op; the other message's row is untouched.
    expect(cancel('m1')).toBe(0);
    expect(store.get('o1')!.state).toBe('queued');
  });

  test('cancel under an in-flight chunk: the worker stops, PUTs no more chunks, never finishes', async () => {
    // Chunk 0 is held in the air; the pipelined chunk 1 resolves at once. The
    // worker keeps both segments outstanding, so a cancel must stop it and the
    // late resolve of the held chunk must never drive a finish.
    let resolvePut!: (v: {have: number[]}) => void;
    let held = false;
    const client = fakeClient({
      transferPut: vi.fn(
        (_id: string, n: number) =>
          new Promise<{have: number[]}>((r) => {
            if (n === 0 && !held) {
              held = true;
              resolvePut = r;
            } else r({have: [n]});
          })
      ),
      transferDelete: vi.fn(async () => {})
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    // Both segments were fired (pipelined); chunk 0 is still in the air.
    expect(client.transferPut).toHaveBeenCalledTimes(2);
    expect(store.get('c1')!.state).toBe('active');
    expect(store.get('c1')!.id).toBe('xid');

    // The note is discarded while chunk 0 is still in the air.
    expect(cancel('c1')).toBe(1);
    expect(store.has('c1')).toBe(false);
    expect(client.transferDelete).toHaveBeenCalledWith('xid');

    // The held chunk lands late: the worker notices the row is gone and stops.
    resolvePut({have: [0]});
    await flush();
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(client.transferPut).toHaveBeenCalledTimes(2); // no more segments went
    expect(client.transferFinish).not.toHaveBeenCalled();
    // ...and the row is not written back (a put would resurrect it).
    expect(store.has('c1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    // The worker's slot is free again: a fresh row moves as normal.
    seed(row({key: 'c2', blobKey: 'c2'}));
    await flush();
    expect(store.get('c2')!.state).toBe('done');
  });

  test('cancel ABORTS the step in flight at once (the chunk PUT is cut, not waited out)', async () => {
    // Every PUT observes its AbortSignal, as a real fetch does: it settles only
    // by abort. All the pipelined segments are outstanding at once, so a cancel
    // must cut ALL their signals now, not just one, and not wait out any
    // deadline.
    const putSignals: AbortSignal[] = [];
    const client = fakeClient({
      transferPut: vi.fn(
        (_id: string, _n: number, _b: Blob, opts?: {signal?: AbortSignal}) =>
          new Promise<{have: number[]}>((_r, reject) => {
            if (opts?.signal) putSignals.push(opts.signal);
            opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true
            });
          })
      ),
      transferDelete: vi.fn(async () => {})
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    // Both segments are in the air; neither signal is cut yet.
    expect(client.transferPut).toHaveBeenCalledTimes(2);
    expect(putSignals).toHaveLength(2);
    expect(putSignals.every((s) => !s.aborted)).toBe(true);

    expect(cancel('c1')).toBe(1);
    // EVERY in-flight request's signal is cut NOW, not at any step deadline.
    expect(putSignals.every((s) => s.aborted)).toBe(true);
    await flush();
    // Nothing more moved, nothing written back, no timer left running.
    expect(client.transferPut).toHaveBeenCalledTimes(2);
    expect(client.transferFinish).not.toHaveBeenCalled();
    expect(store.has('c1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('reclaim ABORTS the step in flight too', async () => {
    let putSignal: AbortSignal | undefined;
    const client = fakeClient({
      transferPut: vi.fn(
        (_id: string, _n: number, _b: Blob, opts?: {signal?: AbortSignal}) =>
          new Promise<{have: number[]}>((_r, reject) => {
            putSignal = opts?.signal;
            opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true
            });
          })
      ),
      transferDelete: vi.fn(async () => {})
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    expect(putSignal?.aborted).toBe(false);
    expect(reclaim('c1')).toBe(true);
    expect(putSignal?.aborted).toBe(true);
    await flush();
    expect(store.has('c1')).toBe(false);
    // The bytes stay parked: they are the recording the composer takes back.
    expect(vi.mocked(clipVault.release)).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a later identical re-send after cancel is ONE fresh transfer under the same key', async () => {
    // Offline conn so the worker parks the bytes but moves nothing.
    conn = plantConn('disconnected', fakeClient());
    store.set('c1', row({state: 'queued'}));
    expect(cancel('c1')).toBe(1);
    expect(store.has('c1')).toBe(false);

    // The identical re-send (same content, same key): exactly one new row.
    enqueue(twoChunkBlob(), {key: 'c1', sessionId: SID, kind: 'user-audio'});
    await enqueued('c1');
    await flush();
    const fresh = store.get('c1');
    expect(fresh).toBeDefined();
    expect(fresh!.state).toBe('queued');
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(1);

    // A racing second enqueue still ends in the one live row.
    enqueue(twoChunkBlob(), {key: 'c1', sessionId: SID, kind: 'user-audio'});
    await enqueued('c1');
    await flush();
    expect(store.get('c1')).toBe(fresh);
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(1);
  });

  test('a 413 at begin names the cap on the row and the bubble: the engine max, else the known kind cap', async () => {
    const s = sessions.get(SID)!;
    const msg = {
      id: 'm1',
      role: 'user',
      kind: 'voice',
      text: '',
      ts: 1,
      status: 'sending',
      cid: 'c1'
    } as CycEngineMessage;
    s.messages.push(msg);
    const err = Object.assign(new Error('too large'), {status: 413, max: 256 * 1024});
    const client = fakeClient({transferBegin: vi.fn(async () => Promise.reject(err))});
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    expect(store.get('c1')!.state).toBe('gone');
    expect(store.get('c1')!.refused).toBe('too large (over 256 KB)');
    expect(msg.status).toBe('failed');
    expect(msg.failReason).toBe('too large (over 256 KB)');

    // No max in the 413: the kind's known cap (300 MB user-audio, 2 GB upload).
    // An attachment names its own size and the limit, in the card's units.
    store.clear();
    conns.length = 0;
    const bare = Object.assign(new Error('too large'), {status: 413});
    const client2 = fakeClient({transferBegin: vi.fn(async () => Promise.reject(bare))});
    conn = plantConn('connected', client2);
    seed(row({key: 'c2', blobKey: 'c2'}));
    seed(row({key: 'c3', blobKey: 'c3', kind: 'upload', ownerCid: 'm3', size: 2500000000}));
    await flush();
    expect(store.get('c2')!.refused).toBe('too large (over 300 MB)');
    expect(store.get('c3')!.refused).toBe('File too large: 2.33 GB, limit 2 GB');

    // Any other definitive refusal of a voice note carries no reason: its
    // generic copy stands.
    store.clear();
    conns.length = 0;
    const bad = Object.assign(new Error('bad'), {status: 400});
    conn = plantConn(
      'connected',
      fakeClient({transferBegin: vi.fn(async () => Promise.reject(bad))})
    );
    seed(row({key: 'c4', blobKey: 'c4'}));
    await flush();
    expect(store.get('c4')!.state).toBe('gone');
    expect(store.get('c4')!.refused).toBeUndefined();
  });

  test('every engine refusal of an attachment names a reason, and its bubble is failed for good', async () => {
    // A refused file used to show only a red tick (no reason, no way out):
    // the owner read it as a stuck upload (2026-12-12). 400 and 422 say what
    // happened too, and the bubble is marked gone (removal, not a retry).
    const s = sessions.get(SID)!;
    const msgs: Record<string, CycEngineMessage> = {};
    for (const cid of ['o400', 'o422']) {
      msgs[cid] = {id: cid, role: 'user', kind: 'text', text: '', ts: 1, status: 'sending', cid,
        sendPct: 0} as CycEngineMessage;
      s.messages.push(msgs[cid]);
    }
    const bad = Object.assign(new Error('bad'), {status: 400});
    conn = plantConn('connected', fakeClient({transferBegin: vi.fn(async () => Promise.reject(bad))}));
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob('video/mp4')} as never);
    seed(row({key: 'k400', blobKey: 'k400', kind: 'upload', ownerCid: 'o400', mime: 'video/mp4'}));
    await flush();
    expect(store.get('k400')!.refused).toBe('the engine refused this file (400)');
    expect(msgs.o400).toMatchObject({status: 'failed', sendGone: true,
      failReason: 'the engine refused this file (400)'});
    expect(msgs.o400.sendPct).toBeUndefined();

    store.clear();
    conns.length = 0;
    conn = plantConn('connected', fakeClient({
      transferFinish: vi.fn(async () => ({ok: false, status: 422, body: {error: 'hash mismatch'}}))
    }));
    seed(row({key: 'k422', blobKey: 'k422', kind: 'upload', ownerCid: 'o422', mime: 'video/mp4'}));
    await flush();
    expect(store.get('k422')!.refused).toBe('the file arrived damaged (checksum mismatch)');
    expect(msgs.o422).toMatchObject({status: 'failed', sendGone: true});
    expect(outboxFailed).toEqual(['o400', 'o422']);
  });

  test('404 on PUT is NOT gone: the app forgets the id and begins again from zero', async () => {
    // First begin hands out id A, chunk 0 lands, then the engine has lost the
    // dir (404 on chunk 1). The app re-begins at once (id B), and PUTs every
    // chunk again from zero.
    let begins = 0;
    let lost = true;
    const client = fakeClient({
      transferBegin: vi.fn(async () => {
        begins++;
        return {id: begins === 1 ? 'A' : 'B', chunk: CHUNK, have: []};
      }),
      transferPut: vi.fn(async (id: string, n: number) => {
        if (id === 'A' && n === 1 && lost) {
          lost = false;
          throw Object.assign(new Error('gone'), {status: 404});
        }
        return {have: n === 0 ? [0] : [0, 1]};
      })
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    await flush();
    const r = store.get('c1')!;
    expect(r.state).toBe('done');
    expect(r.id).toBe('B');
    expect(client.transferBegin).toHaveBeenCalledTimes(2);
    // PUT log: A/0, A/1 (404), B/0, B/1: chunk 0 went again, from zero.
    const log = client.transferPut.mock.calls.map((c) => `${c[0]}/${c[1]}`);
    expect(log).toEqual(['A/0', 'A/1', 'B/0', 'B/1']);
    expect(vi.mocked(clipVault.release)).toHaveBeenCalledTimes(1);
    expect(outboxFailed).toEqual([]);
  });

  test('404 on the GET resync after a reload and on finish both re-begin, never gone', async () => {
    // GET: the row remembers id A and acked [0]; the engine no longer knows A.
    const client = fakeClient({
      transferGet: vi.fn(async () =>
        Promise.reject(Object.assign(new Error('nope'), {status: 404}))
      ),
      transferBegin: vi.fn(async () => ({id: 'B', chunk: CHUNK, have: []})),
      transferPut: vi.fn(async (_id: string, n: number) => ({have: n === 0 ? [0] : [0, 1]}))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    hydrateRows = [row({id: 'A', acked: [0]})];
    await hydrateTransfers();
    await flush();
    await flush();
    expect(store.get('c1')!.state).toBe('done');
    expect(store.get('c1')!.id).toBe('B');
    expect(client.transferPut.mock.calls.map((c) => c[1])).toEqual([0, 1]);

    // finish: every chunk acked, then the dir vanished before finish.
    store.clear();
    conns.length = 0;
    let fin = 0;
    const client2 = fakeClient({
      transferBegin: vi.fn(async () => ({id: fin === 0 ? 'A' : 'B', chunk: CHUNK, have: []})),
      transferPut: vi.fn(async (_id: string, n: number) => ({have: n === 0 ? [0] : [0, 1]})),
      transferFinish: vi.fn(async () => {
        fin++;
        return fin === 1
          ? {ok: false, status: 404, body: null}
          : {ok: true, status: 200, body: {msgId: 'm'}};
      })
    });
    conn = plantConn('connected', client2);
    seed(row({key: 'c2', blobKey: 'c2'}));
    await flush();
    await flush();
    expect(store.get('c2')!.state).toBe('done');
    expect(client2.transferBegin).toHaveBeenCalledTimes(2);
    expect(client2.transferPut).toHaveBeenCalledTimes(4);
    expect(outboxFailed).toEqual([]);
  });

  test('one 30 s deadline per step, owned by the worker: a stalled PUT is aborted and retried', async () => {
    let seen: AbortSignal | undefined;
    let stalls = 0;
    const client = fakeClient({
      transferPut: vi.fn((_id: string, n: number, _b: Blob, opts?: {signal?: AbortSignal}) => {
        if (stalls++ === 0) {
          seen = opts?.signal;
          return new Promise(() => {}); // never answers
        }
        return Promise.resolve({have: n === 0 ? [0] : [0, 1]});
      })
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row());
    await flush();
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen!.aborted).toBe(false);
    expect(store.get('c1')!.state).toBe('active');

    // Just under the deadline: still waiting, not aborted.
    await vi.advanceTimersByTimeAsync(STEP_DEADLINE_MS - 1);
    expect(seen!.aborted).toBe(false);
    expect(store.get('c1')!.state).toBe('active');
    // The deadline: the request is aborted and the transfer backs off (not gone).
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(seen!.aborted).toBe(true);
    expect(store.get('c1')!.state).toBe('queued');
    expect(store.get('c1')!.attempts).toBe(1);
    // ...then the retry lands.
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(store.get('c1')!.state).toBe('done');
    // Every step got a signal from the same deadline (begin, GET, PUT, finish).
    expect(client.transferBegin.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(client.transferFinish.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  test('begin carries durationS and the owning cid for an attachment row', async () => {
    const client = fakeClient({
      transferPut: vi.fn(async (_id: string, n: number) => ({have: n === 0 ? [0] : [0, 1]}))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);
    seed(row({kind: 'upload', name: 'take.m4a', durationS: 42, ownerCid: 'msg-1'}));
    await flush();
    expect(client.transferBegin.mock.calls[0][0]).toMatchObject({
      kind: 'upload',
      name: 'take.m4a',
      durationS: 42,
      cid: 'msg-1'
    });
  });

  test('a network error is NOT gone: it backs off and retries (never on 5xx either)', async () => {
    let attempts = 0;
    const client = fakeClient({
      transferBegin: vi.fn(async () => {
        attempts++;
        if (attempts === 1) throw new Error('socket hiccup'); // transient, no status
        return {id: 'xid', chunk: CHUNK, have: []};
      }),
      transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]}))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);

    seed(row());
    await flush();
    // First attempt failed: still not gone, a backoff timer is armed.
    expect(store.get('c1')!.state).not.toBe('gone');
    expect(store.get('c1')!.attempts).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    // Let the backoff elapse: the retry begins, PUTs, finishes.
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(client.transferBegin).toHaveBeenCalledTimes(2);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('a 5xx at finish is transient too: retried, not gone', async () => {
    let fin = 0;
    const client = fakeClient({
      transferPut: vi.fn(async (_id: string, n: number) => ({have: [n]})),
      transferFinish: vi.fn(async () => {
        fin++;
        return fin === 1
          ? {ok: false, status: 503, body: null}
          : {ok: true, status: 200, body: {msgId: 'srv-2'}};
      })
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: twoChunkBlob()} as never);

    seed(row());
    await flush();
    expect(store.get('c1')!.state).not.toBe('gone');
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(store.get('c1')!.state).toBe('done');
    expect(client.transferFinish).toHaveBeenCalledTimes(2);
  });

  test('enqueue is idempotent per live key: a second enqueue stands down; only a gone row is re-queued', async () => {
    // Offline conn so the worker parks the bytes but moves nothing.
    conn = plantConn('disconnected', fakeClient());
    enqueue(twoChunkBlob(), {key: 'dup', sessionId: SID, kind: 'user-audio'});
    await enqueued('dup');
    await flush();
    const first = store.get('dup');
    expect(first).toBeDefined();
    expect(first!.state).toBe('queued');
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(1);

    // Two paths racing to move the same recording end in ONE transfer: the
    // second enqueue neither re-parks nor replaces the live row.
    enqueue(twoChunkBlob(), {key: 'dup', sessionId: SID, kind: 'user-audio'});
    await enqueued('dup');
    await flush();
    expect(store.get('dup')).toBe(first);
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(1);

    // A gone row is the retry of a refused send: that one IS re-queued.
    first!.state = 'gone';
    enqueue(twoChunkBlob(), {key: 'dup', sessionId: SID, kind: 'user-audio'});
    await enqueued('dup');
    await flush();
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(2);
    expect(store.get('dup')!.state).toBe('queued');
  });

  test('reclaim: a live row goes WITHOUT releasing the bytes; a settled row is refused', async () => {
    const client = fakeClient({transferDelete: vi.fn(async () => {})});
    conn = plantConn('connected', client);
    const now = Date.now();
    store.set('e1', row({key: 'e1', blobKey: 'e1', state: 'queued', id: 'xe1', createdAt: now}));
    store.set('d1', row({key: 'd1', blobKey: 'd1', state: 'done', createdAt: now + 1}));

    // The uncommitted recording's row goes; its bytes are NOT released (they
    // are the recording the composer takes back), and the partial the engine
    // had begun is DELETEd best-effort.
    expect(reclaim('e1')).toBe(true);
    expect(store.has('e1')).toBe(false);
    expect(vi.mocked(clipVault.release)).not.toHaveBeenCalled();
    expect(client.transferDelete).toHaveBeenCalledTimes(1);
    expect(client.transferDelete).toHaveBeenCalledWith('xe1');

    // A done row settled its bytes already: not the composer's to take back.
    expect(reclaim('d1')).toBe(false);
    expect(store.has('d1')).toBe(true);

    // A key with no row at all is already free.
    expect(reclaim('nope')).toBe(true);
  });

  test('send after reclaim is ONE fresh transfer: the freed key enqueues again, dedup guards a second', async () => {
    // Offline conn so the worker parks the bytes but moves nothing.
    conn = plantConn('disconnected', fakeClient());
    store.set('e1', row({key: 'e1', blobKey: 'e1', state: 'queued'}));
    expect(reclaim('e1')).toBe(true);
    expect(store.has('e1')).toBe(false);

    enqueue(twoChunkBlob(), {key: 'e1', sessionId: SID, kind: 'user-audio'});
    await enqueued('e1');
    await flush();
    const fresh = store.get('e1');
    expect(fresh).toBeDefined();
    expect(fresh!.state).toBe('queued');
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(1);

    // The restored clip sent twice by racing paths still moves once.
    enqueue(twoChunkBlob(), {key: 'e1', sessionId: SID, kind: 'user-audio'});
    await enqueued('e1');
    await flush();
    expect(store.get('e1')).toBe(fresh);
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(1);
  });

  // ---- pipelined-streaming proofs (this build) ----------------------------

  test('fail-before serialization proof: the serial reference stays at 1 in-flight; the pipelined worker overlaps and its window grows on a clear path', async () => {
    const N = 8;
    const delay = 1000;

    // A PUT that resolves only after `delay`, tracking concurrent in-flight so
    // the proof is non-vacuous in BOTH directions: max === 1 is real (serial),
    // max > 1 is real (pipelined).
    function trackingPut() {
      let inFlight = 0;
      let maxInFlight = 0;
      const fn = vi.fn((_id: string, n: number, ..._rest: unknown[]) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<{have: number[]}>((resolve) =>
          setTimeout(() => {
            inFlight--;
            resolve({have: [n]});
          }, delay)
        );
      });
      return {fn, max: () => maxInFlight};
    }

    // Reference: the OLD serial loop, ported verbatim (await each PUT before the
    // next). It cannot overlap; its max in-flight stays 1 and it needs one delay
    // window PER segment.
    const serial = trackingPut();
    const serialBytes = nChunkBlob(N);
    async function serialMoveBytes(): Promise<void> {
      for (let n = 0; n < N; n++) {
        await serial.fn(
          'sid',
          n,
          serialBytes.slice(n * CHUNK, Math.min((n + 1) * CHUNK, serialBytes.size))
        );
      }
    }
    const serialDone = serialMoveBytes();
    // After ONE window the serial loop has resolved segment 0 and issued (only)
    // segment 1: it is blocked awaiting it, never overlapping.
    await vi.advanceTimersByTimeAsync(delay);
    expect(serial.fn).toHaveBeenCalledTimes(2);
    expect(serial.max()).toBe(1);
    // It takes N windows in total to finish.
    for (let i = 0; i < N; i++) await vi.advanceTimersByTimeAsync(delay);
    await serialDone;
    expect(serial.fn).toHaveBeenCalledTimes(N);
    expect(serial.max()).toBe(1);

    // The real pipelined worker, same delayed mock: it starts with the floor
    // window in the air (overlapping, unlike the serial loop), and since every
    // answer takes the same time (no queue builds) the window doubles per
    // round trip: 2, then 4, then the rest.
    const pipe = trackingPut();
    const client = fakeClient({transferPut: pipe.fn});
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await flush();
    expect(pipe.fn).toHaveBeenCalledTimes(WINDOW_MIN);
    expect(pipe.max()).toBe(WINDOW_MIN);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
    }
    expect(pipe.fn).toHaveBeenCalledTimes(N);
    expect(pipe.max()).toBeGreaterThan(WINDOW_MIN);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('union: an out-of-order resolve never regresses acked (a stale smaller have cannot shrink it)', async () => {
    const N = WINDOW_MIN; // one full floor window in the air
    const resolvers: Array<(v: {have: number[]}) => void> = [];
    const client = fakeClient({
      transferPut: vi.fn(() => new Promise<{have: number[]}>((r) => resolvers.push(r)))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await flush();
    expect(resolvers).toHaveLength(N);
    const all = Array.from({length: N}, (_v, i) => i);

    // The LAST segment resolves first with the full cumulative have.
    resolvers[N - 1]({have: all});
    await flush();
    expect(store.get('c1')!.acked).toEqual(all);

    // A later, stale, SMALLER have from an earlier segment must not regress it.
    resolvers[0]({have: [0]});
    await flush();
    expect(store.get('c1')!.acked).toEqual(all);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('the window starts at WINDOW_MIN and never exceeds WINDOW_MAX, refilling as answers come', async () => {
    const N = 60; // well over the ceiling
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    const client = fakeClient({
      transferPut: vi.fn((_id: string, n: number) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<{have: number[]}>((resolve) => {
          resolvers.push(() => {
            inFlight--;
            resolve({have: [n]});
          });
        });
      })
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await flush();
    // The floor window first.
    expect(inFlight).toBe(WINDOW_MIN);
    expect(client.transferPut).toHaveBeenCalledTimes(WINDOW_MIN);

    // Instant answers (no queue at all): the window grows to its ceiling and
    // never past it.
    let drained = 0;
    while (resolvers.length > 0 && drained < N) {
      resolvers.shift()!();
      drained++;
      await flush();
      expect(inFlight).toBeLessThanOrEqual(WINDOW_MAX);
    }
    expect(maxInFlight).toBeGreaterThanOrEqual(WINDOW_MAX - 1);
    expect(maxInFlight).toBeLessThanOrEqual(WINDOW_MAX);
    expect(client.transferPut).toHaveBeenCalledTimes(N);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('disconnect mid-stream: outstanding rejections park the row, acked keeps every engine-confirmed segment, resume PUTs only the missing', async () => {
    const N = 4;
    const resolvers = new Map<number, (v: {have: number[]}) => void>();
    const client = fakeClient({
      transferBegin: vi.fn(async () => ({id: 'xid', chunk: CHUNK, have: [] as number[]})),
      transferPut: vi.fn(
        (_id: string, n: number) =>
          new Promise<{have: number[]}>((resolve) => resolvers.set(n, resolve))
      ),
      transferGet: vi.fn(async () => ({
        have: [0, 1],
        size: nChunkSize(N),
        chunk: CHUNK,
        done: false
      }))
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await flush();
    // One floor window (0, 1) fired and outstanding.
    expect(client.transferPut).toHaveBeenCalledTimes(WINDOW_MIN);

    // Both confirm out of order; the window refills: 2, 3 are now in the air.
    resolvers.get(1)!({have: [0, 1]});
    resolvers.get(0)!({have: [0]});
    await flush();
    expect(store.get('c1')!.acked).toEqual([0, 1]);
    expect(client.transferPut).toHaveBeenCalledTimes(4);

    // The pipe drops: the disconnected edge cuts the outstanding PUTs, they
    // reject, and the row parks queued with its id and its confirmed acked kept.
    sync.noteDown(KEY);
    await flush();
    expect(store.get('c1')!.state).toBe('queued');
    expect(store.get('c1')!.id).toBe('xid');
    expect(store.get('c1')!.acked).toEqual([0, 1]);

    // Reconnect: the GET resyncs have=[0,1] and only the missing 2, 3 go again.
    client.transferPut.mockReset();
    client.transferPut.mockImplementation(async (_id: string, n: number) => ({have: [0, 1, n]}));
    sync.noteSealed(KEY);
    sync.noteHost(KEY);
    sync.noteSessions(KEY);
    await flush();
    expect(client.transferGet).toHaveBeenCalledTimes(1);
    expect(client.transferPut.mock.calls.map((c) => c[1]).sort((a, b) => a - b)).toEqual([2, 3]);
    expect(store.get('c1')!.state).toBe('done');
  });

  // A fake sealed channel with a simulated send buffer and a low-water mark:
  // `transferPut` adds a segment to the buffer, `tunnelDrain` resolves only
  // while the buffer is under the mark (parking a waiter otherwise), and the
  // buffer falls back under the mark as the test drains/acks segments. This is
  // the THROTTLED fake the drain gate was missing: it proves the pipeline is
  // paced by the drain, not just by the window, and that each segment's
  // deadline anchors at its own post-drain send.
  function throttledChannel(lowSegs: number) {
    let buffered = 0;
    const drainWaiters: Array<() => void> = [];
    const responders: Array<(v: {have: number[]}) => void> = [];
    const signals: Array<AbortSignal | undefined> = [];
    let acked = 0;
    const wake = () => {
      if (buffered < lowSegs) for (const w of drainWaiters.splice(0)) w();
    };
    const transferPut = vi.fn(
      (_id: string, _n: number, _b: Blob, opts?: {signal?: AbortSignal}) => {
        buffered++;
        signals.push(opts?.signal);
        return new Promise<{have: number[]}>((resolve) => responders.push(resolve));
      }
    );
    const tunnelDrain = vi.fn(() =>
      buffered < lowSegs ? Promise.resolve() : new Promise<void>((r) => drainWaiters.push(r))
    );
    // The wire moved a segment's bytes out of the buffer (no ack yet).
    const drainOne = () => {
      if (buffered > 0) buffered--;
      wake();
    };
    // The engine acked the oldest still-pending segment (cumulative have).
    const respondOne = () => {
      const cum = Array.from({length: ++acked}, (_v, i) => i);
      responders.shift()?.({have: cum});
    };
    const flushOne = () => {
      drainOne();
      respondOne();
    };
    return {
      transferPut,
      tunnelDrain,
      drainOne,
      respondOne,
      flushOne,
      signals,
      buffered: () => buffered,
      pending: () => responders.length
    };
  }

  test('the drain gates dispatch below the window: a throttled channel holds the pipeline under the window', async () => {
    const N = 6;
    const chan = throttledChannel(1); // low-water mark of one buffered segment
    const client = fakeClient({transferPut: chan.transferPut, tunnelDrain: chan.tunnelDrain});
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await flush();
    // The drain blocked at the low-water mark: dispatch is parked at 1 in the
    // buffer, though both the window and the file are larger. Here what gates
    // the pipeline is the drain, not the window.
    expect(chan.transferPut).toHaveBeenCalledTimes(1);
    expect(WINDOW_MIN).toBeGreaterThan(1);
    expect(chan.tunnelDrain).toHaveBeenCalled();
    // Draining/acking one segment at a time refills dispatch one at a time: the
    // number of PUTs fired tracks the drain, and the whole file completes.
    for (let guard = 0; guard < 100 && store.get('c1')!.state !== 'done'; guard++) {
      chan.flushOne();
      await flush();
      expect(chan.buffered()).toBeLessThanOrEqual(1);
    }
    expect(chan.transferPut).toHaveBeenCalledTimes(N);
    expect(store.get('c1')!.state).toBe('done');
  });

  test('per-segment deadlines do not co-anchor: a later-dispatched segment times out on its own clock, not the first segment start', async () => {
    const chan = throttledChannel(2); // segment 0 sends, segment 1 waits on the drain
    // The PUTs never answer: the test watches only when each segment's own 30 s
    // deadline fires (i.e. when its abort signal trips).
    const client = fakeClient({transferPut: chan.transferPut, tunnelDrain: chan.tunnelDrain});
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(2)} as never);
    seed(row({size: nChunkSize(2)}));
    await flush();
    // Both fired, but segment 1's frames are still behind the drain: its 30 s
    // deadline is NOT armed at dispatch (that would co-anchor it with 0).
    expect(chan.signals).toHaveLength(2);
    expect(chan.signals[0]!.aborted).toBe(false);
    expect(chan.signals[1]!.aborted).toBe(false);

    // Ten seconds in, let the channel drain one segment: NOW segment 1's frames
    // are handed off and its deadline anchors, at t=10 s, not at t=0.
    await vi.advanceTimersByTimeAsync(10_000);
    chan.drainOne();
    await flush();

    // At t=30 s segment 0's deadline (armed at 0) fires; segment 1's (armed at
    // 10 s) has NOT: had they co-anchored, both would trip here.
    await vi.advanceTimersByTimeAsync(STEP_DEADLINE_MS - 10_000);
    await flush();
    expect(chan.signals[0]!.aborted).toBe(true);
    expect(chan.signals[1]!.aborted).toBe(false);

    // Segment 1 trips only at t=40 s: its own send + 30 s, exactly the anchor
    // the fix requires.
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(chan.signals[1]!.aborted).toBe(true);
  });

  test('the window caps the pipeline when the drain would allow more', async () => {
    const N = 60; // over the ceiling
    // Low-water mark far above the window: the drain never blocks first (the
    // bytes left the WebSocket buffer for the OS socket and the link, where
    // bufferedAmount cannot see them), so the window is the binding limit.
    const chan = throttledChannel(1000);
    const client = fakeClient({transferPut: chan.transferPut, tunnelDrain: chan.tunnelDrain});
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await flush();
    expect(chan.transferPut).toHaveBeenCalledTimes(WINDOW_MIN);
    expect(chan.buffered()).toBe(WINDOW_MIN);
    for (let guard = 0; guard < 300 && store.get('c1')!.state !== 'done'; guard++) {
      chan.flushOne();
      await flush();
      expect(chan.buffered()).toBeLessThanOrEqual(WINDOW_MAX);
    }
    expect(chan.transferPut).toHaveBeenCalledTimes(N);
    expect(store.get('c1')!.state).toBe('done');
  });

  // THE WINDOW FOLLOWS THE PATH (upload-priority round 2). Every chat line,
  // attach and page fetch rides the same ordered socket as the upload, so it
  // waits behind the upload bytes queued below the app; only the engine's PUT
  // answers bound them. A fixed two-segment window kept the chat fast but cost
  // up to half the throughput on a long path (two segments per round trip). The
  // window is now delay-based: it grows while the answers come back without
  // queueing delay and shrinks once they carry more than QUEUE_TARGET_MS.
  //
  // simPath: one bottleneck serving one segment per `segMs` in FIFO order, plus
  // `delayMs` of fixed latency (both ways of the wire and the engine's own
  // handling) before the answer. `wait` at each issue is how long a chat frame
  // sent at that moment would queue behind upload bytes at the bottleneck.
  function simPath(o: {segMs: number; delayMs: number}) {
    const path = {segMs: o.segMs, delayMs: o.delayMs, extra: new Map<number, number>()};
    let busyUntil = 0;
    let inFlight = 0;
    const issues: Array<{t: number; id: string; n: number; inFlight: number; wait: number}> = [];
    const acks: Array<{t: number; n: number}> = [];
    const transferPut = vi.fn((id: string, n: number) => {
      const now = Date.now();
      const start = Math.max(now, busyUntil);
      busyUntil = start + path.segMs;
      inFlight++;
      issues.push({t: now, id, n, inFlight, wait: start - now});
      const answerIn = busyUntil + path.delayMs + (path.extra.get(n) ?? 0) - now;
      return new Promise<{have: number[]}>((resolve) =>
        setTimeout(() => {
          inFlight--;
          acks.push({t: Date.now(), n});
          resolve({have: [n]});
        }, answerIn)
      );
    });
    return {path, transferPut, issues, acks};
  }
  async function runUntil(done: () => boolean, maxMs = 600_000): Promise<number> {
    const t0 = Date.now();
    while (!done() && Date.now() - t0 < maxMs) await vi.advanceTimersByTimeAsync(10);
    return Date.now() - t0;
  }
  const isDone = (k = 'c1') => store.get(k)?.state === 'done';

  test('a slow link (one segment takes longer than the target) stays on the floor: the chat waits behind at most one segment', async () => {
    const N = 30;
    const sim = simPath({segMs: 780, delayMs: 45}); // 0.6 MB/s wire, 466 KB sealed segment
    conn = plantConn('connected', fakeClient({transferPut: sim.transferPut}));
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    const took = await runUntil(() => isDone());
    expect(isDone()).toBe(true);
    const steady = sim.issues.slice(8);
    expect(Math.max(...steady.map((i) => i.inFlight))).toBeLessThanOrEqual(WINDOW_MIN);
    expect(Math.max(...steady.map((i) => i.wait))).toBeLessThanOrEqual(780);
    // and the link stays busy: within 10 % of N back-to-back segments
    expect(took).toBeLessThanOrEqual(N * 780 * 1.1);
  });

  test('a long fat path grows the window to its bandwidth-delay product: full speed, the chat still waits under target + one segment', async () => {
    const N = 80;
    const sim = simPath({segMs: 100, delayMs: 300}); // needs about 4 segments in flight to fill
    conn = plantConn('connected', fakeClient({transferPut: sim.transferPut}));
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    const took = await runUntil(() => isDone());
    expect(isDone()).toBe(true);
    // a fixed two-segment window needs N / 2 * 400 ms = 16 s here
    expect(took).toBeLessThanOrEqual((N * 100 + 400) / 0.9);
    expect(Math.max(...sim.issues.map((i) => i.inFlight))).toBeGreaterThanOrEqual(4);
    const steady = sim.issues.slice(20);
    expect(Math.max(...steady.map((i) => i.wait))).toBeLessThanOrEqual(QUEUE_TARGET_MS + 100);
  });

  test('the window shrinks back to the floor when the path slows down mid-transfer', async () => {
    const N = 70;
    const sim = simPath({segMs: 100, delayMs: 300});
    conn = plantConn('connected', fakeClient({transferPut: sim.transferPut}));
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await runUntil(() => sim.issues.length >= 30);
    expect(Math.max(...sim.issues.map((i) => i.inFlight))).toBeGreaterThanOrEqual(4);
    const changedAt = sim.issues.length;
    sim.path.segMs = 400; // the link got four times slower
    await runUntil(() => isDone());
    expect(isDone()).toBe(true);
    const late = sim.issues.slice(changedAt + 15);
    expect(late.length).toBeGreaterThan(5);
    expect(Math.max(...late.map((i) => i.inFlight))).toBeLessThanOrEqual(WINDOW_MIN);
    expect(Math.max(...late.map((i) => i.wait))).toBeLessThanOrEqual(400);
  });

  test('one slow engine answer does not collapse the window', async () => {
    const N = 160;
    const sim = simPath({segMs: 100, delayMs: 300});
    sim.path.extra.set(40, 3000); // the engine sat on one PUT for 3 s
    conn = plantConn('connected', fakeClient({transferPut: sim.transferPut}));
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await runUntil(() => sim.acks.some((a) => a.n === 40));
    const after = sim.issues.length;
    await runUntil(() => isDone());
    expect(isDone()).toBe(true);
    const next = sim.issues.slice(after);
    expect(next.length).toBeGreaterThan(5);
    expect(Math.max(...next.map((i) => i.inFlight))).toBeGreaterThanOrEqual(4);
  });

  test('a reconnect starts the next pipe from the floor window: the estimates are reset', async () => {
    const N = 80;
    const sim = simPath({segMs: 100, delayMs: 300});
    conn = plantConn('connected', fakeClient({transferPut: sim.transferPut}));
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    seed(row({size: nChunkSize(N)}));
    await runUntil(() => sim.issues.length >= 30);
    expect(Math.max(...sim.issues.map((i) => i.inFlight))).toBeGreaterThanOrEqual(4);
    sync.noteDown(KEY);
    await vi.advanceTimersByTimeAsync(5_000); // the dead pipe's PUTs are cut; the row parks
    expect(store.get('c1')!.state).toBe('queued');
    const before = sim.issues.length;
    const upAt = Date.now();
    sync.noteSealed(KEY);
    sync.noteHost(KEY);
    sync.noteSessions(KEY);
    await vi.advanceTimersByTimeAsync(50); // well inside one round trip: no answer yet
    const burst = sim.issues.slice(before).filter((i) => i.t - upAt < 50);
    expect(burst.length).toBe(WINDOW_MIN);
    await runUntil(() => isDone());
    expect(isDone()).toBe(true);
  });

  test('two uploads on one pipe share one window and alternate: neither starves, together they queue no more than one', async () => {
    const N = 30;
    const sim = simPath({segMs: 100, delayMs: 300});
    const client = fakeClient({
      transferBegin: vi.fn(async (b: {sha256: string}) => ({id: 'x-' + b.sha256, chunk: CHUNK, have: [] as number[]})),
      transferPut: sim.transferPut
    });
    conn = plantConn('connected', client);
    vi.mocked(clipVault.get).mockResolvedValue({blob: nChunkBlob(N)} as never);
    store.set('c1', row({key: 'c1', blobKey: 'c1', sha256: 'aa', size: nChunkSize(N)}));
    store.set('c2', row({key: 'c2', blobKey: 'c2', sha256: 'bb', size: nChunkSize(N)}));
    wake();
    const took = await runUntil(() => isDone('c1') && isDone('c2'));
    expect(isDone('c1') && isDone('c2')).toBe(true);
    // alternate: while both move, neither is ever more than 3 PUTs ahead
    let a = 0;
    let b = 0;
    for (const i of sim.issues) {
      if (i.id === 'x-aa') a++;
      else b++;
      if (a < N && b < N) expect(Math.abs(a - b)).toBeLessThanOrEqual(3);
    }
    // one window between them (per-transfer windows would double it)
    expect(Math.max(...sim.issues.map((i) => i.inFlight))).toBeLessThanOrEqual(
      Math.ceil((400 + QUEUE_TARGET_MS) / 100) + 2
    );
    // and the pair moves at the single-upload rate
    expect(took).toBeLessThanOrEqual((2 * N * 100 + 400) / 0.85);
  });
});

// THE BEGIN HASH IS READ SLICE BY SLICE. A 2 GiB attachment hashed with one
// whole-blob read and crypto.subtle.digest (one buffer in) held the whole file in
// the tab, twice over; on a phone that is the tab's memory. The blob here refuses
// a whole read outright, and every read the hash makes must be one slice of at
// most 4 MiB. The digest must still be the standard one the engine recomputes.
describe('transfer begin hash', () => {
  beforeEach(() => {
    store.clear();
    sessions.clear();
    conns.length = 0;
    __resetForTest();
  });

  test('enqueue hashes in slices of at most 4 MiB, never the whole blob, and matches sha256', async () => {
    const {createHash} = await import('node:crypto');
    const SLICE = 4 * 1024 * 1024;
    const arr = new Uint8Array(2 * SLICE + 12345);
    for (let i = 0; i < arr.length; i++) arr[i] = (i * 131 + 17) & 0xff;
    const blob = new Blob([arr], {type: 'video/quicktime'});
    const reads: number[] = [];
    (blob as unknown as {arrayBuffer: () => Promise<ArrayBuffer>}).arrayBuffer = async () => {
      throw new Error('the whole blob was read into memory at once');
    };
    const slice = blob.slice.bind(blob);
    (blob as unknown as {slice: Blob['slice']}).slice = (
      start?: number,
      end?: number,
      type?: string
    ) => {
      reads.push((end ?? blob.size) - (start ?? 0));
      return slice(start, end, type);
    };
    enqueue(blob, {key: 'big', sessionId: SID, kind: 'upload', name: 'IMG_0502.mov'});
    await enqueued('big');
    const r = store.get('big');
    expect(r, 'no row: the hash never finished').toBeDefined();
    expect(r!.sha256).toBe(createHash('sha256').update(arr).digest('hex'));
    expect(r!.size).toBe(arr.length);
    expect(reads.length).toBe(3);
    expect(Math.max(...reads)).toBeLessThanOrEqual(SLICE);
  });

  test('the incremental Sha256 equals node sha256 at every padding boundary, in any piece sizes', async () => {
    const {createHash} = await import('node:crypto');
    const {Sha256} = await import('../engine/transfers/sha256');
    for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, CHUNK + 100]) {
      const arr = new Uint8Array(n);
      for (let i = 0; i < n; i++) arr[i] = (i * 7 + 3) & 0xff;
      const want = createHash('sha256').update(arr).digest('hex');
      expect(new Sha256().update(arr).hex(), `n=${n}`).toBe(want);
      const h = new Sha256();
      for (let o = 0; o < n; o += 37) h.update(arr.subarray(o, Math.min(n, o + 37)));
      expect(h.hex(), `n=${n} in 37-byte pieces`).toBe(want);
    }
  });
});

// BIG FILES (2026-12-12). The owner's 1479528411-byte phone video spent 22 s
// copying into the vault and 57 s hashing under "sending 0%", then the engine
// refused it at begin (413, 1 GiB cap) and the bubble lost its cancel X and
// showed no reason: a refused upload that looked stuck. The cap is 2 GiB now;
// a file over it is refused before any copy or hash, and while a legal big
// file is being prepared its bubble says so and stays cancellable, with the
// cancel stopping the work.
describe('big files: the cap, the preparing phase, the cancel', () => {
  const GiB = 1024 * 1024 * 1024;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    store.clear();
    outboxFailed.length = 0;
    sessions.clear();
    conns.length = 0;
    __resetForTest();
    sync.__resetLiveForTest();
    vi.mocked(clipVault.park).mockImplementation(async () => 'k');
    plantSession();
  });
  afterEach(() => {
    vi.useRealTimers();
    sessions.clear();
  });

  function bubble(cid: string): CycEngineMessage {
    const m = {id: 'm-' + cid, role: 'user', kind: 'text', text: '', ts: 1, status: 'sending', cid,
      sendPct: 0, sendPrep: true} as CycEngineMessage;
    sessions.get(SID)!.messages.push(m);
    return m;
  }

  // A blob of any declared size whose reads are tiny and counted: a 2 GiB file
  // without 2 GiB of test memory. `onSlice` runs at each slice read.
  function sizedBlob(size: number, onSlice?: (n: number) => void): Blob & {reads: number} {
    const b = {size, type: 'video/mp4', reads: 0} as unknown as Blob & {reads: number};
    (b as unknown as {slice: Blob['slice']}).slice = () => {
      b.reads++;
      onSlice?.(b.reads);
      return readableBlob(new Uint8Array(16), '');
    };
    return b;
  }

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return {promise, resolve};
  }

  test('over 2 GiB is refused at enqueue: no vault copy, no hash, the row and the bubble failed with the sizes', async () => {
    const m = bubble('own-over');
    const blob = sizedBlob(2 * GiB + 1);
    enqueue(blob, {key: 'k-over', sessionId: SID, kind: 'upload', ownerCid: 'own-over', name: 'v.mp4'});
    expect(await enqueued('k-over')).toBe(true);
    expect(vi.mocked(clipVault.park)).not.toHaveBeenCalled();
    expect(blob.reads, 'not one slice was read for a hash').toBe(0);
    expect(store.get('k-over')).toMatchObject({state: 'gone', size: 2 * GiB + 1,
      refused: 'File too large: over the 2 GB limit'});
    expect(m).toMatchObject({status: 'failed', sendGone: true,
      failReason: 'File too large: over the 2 GB limit'});
    expect(m.sendPct).toBeUndefined();
    expect(m.sendPrep).toBeUndefined();
    expect(outboxFailed).toEqual(['own-over']);
  });

  test('exactly 2 GiB, and the 1479528411-byte video, are parked, hashed and queued', async () => {
    for (const [key, size] of [['k-2g', 2 * GiB], ['k-s20', 1479528411]] as const) {
      const blob = sizedBlob(size);
      enqueue(blob, {key, sessionId: SID, kind: 'upload', ownerCid: 'own-' + key, name: 'v.mp4'});
      await enqueued(key);
      expect(store.get(key)).toMatchObject({state: 'queued', size});
      expect(blob.reads).toBe(Math.ceil(size / (4 * 1024 * 1024)));
    }
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(2);
  });

  test('the refusal copy: sizes as the card prints them, "over" when the size rounds to the limit', async () => {
    const {tooLargeCopy, KIND_CAP} = await import('../engine/transfers/caps');
    expect(KIND_CAP.upload).toBe(2 * GiB);
    expect(KIND_CAP['user-audio']).toBe(300 * 1024 * 1024);
    expect(tooLargeCopy(1479528411, GiB)).toBe('File too large: 1.38 GB, limit 1 GB');
    expect(tooLargeCopy(2500000000, 2 * GiB)).toBe('File too large: 2.33 GB, limit 2 GB');
    expect(tooLargeCopy(2 * GiB + 1, 2 * GiB)).toBe('File too large: over the 2 GB limit');
  });

  test('preparing: the bubble says so while any file of it is parking or hashing, then shows progress', async () => {
    const m = bubble('own-prep');
    delete m.sendPrep;
    const parks = [deferred<string>(), deferred<string>()];
    let i = 0;
    vi.mocked(clipVault.park).mockImplementation(() => parks[i++].promise);
    enqueue(twoChunkBlob('video/mp4'), {key: 'k-p1', sessionId: SID, kind: 'upload', ownerCid: 'own-prep'});
    enqueue(twoChunkBlob('image/png'), {key: 'k-p2', sessionId: SID, kind: 'upload', ownerCid: 'own-prep'});
    expect(m.sendPrep).toBe(true);
    parks[0].resolve('k-p1');
    await enqueued('k-p1');
    expect(store.get('k-p1')?.state).toBe('queued');
    expect(m.sendPrep, 'one file is still being prepared').toBe(true);
    parks[1].resolve('k-p2');
    await enqueued('k-p2');
    expect(m.sendPrep).toBeUndefined();
    expect(m.sendPct).toBe(0);
  });

  test('a cancel while preparing stops the hash at the next slice, writes no row and releases the copy', async () => {
    const m = bubble('own-cx');
    const blob = sizedBlob(3 * 4 * 1024 * 1024, (n) => {
      if (n === 1) cancel('own-cx');
    });
    enqueue(blob, {key: 'k-cx', sessionId: SID, kind: 'upload', ownerCid: 'own-cx'});
    expect(await enqueued('k-cx')).toBe(false);
    expect(blob.reads, 'the hash stopped after the slice in hand').toBe(1);
    expect(store.has('k-cx')).toBe(false);
    expect(vi.mocked(clipVault.release)).toHaveBeenCalledWith(
      'k-cx',
      expect.any(String),
      expect.anything(),
      {byTransfer: true}
    );
    expect(m.sendPrep).toBeUndefined();
  });

  test('a sibling refused while a file is parking: that file is abandoned; one refused before: never parked', async () => {
    const m = bubble('own-sib');
    const park = deferred<string>();
    vi.mocked(clipVault.park).mockImplementationOnce(() => park.promise);
    enqueue(twoChunkBlob('video/mp4'), {key: 'k-ok', sessionId: SID, kind: 'upload', ownerCid: 'own-sib'});
    enqueue(sizedBlob(3 * GiB), {key: 'k-big', sessionId: SID, kind: 'upload', ownerCid: 'own-sib'});
    expect(m.status).toBe('failed');
    park.resolve('k-ok');
    expect(await enqueued('k-ok')).toBe(false);
    expect(store.has('k-ok')).toBe(false);

    enqueue(twoChunkBlob('video/mp4'), {key: 'k-late', sessionId: SID, kind: 'upload', ownerCid: 'own-sib'});
    await flush();
    expect(store.has('k-late')).toBe(false);
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(1);
  });

  // Fifty-three photos hashed at once held a 4 MiB slice each in the tab; one
  // file at a time, in the order sent, holds one.
  test('attachments are hashed one file at a time, in the order they were sent', async () => {
    bubble('own-turn');
    const open = deferred<void>();
    const held = {size: 3 * 4 * 1024 * 1024, type: 'image/jpeg', reads: 0} as unknown as Blob & {
      reads: number;
    };
    (held as unknown as {slice: Blob['slice']}).slice = () => {
      held.reads++;
      return {size: 16, arrayBuffer: () => open.promise.then(() => new Uint8Array(16).buffer)} as Blob;
    };
    const next = sizedBlob(3 * 4 * 1024 * 1024);
    enqueue(held, {key: 'k-t1', sessionId: SID, kind: 'upload', ownerCid: 'own-turn'});
    enqueue(next, {key: 'k-t2', sessionId: SID, kind: 'upload', ownerCid: 'own-turn'});
    await flush();
    expect(vi.mocked(clipVault.park)).toHaveBeenCalledTimes(2);
    expect(held.reads, 'the first file is being hashed').toBe(1);
    expect(next.reads, 'the second waits for the first hash').toBe(0);
    open.resolve();
    await enqueued('k-t1');
    await enqueued('k-t2');
    expect(store.get('k-t1')?.state).toBe('queued');
    expect(store.get('k-t2')?.state).toBe('queued');
    expect(held.reads).toBe(3);
    expect(next.reads).toBe(3);
    expect(rows.all().map((r) => r.key)).toEqual(['k-t1', 'k-t2']);
  });

  test('the vault refusing the copy fails the attachment with that reason, before any hash', async () => {
    const m = bubble('own-q');
    vi.mocked(clipVault.park).mockResolvedValueOnce(null);
    const blob = sizedBlob(5 * 1024 * 1024);
    enqueue(blob, {key: 'k-q', sessionId: SID, kind: 'upload', ownerCid: 'own-q'});
    expect(await enqueued('k-q')).toBe(false);
    expect(blob.reads).toBe(0);
    expect(store.get('k-q')).toMatchObject({state: 'gone', refused: 'Could not store the file on this device'});
    expect(m).toMatchObject({status: 'failed', sendGone: true, failReason: 'Could not store the file on this device'});
  });
});
