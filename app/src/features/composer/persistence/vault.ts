import type {CycReplyTo} from '../../../types';
import type {VoiceClip} from '../components/messageComposer';
import {cyclog} from '@/shared/logging';
import {COMPOSITIONS, INTENTS, transactionOn} from '@/shared/browser';
import {openNamespace} from '@/shared/blobStore';

const MAX_COMPOSITIONS = 8;
const MAX_BYTES = 80 * 1024 * 1024;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type StoredBlock =
  | {kind: 'reply'; reply: CycReplyTo}
  | {kind: 'quote'; text: string; title?: string; source?: CycReplyTo}
  | {kind: 'prompt'; text: string}
  | {kind: 'attach'; file: File; fromPage?: {label: string; page: string}; durationS?: number}
  | {kind: 'voice'; clip: VoiceClip; vaultKey: string; mime?: string};

type StoredComposition = {
  sessionId: string;
  blocks: StoredBlock[];

  bytes: number;

  ts: number;
};

let inTheBox: () => Set<string> = () => new Set();

export function holding(fn: () => Set<string>) {
  inTheBox = fn;
}

const store = openNamespace<StoredComposition>({
  tx: <T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>) =>
    transactionOn<T>(COMPOSITIONS, mode, run),
  keyPath: 'sessionId',
  maxBytes: MAX_BYTES,
  maxItems: MAX_COMPOSITIONS,
  maxAgeMs: MAX_AGE_MS,
  countNoun: 'composition',
  bytesOf: (r) => r.bytes,
  tsOf: (r) => r.ts,
  // Held compositions (the chat whose box is open) are evictable for bytes or
  // count but ordered LAST, and never aged out: user-typed content is lossless.
  heldPolicy: {held: () => inTheBox(), mode: 'last'},
  // The composition being saved is excluded from its own sweep.
  exceptKeyOf: (r) => r.sessionId,
  onEvict: (rec, cap, now) => {
    cyclog('composition.vault.evicted', {
      session: rec.sessionId,
      bytes: rec.bytes,
      blocks: rec.blocks.length,
      ageMs: now - rec.ts,
      cap,
      why:
        'the stored-composition store is over a cap and this is the oldest ' +
        "composition in it; what was in that chat's box is gone from this device now"
    });
  }
});

export async function list(): Promise<StoredComposition[]> {
  return store.getAll();
}

export function get(sessionId: string): Promise<StoredComposition | null> {
  return store.get(sessionId);
}

export async function save(
  sessionId: string,
  blocks: StoredBlock[]
): Promise<StoredComposition | null> {
  const previous = await get(sessionId);
  const bytes = blocks.reduce((n, b) => n + (b.kind === 'attach' ? b.file.size : 0), 0);
  try {
    const rec: StoredComposition = {sessionId, blocks, bytes, ts: Date.now()};
    const ok = await store.put(rec);
    if (ok === null) {
      cyclog('composition.vault.save-failed', {
        session: sessionId,
        bytes,
        blocks: blocks.map((b) => b.kind),
        why:
          'IndexedDB refused the write (quota, private mode, or a value it ' +
          'could not clone): this composition exists only in this page and a ' +
          'reload will lose it'
      });
      return previous;
    }
    cyclog('composition.vault.saved', {
      session: sessionId,
      bytes,
      blocks: blocks.map((b) => b.kind),
      why: "what is in this chat's box is on this device's disk now; a reload cannot lose it"
    });
    return previous;
  } catch (e) {
    cyclog('composition.vault.save-threw', {session: sessionId, err: e});
    return previous;
  }
}

