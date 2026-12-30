import type {ComposerBlock, VoiceClip} from '../components/messageComposer';
import type {StoredBlock} from './vault';
import * as composerVault from './vault';
import * as clipVault from '../../../audio/clipVault';
import {cyclog} from '@/shared/logging';
import {CLIPS, COMPOSITIONS} from '@/shared/browser';
import type {Alongside} from '../../../engine/store';
import {vaultHolds} from '../../../sessionState';

interface ComposerBoxHandle {
  getBlocks(): ComposerBlock[];
  setBlocks(blocks: ComposerBlock[]): void;
  getDraft(): string;
  setDraft(text: string): void;
}

export function createComposerVaultBridge(deps: {box(): ComposerBoxHandle}) {
  const {box} = deps;

  const vaultKeyOf = new WeakMap<File, string>();

  const DRAFTS_KEY = 'cyc-drafts';
  type PersistedDraft = {text: string; revision: number};
  type Drafts = Record<string, PersistedDraft>;
  // null is distinct from an empty store. A caller that must remove a draft
  // cannot safely do so after a failed read.
  const tryReadDrafts = (): Drafts | null => {
    try {
      const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}') as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      return Object.fromEntries(
        Object.entries(raw).flatMap(([id, value]) => {
          if (typeof value === 'string') return [[id, {text: value, revision: 0}]];
          if (
            value &&
            typeof value === 'object' &&
            typeof (value as PersistedDraft).text === 'string' &&
            Number.isSafeInteger((value as PersistedDraft).revision) &&
            (value as PersistedDraft).revision >= 0
          )
            return [[id, value as PersistedDraft]];
          return [];
        })
      );
    } catch {
      return null;
    }
  };
  const readDrafts = (): Drafts => tryReadDrafts() ?? {};
  const drafts = readDrafts();
  let draftOwner: string | null = null;

  const MAX_DRAFTS = 60;
  const writeDrafts = (next: Drafts): boolean => {
    const keys = Object.keys(next);
    if (keys.length > MAX_DRAFTS) {
      for (const k of keys.slice(0, keys.length - MAX_DRAFTS)) delete next[k];
    }
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(next));
      return true;
    } catch {
      return false;
    }
  };

  // Every shared-draft read/modify/write uses this lock. The synchronous path
  // is for browsers without Web Locks; its operation re-reads immediately
  // before writing so it does not delete from a stale snapshot.
  const withDraftLock = (work: () => void) => {
    const locks = navigator.locks;
    if (!locks) {
      work();
      return;
    }
    void locks.request(DRAFTS_KEY, work).catch(() => work());
  };

  const stagedFor = new Map<string, ComposerBlock[]>();
  const MAX_STAGED = 8;

  /* Compositions with changes NOT yet settled in the vault. Only these hold a
   * reload: a block restored from the vault, or already written through
   * writeComposition, survives a reload by definition (the vault's own save
   * log says so). The old anyBlocksHeld counted every staged block, so one
   * fossil restored draft for a dead session held the update reload forever
   * (fkfm3, 2026-09-06, named live by reload.deferred unsent=true). */
  const unsettled = new Set<string>();

  /* Sends from a box that the intent queue holds but whose intent row is not on
   * disk yet (an attachment send waits for every file to be parked: seconds for
   * a big batch). Until it is, the composition row keeps that send's blocks
   * next to whatever is in the box now, so a tab killed in between finds them
   * in the box after a reload; the send is not on disk to resume.
   * Each send ends exactly once, and the row then mirrors what is left:
   * - committing: its intent transaction exists (sentAlongside.run ran) and
   *   has not been heard back from. Any composition row written by a
   *   transaction created after it runs after it (IndexedDB runs overlapping
   *   read-write transactions in creation order), so that transaction reads
   *   the send's intent row and keeps the send's blocks only if the row is not
   *   on disk (the send's transaction aborted). Rows computed before their
   *   write landed after the send's own transaction: the sent photos back in
   *   the box with the send on disk too (50 then 3; scratchpad/photo-batch/
   *   overlap);
   * - landed: its intent row is on disk; its own transaction wrote the row
   *   without its blocks, so it is a resumable send now;
   * - dropped: it will never be written (cancelled while parking, its row
   *   removed or refused before the write); its blocks leave the row;
   * - aborted: the transaction that carried its row failed, so nothing it
   *   wrote is on disk; its blocks are owed again (every row written since
   *   kept them, having found no intent row), and stay (the send lives in this
   *   page's memory only) until the engine takes the send (dropDraft).
   * A counter that only the landing transaction decremented stayed above zero
   * after a cancel, so a cancelled batch (53 of 53) and photos later removed by
   * hand came back after a reload (scratchpad/photo-batch/handoff, verifier). */
  type OwedSend = {
    id: string;
    // the send's intent id, from its claim
    cid?: string;
    blocks: ComposerBlock[];
    state: 'made' | 'owed' | 'committing' | 'aborted' | 'landed' | 'dropped';
  };
  const owed: OwedSend[] = [];
  // Recording keys whose park is still in flight: not named by a row yet.
  const parking = new Set<string>();
  const owedBlocksOf = (id: string, except?: OwedSend): ComposerBlock[] =>
    owed.filter((t) => t.id === id && t !== except).flatMap((t) => t.blocks);

  const saveDraft = () => {
    if (!draftOwner) return;

    const owner = draftOwner;
    const held = box().getBlocks();
    stagedFor.delete(owner);
    if (held.length) stagedFor.set(owner, held);
    while (stagedFor.size > MAX_STAGED) stagedFor.delete(stagedFor.keys().next().value as string);

    textToSave.set(owner, box().getDraft());
    if (textSaveAsked) return;
    textSaveAsked = true;
    withDraftLock(() => {
      textSaveAsked = false;
      const asked = [...textToSave];
      textToSave.clear();
      const current = tryReadDrafts();
      if (!current) return;
      for (const [owner, text] of asked) saveText(current, owner, text);
    });
  };
  /* Text saves asked while one waits for the draft lock are that one save:
   * when its turn comes it writes each chat's text as the box last held it.
   * One lock request per keystroke queued them all, each waiting for a turn of
   * the page's main thread; while a send's photos were being prepared those
   * turns came 100-200 ms apart, and a reload 300 ms after typing found the
   * last words missing (27 asked, 18 granted;
   * scratchpad/photo-batch/final/durability-2-diagnose). */
  const textToSave = new Map<string, string>();
  let textSaveAsked = false;
  const saveText = (current: Drafts, owner: string, text: string) => {
    const previous = current[owner];
    // a write that fails leaves this chat's entry as it was for the next one
    const undo = () => {
      if (previous) current[owner] = previous;
      else delete current[owner];
    };
    if (text === (previous?.text ?? '')) {
      if (previous) drafts[owner] = previous;
      else delete drafts[owner];
      return;
    }
    if (text) {
      // Resetting to zero at the safe-integer edge keeps every persisted
      // revision readable. Identity also includes text, so this reset never
      // makes an earlier dispatched draft equal to the new one.
      const revision =
        previous && previous.revision === Number.MAX_SAFE_INTEGER
          ? 0
          : (previous?.revision ?? -1) + 1;
      const saved = {text, revision};
      current[owner] = saved;
      if (!writeDrafts(current)) return undo();
      drafts[owner] = saved;
    } else {
      delete current[owner];
      if (!writeDrafts(current)) return undo();
      delete drafts[owner];
    }
  };

  const loadDraft = (id: string | null) => {
    draftOwner = id;
    const current = id ? readDrafts()[id] : undefined;
    if (id) {
      if (current) drafts[id] = current;
      else delete drafts[id];
    }
    box().setDraft(current?.text ?? '');
    box().setBlocks(id ? (stagedFor.get(id) ?? []) : []);
  };

  const clipCid = new WeakMap<File, string>();

  const RETRY_MS = [500, 2_000, 8_000, 30_000, 120_000, 300_000];
  const retried = new Map<string, number>();
  const retryComposition = (sessionId: string, key: string) => {
    const n = retried.get(sessionId) ?? 0;
    if (n >= RETRY_MS.length) {
      cyclog('clip.vault.retry-exhausted', {
        session: sessionId,
        key,
        attempts: n,
        why:
          'the vault refused this recording on every attempt over five minutes; it ' +
          "is in the box and in this page's memory only, and a reload will lose it"
      });
      return;
    }
    retried.set(sessionId, n + 1);
    cyclog('clip.vault.retry', {
      session: sessionId,
      key,
      attempt: n + 1,
      inMs: RETRY_MS[n],
      why:
        'the vault refused this recording, so the composition write is asked again: ' +
        'a store that is unavailable now (a blocked upgrade, a frozen tab) is often ' +
        'available in a moment'
    });
    window.setTimeout(() => {
      void persistComposition(sessionId);
    }, RETRY_MS[n]);
  };

  const vaultKeyFor = async (
    file: File,
    sessionId: string,
    clip: VoiceClip
  ): Promise<string | null> => {
    const had = vaultKeyOf.get(file);
    if (had) return had;
    const key = clipCid.get(file) ?? crypto.randomUUID?.() ?? `k${Date.now()}-${Math.random()}`;

    vaultKeyOf.set(file, key);
    parking.add(key);
    vaultHolds.writing++;
    const ok = await clipVault
      .park({
        key,
        cid: clipCid.get(file),
        sessionId,
        blob: file,
        mime: file.type || 'audio/webm',
        durationS: clip.durationS,
        ts: Date.now()
      })
      .finally(() => {
        vaultHolds.writing--;
        parking.delete(key);
      });
    if (ok) {
      retried.delete(sessionId);
      return key;
    }

    vaultKeyOf.delete(file);
    retryComposition(sessionId, key);
    return null;
  };

  const storable = async (sessionId: string, blocks: ComposerBlock[]): Promise<StoredBlock[]> => {
    const out: StoredBlock[] = [];
    for (const b of blocks) {
      if (b.kind === 'reply' || b.kind === 'quote' || b.kind === 'prompt') {
        out.push(b);
        continue;
      }
      if (b.kind === 'attach') {
        out.push({
          kind: 'attach',
          file: b.staged.file,
          ...(b.staged.fromPage ? {fromPage: b.staged.fromPage} : {}),
          ...(b.staged.durationS ? {durationS: b.staged.durationS} : {})
        });
        continue;
      }
      const file = b.staged?.file;
      if (!file) {
        continue;
      }
      const key = await vaultKeyFor(file, sessionId, b.clip);
      if (!key) continue;

      out.push({kind: 'voice', clip: {...b.clip, blob: null}, vaultKey: key, mime: file.type});
    }
    return out;
  };

  const blocksOf = (id: string): ComposerBlock[] =>
    id === draftOwner ? box().getBlocks() : (stagedFor.get(id) ?? []);

  // Blocks of sends whose intent transaction exists (committing) or landed:
  // never in a composition row computed from then on (a text send's box still
  // holds its blocks while its row lands, and clears only after). An aborted
  // send's blocks come back out of here; put back in a box, a block is the
  // box's again (putBlocksBack).
  const sentBlocks = new WeakSet<ComposerBlock>();

  // What the composition row holds: blocks of sends from this box not on disk,
  // then the box (a block in both counts once), minus what was sent. A
  // committing send counts as not on disk only when `absent` says its intent
  // row was not found ('all': every committing send counts, the most a row
  // can need; used to park recordings and size the write, never to write).
  const heldFor = (
    id: string,
    except?: OwedSend,
    absent?: Set<string> | 'all'
  ): ComposerBlock[] => {
    const isAbsent = (t: OwedSend) =>
      absent === 'all' || (!!absent && !!t.cid && absent.has(t.cid));
    const live = owed.filter(
      (t) =>
        t.id === id &&
        t !== except &&
        t.state !== 'dropped' &&
        (t.state !== 'committing' || isAbsent(t))
    );
    const revived = new Set(live.filter((t) => t.state === 'committing').flatMap((t) => t.blocks));
    return [...new Set([...live.flatMap((t) => t.blocks), ...blocksOf(id)])].filter(
      (b) => (revived.has(b) || !sentBlocks.has(b)) && !except?.blocks.includes(b)
    );
  };
  // The intent ids a row written now has to look up: sends from this box whose
  // own transaction exists and has not been heard back from.
  const committingCids = (id: string, except?: OwedSend): string[] =>
    owed.flatMap((t) =>
      t.id === id && t !== except && t.state === 'committing' && t.cid ? [t.cid] : []
    );

  clipVault.holding(() => {
    const keys = new Set<string>();
    const ids = new Set(stagedFor.keys());
    if (draftOwner) ids.add(draftOwner);
    for (const t of owed) ids.add(t.id);
    for (const id of ids) {
      for (const b of heldFor(id, undefined, 'all')) {
        if (b.kind !== 'voice') continue;
        const file = b.staged?.file;
        const key = file && vaultKeyOf.get(file);
        if (key) keys.add(key);
      }
    }
    return keys;
  });

  composerVault.holding(() => {
    const ids = new Set(stagedFor.keys());
    if (draftOwner) ids.add(draftOwner);

    for (const t of owed) ids.add(t.id);
    return new Set([...ids].filter((id) => heldFor(id, undefined, 'all').length > 0));
  });

  // The blocks this page last wrote to each composition row (cleared before
  // every other write to it, and by a send's own transaction).
  const onDisk = new Map<string, StoredBlock[]>();
  const sameBlock = (a: StoredBlock, b: StoredBlock): boolean => {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'attach' && b.kind === 'attach')
      return (
        a.file === b.file &&
        a.durationS === b.durationS &&
        JSON.stringify(a.fromPage) === JSON.stringify(b.fromPage)
      );
    return JSON.stringify(a) === JSON.stringify(b);
  };
  const sameStored = (a: StoredBlock[] | undefined, b: StoredBlock[]): boolean =>
    !!a && a.length === b.length && a.every((x, i) => sameBlock(x, b[i]));

  // Writes to each composition row, counted as their transactions are created
  // (this page's writes and its sends' own): `onDisk` is only believed when no
  // other write was created after the one that set it.
  const rowWrites = new Map<string, number>();
  const bumpRow = (id: string) => {
    const n = (rowWrites.get(id) ?? 0) + 1;
    rowWrites.set(id, n);
    return n;
  };

  const writeComposition = async (sessionId: string): Promise<void> => {
    // Recordings are parked first (their keys); which blocks the row holds is
    // decided only as its transaction is created (composerVault.writeAt), so
    // a send whose transaction was created before is already out of it.
    const pre = heldFor(sessionId, undefined, 'all');
    await storable(sessionId, pre);
    let held: ComposerBlock[] = [];
    let mine = 0;
    const {previous, wrote, ok} = await composerVault.writeAt(
      sessionId,
      {
        readsIntents: owedBlocksOf(sessionId).length > 0,
        lookups: () => committingCids(sessionId),
        compute: (onDiskCids) => {
          held = heldFor(
            sessionId,
            undefined,
            new Set(committingCids(sessionId).filter((c) => !onDiskCids.has(c)))
          );
          const stored = storedNow(held);
          // The blocks of a send not on disk yet are in `held`: an empty box at
          // the send's clear does not drop them (dropped there, a reload 1 s
          // after Send of 53 lost 22). A row that already holds exactly this
          // while a send is owed is not written again: rewritten, every Send
          // copied the whole batch into the vault once more while its files
          // were being parked.
          if (owedBlocksOf(sessionId).length && sameStored(onDisk.get(sessionId), stored))
            return null;
          onDisk.delete(sessionId);
          mine = bumpRow(sessionId);
          return stored;
        }
      },
      pre.reduce((n, b) => n + (b.kind === 'attach' ? b.staged.file.size : 0), 0)
    );
    if (wrote === null) {
      if (ok) unsettled.delete(sessionId);
      return;
    }
    if (ok && wrote.length && rowWrites.get(sessionId) === mine) onDisk.set(sessionId, wrote);
    /* Complete = every voice block made it into the row (a clip the vault
     * refused is excluded by storable and retried; until it lands, this
     * composition is genuinely at risk across a reload and stays unsettled). */
    const voiceHeld = held.filter((b) => b.kind === 'voice' && b.staged?.file).length;
    const voiceStored = wrote.filter((b) => b.kind === 'voice').length;
    if (ok && voiceStored >= voiceHeld) unsettled.delete(sessionId);
    if (!ok || !previous) return;
    const keeping = new Set(
      wrote.filter((b) => b.kind === 'voice').map((b) => (b as {vaultKey: string}).vaultKey)
    );
    for (const b of previous.blocks) {
      if (b.kind !== 'voice' || keeping.has(b.vaultKey)) continue;

      void clipVault.release(
        b.vaultKey,
        'this recording is no longer part of the composition it was parked for',
        {session: sessionId}
      );
    }
  };

  const MIN_WRITE_GAP_MS = 300;
  const writing = new Map<string, {again: boolean}>();
  const persistComposition = async (sessionId: string) => {
    unsettled.add(sessionId); // a persist request means something changed
    const running = writing.get(sessionId);
    if (running) {
      running.again = true;
      return;
    }
    const mine = {again: false};
    writing.set(sessionId, mine);
    try {
      do {
        mine.again = false;
        await writeComposition(sessionId);
        if (mine.again) await new Promise((r) => setTimeout(r, MIN_WRITE_GAP_MS));
      } while (mine.again);
    } finally {
      writing.delete(sessionId);
    }
  };

  const putBlocksBack = (sessionId: string, add: ComposerBlock[]) => {
    if (!add.length) return;
    for (const b of add) sentBlocks.delete(b);

    if (draftOwner === sessionId) saveDraft();
    const held = [...(stagedFor.get(sessionId) ?? []), ...add];

    stagedFor.delete(sessionId);
    stagedFor.set(sessionId, held);
    while (stagedFor.size > MAX_STAGED) stagedFor.delete(stagedFor.keys().next().value as string);
    if (draftOwner === sessionId) loadDraft(sessionId);

    void persistComposition(sessionId);
  };

  const restoreVoiceBlock = (sessionId: string, file: File, clip: VoiceClip) =>
    putBlocksBack(sessionId, [
      {
        kind: 'voice',
        clip,
        staged: {
          file,
          upload: null,
          progress: 0,
          done: false,
          error: null,
          durationS: clip.durationS
        }
      }
    ]);

  const sentChannel = 'BroadcastChannel' in window ? new BroadcastChannel('cyc-box-sent') : null;
  type DraftIdentity = {text: string; version: number};
  const sameDraft = (draft: PersistedDraft | undefined, sent: DraftIdentity) =>
    draft?.text === sent.text && draft.revision === sent.version;

  const forgetSentElsewhere = (id: string, sent: DraftIdentity) => {
    const local = drafts[id];
    const text = id === draftOwner ? box().getDraft() : (local?.text ?? '');
    const current = readDrafts();
    if (
      text !== sent.text ||
      !sameDraft(local, sent) ||
      (current[id] && !sameDraft(current[id], sent))
    )
      return;

    const blocks = blocksOf(id).length;
    const chars = text.length;
    if (!blocks && !chars) return;

    if (current[id]) {
      delete current[id];
      writeDrafts(current);
    }
    delete drafts[id];
    stagedFor.delete(id);
    unsettled.delete(id); // the other tab's send owns this composition now
    if (draftOwner === id) {
      box().setBlocks([]);
      box().setDraft('');
    }
    cyclog('composition.sent-in-another-tab', {
      session: id,
      blocks,
      chars,
      open: draftOwner === id,
      why:
        "another tab sent this chat's box, so this tab drops its copy: the next " +
        'write here would otherwise put a message already in the transcript back on disk'
    });
  };
  sentChannel?.addEventListener('message', (e: MessageEvent) => {
    const said = e.data as {sent?: unknown; draft?: unknown} | null;
    if (
      said &&
      typeof said.sent === 'string' &&
      said.draft &&
      typeof said.draft === 'object' &&
      typeof (said.draft as DraftIdentity).text === 'string' &&
      Number.isSafeInteger((said.draft as DraftIdentity).version)
    )
      forgetSentElsewhere(said.sent, said.draft as DraftIdentity);
  });

  // A send from the box ended without (or after) its row landing: the
  // composition row is written again to mirror what is still owed and the box.
  const endOwed = (t: OwedSend, state: 'landed' | 'dropped') => {
    const at = owed.indexOf(t);
    if (at >= 0) owed.splice(at, 1);
    t.state = state;
    void persistComposition(t.id);
  };

  // The row as a send's own transaction leaves it: every other owed send's
  // blocks and the box, minus this send's. Synchronous (it runs inside the
  // transaction): a recording not parked yet is left to the write that follows
  // the landing.
  const storedNow = (blocks: ComposerBlock[]): StoredBlock[] =>
    blocks.flatMap((b): StoredBlock[] => {
      if (b.kind === 'reply' || b.kind === 'quote' || b.kind === 'prompt') return [b];
      if (b.kind === 'attach') {
        return [
          {
            kind: 'attach',
            file: b.staged.file,
            ...(b.staged.fromPage ? {fromPage: b.staged.fromPage} : {}),
            ...(b.staged.durationS ? {durationS: b.staged.durationS} : {})
          }
        ];
      }
      const file = b.staged?.file;
      const key = file && vaultKeyOf.get(file);
      // a recording still being parked is left to the write after its park
      if (!file || !key || parking.has(key)) return [];
      return [{kind: 'voice', clip: {...b.clip, blob: null}, vaultKey: key, mime: file.type}];
    });

  // What a send from this chat's box supersedes on disk: its blocks in the
  // composition row and the composer's parked copies of its recordings. They
  // go in the send's own transaction, as its intent row lands: a tab killed at
  // any point holds the message either in the box or as an intent, never as
  // both and never neither. The intent queue reports how the send ends
  // (claim, landed, aborted, dropped; intents.ts).
  const sentAlongside = (id: string): Alongside => {
    const t: OwedSend = {id, blocks: blocksOf(id).slice(), state: 'made'};
    return {
      stores: [COMPOSITIONS, CLIPS],
      claim: (cid) => {
        if (t.state !== 'made' && t.state !== 'dropped') return;
        t.cid = cid;
        t.state = 'owed';
        owed.push(t);
        void persistComposition(id);
      },
      // Runs as the send's transaction is created: the ordering point.
      run: (tx) => {
        if (t.state === 'owed' || t.state === 'aborted') {
          t.state = 'committing';
          for (const b of t.blocks) sentBlocks.add(b);
        }
        onDisk.delete(id);
        bumpRow(id);
        // the row as this transaction leaves it: sends created before it are
        // looked up in it (on disk: sent; not: their transaction aborted)
        const pending = committingCids(id, t);
        composerVault.afterIntentReads(tx, pending, (found) => {
          // (a send whose transaction was created after this one runs after
          // it: its blocks are still this row's)
          const absent = committingCids(id, t).filter((c) => !found.has(c));
          const rest = heldFor(id, t, new Set(absent));
          const stored = storedNow(rest);
          if (stored.length) {
            tx.objectStore(COMPOSITIONS).put({
              sessionId: id,
              blocks: stored,
              bytes: stored.reduce((n, b) => n + (b.kind === 'attach' ? b.file.size : 0), 0),
              ts: Date.now()
            });
          } else {
            tx.objectStore(COMPOSITIONS).delete(id);
          }
        });
        // its recordings' parked copies go with it (only its own)
        for (const b of t.blocks) {
          const file = b.kind === 'voice' ? b.staged?.file : undefined;
          const key = file && vaultKeyOf.get(file);
          if (key) tx.objectStore(CLIPS).delete(key);
        }
      },
      landed: () => {
        if (t.state === 'committing') endOwed(t, 'landed');
        else if (t.state === 'dropped' && owed.includes(t)) endOwed(t, 'dropped');
      },
      // Nothing it wrote is on disk, rows computed since left its blocks out:
      // they are owed again and written back, after those rows.
      aborted: () => {
        if (t.state === 'dropped' && owed.includes(t)) return endOwed(t, 'dropped');
        if (t.state !== 'committing') return;
        t.state = 'aborted';
        for (const b of t.blocks) sentBlocks.delete(b);
        onDisk.delete(id);
        void persistComposition(id);
      },
      // Cancelled before its transaction exists (or while it commits: the
      // blocks stay out, the user let them go).
      dropped: () => {
        if (t.state === 'owed' || t.state === 'aborted') endOwed(t, 'dropped');
        else if (t.state === 'committing') t.state = 'dropped';
      },
      // In the transaction that erases its never-written row, created at the
      // cancel (after `dropped`): the row as the cancel leaves it, the box and
      // every send still owed from it, without this one's blocks. The write
      // endOwed asks for goes after the reads and sweep of a full save, behind
      // every write made meanwhile (the cancel's own transfer cleanup); a
      // reload 200 ms after a Cancel of 53 photos still parking found them
      // all in the box again (scratchpad/photo-batch/final/durability-1-repro).
      // (Only the composition row and the intents it reads are in scope: the
      // vault's parks in flight do not hold it up where IndexedDB lets
      // transactions over other stores run beside it.)
      withdrawn: {
        stores: [COMPOSITIONS],
        run: (tx) => {
          if (t.state !== 'dropped') return;
          onDisk.delete(id);
          bumpRow(id);
          composerVault.afterIntentReads(tx, committingCids(id), (found) => {
            const absent = committingCids(id).filter((c) => !found.has(c));
            const stored = storedNow(heldFor(id, undefined, new Set(absent)));
            if (stored.length) {
              tx.objectStore(COMPOSITIONS).put({
                sessionId: id,
                blocks: stored,
                bytes: stored.reduce((n, b) => n + (b.kind === 'attach' ? b.file.size : 0), 0),
                ts: Date.now()
              });
            } else {
              tx.objectStore(COMPOSITIONS).delete(id);
            }
          });
        }
      }
    };
  };

  const draftIdentity = (id: string, text: string): DraftIdentity => {
    const current = readDrafts()[id];
    return {text, version: current?.text === text ? current.revision : (drafts[id]?.revision ?? 0)};
  };

  // After a send from this chat's box is on disk (its composition row went
  // with the intent's write): the in-memory copies and the text draft go.
  // A later input can already have replaced this send's draft, so remove only
  // the revision that was dispatched.
  const dropDraft = (id: string, sent?: DraftIdentity) => {
    withDraftLock(() => {
      // This read is inside the lock, and the fallback performs it immediately
      // before its write. A failed read leaves memory and other tabs unchanged.
      const current = tryReadDrafts();
      if (!current) return;
      if (sent && current[id] && !sameDraft(current[id], sent)) {
        sentChannel?.postMessage({sent: id, draft: sent});
        return;
      }

      if (current[id]) {
        delete current[id];
        if (!writeDrafts(current)) return;
      }
      stagedFor.delete(id);
      unsettled.delete(id); // the send's own write carried the blocks
      // A send whose intent write failed kept its blocks in the row until now:
      // the engine has taken it.
      for (const t of owed.filter((o) => o.id === id && o.state === 'aborted')) {
        for (const b of t.blocks) sentBlocks.add(b);
        endOwed(t, 'landed');
      }
      delete drafts[id];
      cyclog('composition.vault.dropped', {
        session: id,
        why: "the composition in this chat's box was sent; its row went with the send's own write"
      });
      // The durable deletion precedes the broadcast: a receiving tab may reload
      // while handling this message and must not read the sent words back.
      if (sent) sentChannel?.postMessage({sent: id, draft: sent});
    });
  };

  const anyBlocksHeld = (): boolean => unsettled.size > 0;

  return {
    draftOwner: () => draftOwner,
    saveDraft,
    loadDraft,
    dropDraft,
    draftIdentity,
    sentAlongside,
    persistComposition,
    putBlocksBack,
    restoreVoiceBlock,
    blocksOf,
    anyBlocksHeld,
    clipCid,
    vaultKeyOf
  };
}
