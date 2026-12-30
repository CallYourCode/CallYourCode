import type {CycReplyTo} from '../types';
import {cyclog} from '@/shared/logging';
import {CLIPS, transactionOn} from '@/shared/browser';
import {openNamespace} from '@/shared/blobStore';

const MAX_BYTES = 120 * 1024 * 1024;
const MAX_CLIPS = 40;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type ParkedClip = {
  key: string;
  cid?: string;
  sessionId: string;
  blob: Blob;
  mime: string;
  bytes: number;
  durationS?: number;
  replyTo?: CycReplyTo;

  ts: number;

  tries: number;

  sent?: boolean;

  restored?: number;

  // The bytes of a file attachment riding the transfer queue (not a recording):
  // the composer's recovery sweep leaves these alone.
  attachment?: boolean;

  // Parked BY the transfer worker (a voice note or an attachment in flight).
  // Never a composer recording: the recovery sweep after a reload must not put
  // these back in the composer, whatever their kind; the transfer resumes them.
  transfer?: boolean;
};

export type HolderKind = 'composer' | 'transfer';

// Every source of "do not evict this key yet": the composer's staged clips and
// the resumable-transfer worker's in-flight rows both register here, and the
// sweeper spares a key any of them still holds. Additive so the two are unioned
// rather than one overwriting the other. The kind matters for release(): a key
// a transfer holds is the transfer's to release, nobody else's.
const holders = new Map<() => Set<string>, HolderKind>();
const heldBy = (kind?: HolderKind): Set<string> => {
  const all = new Set<string>();
  for (const [fn, k] of holders) {
    if (kind && k !== kind) continue;
    for (const key of fn()) all.add(key);
  }
  return all;
};
const inTheBox = (): Set<string> => heldBy();

export function holding(fn: () => Set<string>, kind: HolderKind = 'composer'): () => void {
  holders.set(fn, kind);
  return () => holders.delete(fn);
}

/* The caps evict the OLDEST unheld clip first and never a held one: a key the
 * composer or the transfer worker still holds is a recording or a file that is
 * not on the engine yet, and evicting it is losing the user's bytes. When the
 * unheld clips alone cannot bring the store under a cap, the store stays over
 * it (logged clip.vault.over-cap-held) rather than eating a held key. */
const store = openNamespace<ParkedClip>({
  tx: <T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>) =>
    transactionOn<T>(CLIPS, mode, run),
  keyPath: 'key',
  maxBytes: MAX_BYTES,
  maxItems: MAX_CLIPS,
  maxAgeMs: MAX_AGE_MS,
  countNoun: 'clip',
  bytesOf: (r) => r.bytes,
  tsOf: (r) => r.ts,
  heldPolicy: {held: inTheBox, mode: 'skip'},
  onEvict: (rec, cap, now) => {
    cyclog('clip.vault.evicted', {
      cid: rec.cid,
      key: rec.key,
      session: rec.sessionId,
      bytes: rec.bytes,
      ageMs: now - rec.ts,
      tries: rec.tries,
      cap,
      why:
        'the parked-clip store is over a cap and this is the oldest clip in it; ' +
        'the recording is gone from this device now'
    });
  },
  onOverCapHeld: ({total, count, held}) => {
    cyclog('clip.vault.over-cap-held', {
      bytes: total,
      clips: count,
      maxBytes: MAX_BYTES,
      maxClips: MAX_CLIPS,
      held: held.length,
      heldBytes: held.reduce((n, r) => n + r.bytes, 0),
      why:
        'the store is over a cap and every clip left in it is held (in the composer ' +
        'or in a transfer still in flight); none is evicted, the store stays over'
    });
  }
});

export async function list(): Promise<ParkedClip[]> {
  return store.getAll();
}

/* The vault's writes (parks and releases) go to disk in order, one IndexedDB
 * transaction at a time, and each transaction carries every write that was
 * asked for while the one before it ran, up to GROUP_BYTES of parked bytes (a
 * bigger file goes alone). WebKit runs a database's read-write transactions
 * one at a time in the order they were created, and each costs a round trip
 * through the page's main thread besides its bytes: one transaction per file
 * of a 53-photo send queued every later write of the page (the composition row
 * a Cancel or a newly picked photo writes, the send's intent row) behind all
 * fifty-three, seconds on a phone, and a reload in that time brought back
 * cancelled photos and lost new ones (scratchpad/photo-batch/final/
 * durability-1-repro). Here a write made meanwhile waits for at most the one
 * group in flight, and a batch of photos is parked in a few transactions, not
 * one per file. A park whose `signal` is aborted before its group is made is
 * left out (false: nothing was copied); a group whose every park is aborted
 * while it is written is aborted with them, so what is queued behind it goes
 * next. */
const GROUP_BYTES = 8 * 1024 * 1024;
type ParkOp = {put: ParkedClip; signal?: AbortSignal; done: (r: string | null | false) => void};
type DelOp = {del: string; done: () => void};
type Op = ParkOp | DelOp;
type Group = {ops: Op[]; tx: IDBTransaction | null};
const queue: Op[] = [];
let group: Group | null = null;