// The composition row written as it is when its transaction runs, so that it
// agrees with every send transaction that writes this row too (vaultBridge
// sentAlongside): IndexedDB runs overlapping read-write transactions in the
// order they were created. `plan.lookups` runs as the transaction is created
// and names the intent rows (send ids) whose fate decides the row: sends whose
// own transaction was created before this one but has not been heard back
// from. Those rows are read inside this transaction, after those sends
// committed or aborted, and `plan.compute` gets the ids found on disk; it says
// the blocks (none: the row goes) or null (leave the row as it is). Computed
// before the awaits of a save, a write landed after a send's own transaction
// and put the sent photos back in the box: 50 sent, then 3 more, and a reload
// once both rows were on disk found all 53 as a draft
// (scratchpad/photo-batch/overlap). `plan.readsIntents` (decided now) puts the
// intents store in scope; the sweep that makes room evicts other rows only.
export type WritePlan = {
  readsIntents: boolean;
  lookups: () => string[];
  compute: (onDisk: Set<string>) => StoredBlock[] | null;
};

// Read the intent rows `ids` in transaction `tx`, then call `then` with the
// ids found, still inside the transaction.
export function afterIntentReads(
  tx: IDBTransaction,
  ids: string[],
  then: (onDisk: Set<string>) => void
): void {
  const found = new Set<string>();
  if (!ids.length) return then(found);
  let left = ids.length;
  for (const id of ids) {
    const r = tx.objectStore(INTENTS).get(id);
    r.addEventListener('success', () => {
      if (r.result !== undefined) found.add(id);
      if (--left === 0) then(found);
    });
  }
}

export async function writeAt(
  sessionId: string,
  plan: WritePlan,
  incomingBytes: number
): Promise<{previous: StoredComposition | null; wrote: StoredBlock[] | null; ok: boolean}> {
  await store.sweep(incomingBytes, sessionId);
  let previous: StoredComposition | null = null;
  let wrote: StoredBlock[] | null = null;
  let bytes = 0;
  const scope = plan.readsIntents ? [COMPOSITIONS, INTENTS] : [COMPOSITIONS];
  const done = await transactionOn<unknown>(scope, 'readwrite', (s, tx): IDBRequest<unknown> => {
    const read = s.get(sessionId);
    read.addEventListener('success', () => {
      previous = (read.result as StoredComposition | undefined) ?? null;
    });
    const ids = plan.lookups();
    afterIntentReads(tx, plan.readsIntents ? ids : [], (found) => {
      // without the intents store in scope a pending send cannot be looked
      // up; none can be pending then (readsIntents is set whenever a send
      // from this box is owed), and one would count as on disk
      if (!plan.readsIntents) for (const id of ids) found.add(id);
      wrote = plan.compute(found);
      if (wrote === null) return;
      bytes = wrote.reduce((n, b) => n + (b.kind === 'attach' ? b.file.size : 0), 0);
      if (!wrote.length) s.delete(sessionId);
      else s.put({sessionId, blocks: wrote, bytes, ts: Date.now()} satisfies StoredComposition);
    });
    return read as IDBRequest<unknown>;
  }).catch((e: unknown): null => {
    cyclog('composition.vault.save-threw', {session: sessionId, err: e});
    return null;
  });
  const ok = done !== null;
  const written = wrote as StoredBlock[] | null;
  if (written === null) return {previous, wrote: null, ok};
  if (!ok) {
    cyclog('composition.vault.save-failed', {
      session: sessionId,
      bytes,
      blocks: written.map((b) => b.kind),
      why:
        'IndexedDB refused the write (quota, private mode, or a value it ' +
        'could not clone): this composition exists only in this page and a ' +
        'reload will lose it'
    });
  } else if (written.length) {
    cyclog('composition.vault.saved', {
      session: sessionId,
      bytes,
      blocks: written.map((b) => b.kind),
      why: "what is in this chat's box is on this device's disk now; a reload cannot lose it"
    });
  } else if (previous) {
    cyclog('composition.vault.dropped', {
      session: sessionId,
      why: 'the box for this chat is empty now'
    });
  }
  return {previous, wrote: written, ok};
}

export async function drop(sessionId: string, why: string) {
  await store.del(sessionId);
  cyclog('composition.vault.dropped', {session: sessionId, why});
}

export async function stats(): Promise<{compositions: number; bytes: number}> {
  const s = await store.stats();
  return {compositions: s.items, bytes: s.bytes};
}