const letGo = (op: Op): boolean => 'put' in op && !!op.signal?.aborted;

function nextGroup(): void {
  if (group || !queue.length) return;
  const ops: Op[] = [];
  let bytes = 0;
  while (queue.length) {
    const op = queue[0];
    if (letGo(op)) {
      queue.shift();
      (op as ParkOp).done(false);
      continue;
    }
    const b = 'put' in op ? op.put.bytes : 0;
    if (ops.length && bytes + b > GROUP_BYTES) break;
    queue.shift();
    ops.push(op);
    bytes += b;
  }
  if (!ops.length) return;
  const g: Group = (group = {ops, tx: null});
  void writeGroup(g, bytes).finally(() => {
    group = null;
    nextGroup();
  });
}

async function writeGroup(g: Group, bytes: number): Promise<void> {
  let ok = false;
  try {
    // the room a park makes, once for the whole group
    if (bytes) await store.sweep(bytes);
    const live = g.ops.filter((op) => !letGo(op));
    if (live.length) {
      ok =
        (await store.tx<unknown>('readwrite', (s) => {
          g.tx = s.transaction ?? null;
          let last!: IDBRequest;
          for (const op of live) last = 'put' in op ? s.put(op.put) : s.delete(op.del);
          return last;
        })) !== null;
    }
  } catch (e) {
    cyclog('clip.vault.park-threw', {writes: g.ops.length, err: e});
  }
  for (const op of g.ops) {
    if ('del' in op) op.done();
    else if (letGo(op) && !ok) op.done(false);
    else op.done(ok ? op.put.key : null);
  }
}

// A park let go while its group is written: the group goes too once every
// park in it is let go.
function abortIfAllLetGo(): void {
  const g = group;
  if (!g?.tx || !g.ops.every(letGo)) return;
  try {
    g.tx.abort();
  } catch {
    // it finished already
  }
}

// The key once the clip is on disk; null when IndexedDB refused it; false when
// its `signal` was aborted first (nothing was copied).
export async function park(
  rec: Omit<ParkedClip, 'bytes' | 'tries'> & {tries?: number},
  opts: {signal?: AbortSignal} = {}
): Promise<string | null | false> {
  try {
    const full: ParkedClip = {...rec, bytes: rec.blob.size, tries: rec.tries ?? 0};
    opts.signal?.addEventListener('abort', abortIfAllLetGo, {once: true});
    const ok = await new Promise<string | null | false>((done) => {
      queue.push({put: full, signal: opts.signal, done});
      nextGroup();
    });
    if (ok === false) return false;
    if (ok === null) {
      cyclog('clip.vault.park-failed', {
        cid: rec.cid,
        key: rec.key,
        bytes: rec.blob.size,
        session: rec.sessionId,
        why:
          'IndexedDB refused the write (quota, private mode, or no store): the ' +
          'recording exists only in this page and a reload will lose it'
      });
      return null;
    }
    cyclog('clip.vault.parked', {
      cid: rec.cid,
      key: rec.key,
      bytes: rec.blob.size,
      session: rec.sessionId,
      durationS: rec.durationS,
      why: "the recording is on this device's disk now; a reload cannot lose it"
    });
    return rec.key;
  } catch (e) {
    cyclog('clip.vault.park-threw', {cid: rec.cid, key: rec.key, err: e});
    return null;
  }
}

export async function get(key: string): Promise<ParkedClip | undefined> {
  const rec = await store.get(key);
  return rec ?? undefined;
}

/* Delete a parked clip. A key an in-flight transfer holds is refused unless the
 * caller IS the transfer worker (opts.byTransfer): the bytes are the only copy
 * of a recording still on its way to the engine, and the composer dropping a
 * voice block, or a settlement racing the worker, must not take them out from
 * under the transfer. The worker releases them itself when the row settles. */
export async function release(
  key: string,
  why: string,
  fields: Record<string, unknown> = {},
  opts: {byTransfer?: boolean} = {}
): Promise<boolean> {
  if (!opts.byTransfer && heldBy('transfer').has(key)) {
    cyclog('clip.vault.release-refused', {
      key,
      ...fields,
      why:
        'a transfer in flight holds this key; only the transfer worker releases it ' +
        `(caller wanted: ${why})`
    });
    return false;
  }
  await new Promise<void>((done) => {
    queue.push({del: key, done});
    nextGroup();
  });
  cyclog('clip.vault.released', {key, ...fields, why});
  return true;
}

export async function update(key: string, patch: Partial<ParkedClip>) {
  const rec = await store.get(key);
  if (!rec) return;
  await store.put({...rec, ...patch}, {sweep: false});
}

export async function stats(): Promise<{clips: number; bytes: number}> {
  const s = await store.stats();
  return {clips: s.items, bytes: s.bytes};
}
