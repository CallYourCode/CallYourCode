import * as intents from '../intents';
import type {Alongside, AttachMeta, Intent, SendPayload} from '../intents';
import * as drain from '../sync/drain';
import type {DrainOutcome} from '../sync/drain';
import * as clipVault from '../../audio/clipVault';
import * as transfers from '../transfers/worker';
import type {TransferRow} from '../transfers/rows';
import {cyclog} from '@/shared/logging';
import {
  abandonLocalUpload,
  aliasLocalUpload,
  engineCopyReady,
  localUploadFile,
  noEngineCopy,
  localUploadUrl,
  rememberLocalUpload,
  settleLocalUpload
} from '@/features/composer/localUploadUrls';
import {
  HeicUnconvertible,
  heicToJpegForUpload,
  heicType,
  isHeic,
  isHeicType
} from '@/features/media/heic';
import type {CycReplyTo} from '../../types';
import type {CycUpload} from '../contract';
import type {CycEngineMessage} from './types';
import {notifyNow, sessions} from './registry';
import {uploadUrl} from './urls';
import {stampRowId} from './rows/core';
import {discardSend, engineSays, findByCid, quoteForWire, writeAndArm} from './sends';

// File and image attachments over the resumable transfer queue (Lane A).
//
// A message with attachments names its uploads by the engine's uploadId, so
// the wire cannot go out before the engine has the bytes. Before this the
// composer streamed each file over /upload at staging time and the send waited
// on those promises in memory: a reload mid-upload lost the send. Now:
//   - the press pushes the bubble at once (previews from the local files) and
//     writes ONE send-files intent that lists its transfer keys;
//   - each file becomes a TransferRow (kind 'upload') parked in the clipVault,
//     moved chunk by chunk by the worker, resumed from acked across reloads;
//   - progress on the bubble is the aggregate over every row of the message;
//   - the wire (uploadIds, {{cyc-words:<id>}} markers, words, partials) goes
//     out ONLY once every row is done, built by substituting each transfer key
//     with the uploadId its result carries;
//   - any row gone (size cap, refused type, bad hash) is the definitive failed
//     bubble for the whole message; nothing half-sends.

// The marker the composer writes into the wire body for a recording whose
// words the engine fills in. Before the send it names the transfer key; the
// wire that goes out names the uploadId.
export const wordsMarker = (id: string): string => `{{cyc-words:${id}}}`;
const MARKER_RE = /\{\{cyc-words:([^}]+)\}\}/g;

export type AttachFile = {
  key: string;
  file: File;
  name: string;
  mime: string;
  durationS?: number;
  width?: number;
  height?: number;
  fromPage?: {label: string; page: string};
  // Where this file sits in the display text and in the wire text.
  at: number;
  textLen?: number;
  wireAt: number;
  wireTextLen?: number;
};

export type AttachSendOpts = {
  // The display body (no markers) and the wire body (markers by transfer key).
  text: string;
  wireText: string;
  files: AttachFile[];
  // Transfer keys of the files whose words the engine fills in.
  words: string[];
  partials?: {id: string; text: string; upToS: number}[];
  replyTo?: CycReplyTo;
  // Deletes that go in the intent row's own transaction (what this send
  // supersedes on disk).
  alongside?: Alongside;
};

// Local files for previews, by transfer key. Rebuilt from the vault on resume.
const previews = new Map<string, File>();

// The pending bubble paints a send's photos from their local files, under the
// transfer key, until the engine has them: the key's local URL is held for as
// long as this send holds the file (localUploadUrls: a pending entry, never
// evicted), and goes when the send lets go of it.
function holdPreview(key: string, file: File, image: boolean): void {
  previews.set(key, file);
  if (!image) return;
  const url = localUploadUrl(key);
  if (url && localUploadFile(url) === file) return;
  // A HEIC replaced by its JPEG: the key now shows the JPEG. (Settling a key
  // that holds nothing would tell its waiting tiles no file is coming.)
  if (url) settleLocalUpload(key);
  rememberLocalUpload(key, file, {pending: true});
}
function dropPreview(key: string): void {
  previews.delete(key);
  settleLocalUpload(key);
}

// A pending photo's local file after a reload: read back from the vault, by
// its send's intent, and held as at send time. Asked by the bubble's tiles the
// moment they paint (renderHub, through a pending-local src the tile waits
// on), so the album paints from the vault at once, not on the next progress
// tick, delivery or rebuild of the row (none of which repaints a reused row's
// pictures). One read per key; a key with no image, no intent or no bytes left
// tells its waiting tiles to stop waiting.
const restoring = new Map<string, Promise<void>>();
export function restoreLocalPreview(key: string): Promise<void> {
  if (previews.has(key)) return Promise.resolve();
  const running = restoring.get(key);
  if (running) return running;
  const job = (async () => {
    const intent = intents
      .all()
      .find(
        (i) => i.kind === 'send-files' && (i.payload as SendPayload).transferKeys?.includes(key)
      );
    const mt = intent ? (intent.payload as SendPayload).attachMeta?.[key] : undefined;
    if (!intent || !mt?.image) return abandonLocalUpload(key);
    const rec = await clipVault.get(key).catch((): null => null);
    if (previews.has(key)) return;
    if (!rec) {
      // An upload that finished lets its parked bytes go: its tiles paint the
      // engine's copy, which exists (the message still waits for the rest).
      const done = uploadedIdOf(key);
      return abandonLocalUpload(key, done ? uploadUrl(intent.sessionId, done) : undefined);
    }
    holdPreview(key, new File([rec.blob], mt.name, {type: rec.mime}), true);
  })().finally(() => restoring.delete(key));
  restoring.set(key, job);
  return job;
}

// The engine's uploadId of a pending send's file whose own upload finished
// (the message goes once all of them have): its picture exists on the engine.
export function uploadedIdOf(key: string): string | undefined {
  const row = transfers.rowOf(key);
  if (row?.state !== 'done') return undefined;
  const id = (row.result as CycUpload | undefined)?.uploadId;
  return typeof id === 'string' && id ? id : undefined;
}

// An upload id the engine has never seen: the transfer key of a send whose
// file is still local (held, being parked, or moving). Its picture is painted
// from the local file or not at all, never fetched from the engine, which
// answers 404 for a key it never had (the "no longer on disk" card).
export function isLocalTransferKey(id: string): boolean {
  return previews.has(id) || transfers.isEnqueuing(id) || !!transfers.rowOf(id);
}

// Re-run the HEIC->JPEG conversion for a send whose decode failed at the
// chokepoint (no intent was written, so the drain has nothing to owe). Keyed
// by the send's cid; cleared once the conversion lands and the send commits.
const heicRetries = new Map<string, () => void>();

// A finished row runs the drain again: the send-files intent that owns it
// looks at its rows and sends once every one is done.
transfers.onResult((row) => {
  if (row.kind !== 'upload' || !row.ownerCid) return;
  // A HEIC the engine converted: its JPEG exists now, and a tile that cannot
  // paint the local HEIC paints that instead (localUploadUrls.whenEngineCopy).
  const res = row.result as CycUpload | undefined;
  if (res?.original && res.uploadId) engineCopyReady(row.key, uploadUrl(row.sessionId, res.uploadId));
  drain.kick(intents.engineKeyOfSessionId(row.sessionId));
});

// An attachment's file moves to the engine only once its message's intent row
// is past its first write: the row is written after every file is parked, and
// a file that moved before it, in a tab that then went, was an upload no
// message names (a reload while 50 photos parked: 19 finished uploads for a
// message that came back as a draft, scratchpad/photo-batch/overlap/verifier).
// A first write that failed leaves the send in this page's memory, and it
// moves from there as before.
transfers.gate(
  (row) =>
    row.kind !== 'upload' ||
    !row.ownerCid ||
    (!!intents.get(row.ownerCid) && !intents.awaitingFirstWrite(row.ownerCid))
);

// Transfer rows of an attachment send whose intent row never reached disk:
// the page that sent it went while its files were still being parked. The
// box's composition row still holds those files (the send's own transaction
// is what takes them out of it), so they come back as a draft; these rows are
// that send's second copies, and moving them would upload files no message
// names. They go with their parked bytes, as a cancel's do. Asked when this
// tab takes the drain lease, once every intent and row on disk is read: a send
// of this page has its intent in memory from the tap, and a row another tab
// writes later is not read here.
export function dropUncommittedUploads(): void {
  const owners = new Set<string>();
  for (const r of transfers.allRows()) {
    if (r.kind === 'upload' && r.ownerCid && !intents.get(r.ownerCid)) owners.add(r.ownerCid);
  }
  for (const cid of owners) {
    cyclog('attach.uncommitted-dropped', {
      cid,
      files: transfers.allRows().filter((r) => r.ownerCid === cid).length,
      why:
        'no intent row names these transfers: their send never reached disk (the page went while ' +
        'its files were parked), and its files are back in the box as a draft'
    });
    transfers.cancel(cid);
  }
}
drain.onLeaseRead(() => {
  void transfers.hydrateTransfers().then(dropUncommittedUploads);
});

function isImage(mime: string): boolean {
  return mime.startsWith('image/');
}

// The bubble's upload before the engine has it: the transfer key stands in for
// the uploadId, the local file for the preview.
function placeholderUpload(key: string, meta: AttachMeta): CycUpload {
  return {
    uploadId: key,
    name: meta.name,
    mime: meta.mime,
    size: meta.size,
    path: '',
    image: meta.image,
    ...(meta.fromPage ? {fromPage: meta.fromPage} : {}),
    ...(meta.durationS ? {durationS: meta.durationS} : {}),
    ...(meta.width && meta.height ? {width: meta.width, height: meta.height} : {}),
    at: meta.at,
    ...(meta.textLen ? {textLen: meta.textLen} : {})
  };
}

function setUploads(m: CycEngineMessage, files: CycUpload[]): void {
  m.upload = files[0];
  if (files.length > 1) m.uploads = files;
  else delete m.uploads;
}

function newCid(): string {
  return crypto.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// What a send says when neither this browser nor its engine can convert a
// HEIC: an engine that said it does not convert HEIC needs updating (or the
// photo sent as a JPEG); one not heard from yet may, once it is connected.
function unconvertibleWords(engineConverts: boolean | undefined): string {
  return engineConverts === false
    ? "this browser can't convert HEIC photos and this engine doesn't either: update the engine, " +
        'or send the photo as a JPEG'
    : "this browser can't convert HEIC photos, and the engine is not connected to convert them: " +
        'retry once it is';
}

// Send a message with attachments. Returns the local message id (or '' when
// there is no such session to hang a row on).
export function sendAttachments(sessionId: string, opts: AttachSendOpts): string {
  const s = sessions.get(sessionId);
  if (!s || !opts.files.length) {
    cyclog('attach.dropped', {
      session: sessionId,
      files: opts.files.length,
      why: !s ? 'no such session in the store' : 'nothing to attach'
    });
    return '';
  }
  const cid = newCid();
  // HEIC, decided here against the engine this send goes to. One that converts
  // HEIC itself (`can` says "heic") gets every original untouched, typed as
  // HEIC: no decode, no canvas, no JPEG made on this device; its finish answers
  // with the JPEG it made and the original under it (checked in wireFromRows).
  // Any other engine (an old one, or one not heard from yet: offline, or its
  // hello not in) gets the JPEG made here, as it always has (normalizeThenSend
  // below), and where this browser cannot make one the send fails at once,
  // saying what to do; its retry decides again (decideThenSend).
  const heics = opts.files.filter((f) => isHeic(f.file));
  const heicOriginals = heics.length > 0 && engineSays(sessionId, 'heic') === true;
  if (heicOriginals) {
    for (const f of heics) f.mime = heicType(f.file);
    cyclog('attach.heic-originals', {
      cid,
      session: sessionId,
      files: heics.length,
      why: 'this engine converts HEIC itself: the originals go as they are, nothing is decoded here'
    });
  }
  const clean = opts.text.trim();
  const excerpt = (opts.replyTo?.text ?? '').trim();
  const body = opts.wireText.trim();
  const wire = excerpt ? quoteForWire(excerpt) + '\n\n' + body : body;

  const attachMeta: Record<string, AttachMeta> = {};
  for (const f of opts.files) {
    attachMeta[f.key] = {
      name: f.name,
      mime: f.mime,
      size: f.file.size,
      image: isImage(f.mime),
      durationS: f.durationS,
      width: f.width,
      height: f.height,
      fromPage: f.fromPage,
      at: f.at,
      textLen: f.textLen,
      wireAt: f.wireAt,
      wireTextLen: f.wireTextLen
    };
    holdPreview(f.key, f.file, isImage(f.mime));
  }
  const keys = opts.files.map((f) => f.key);

  const msg: CycEngineMessage = stampRowId({
    id: '',
    role: 'user',
    kind: 'text',
    text: clean,
    ts: Date.now(),
    status: 'sending',
    cid,
    sendPct: 0,
    // Nothing moves until every file is copied into the vault and hashed
    // (seconds per GB on a phone): the line says so until the worker's rows are
    // written (transfers/worker.ts paintPrep), then shows the real progress.
    sendPrep: true
  });
  setUploads(
    msg,
    keys.map((k) => placeholderUpload(k, attachMeta[k]))
  );
  if (opts.replyTo) msg.replyTo = opts.replyTo;
  if (wire !== clean) msg.wireText = wire;
  if (opts.words.length) msg.wordsPending = true;
  s.messages.push(msg);
  s.thinking = true;
  notifyNow();

  const enqueueOne = (f: AttachFile): void => {
    transfers.enqueue(f.file, {
      key: f.key,
      sessionId,
      kind: 'upload',
      mime: f.mime,
      name: f.name,
      durationS: f.durationS,
      ts: msg.ts,
      ownerCid: cid
    });
  };

  const intentPayload: SendPayload = {
    cid,
    sessionId,
    ts: msg.ts,
    text: clean,
    kind: 'text',
    replyTo: opts.replyTo,
    wordsPending: msg.wordsPending,
    wire,
    words: opts.words,
    partials: opts.partials?.length ? opts.partials : undefined,
    transferKeys: keys,
    attachMeta
  };

  // The intent's row reaches disk after every file's bytes and transfer row
  // have: a tab killed in between leaves no intent that names bytes it does
  // not have.
  const commit = (): void => {
    intents.put(
      {
        id: cid,
        engineKey: s.engineKey,
        sessionId,
        kind: 'send-files',
        localId: msg.id,
        payload: intentPayload
      },
      {after: Promise.all(keys.map((k) => transfers.enqueued(k))), alongside: opts.alongside}
    );
    // The rows move once the intent's first write is done (the gate above).
    void intents.committed(cid).then(() => transfers.wake());
    cyclog('attach.queued', {
      cid,
      session: sessionId,
      files: keys.length,
      bytes: opts.files.reduce((n, f) => n + f.file.size, 0),
      words: opts.words.length,
      why: 'the bubble is up and every file is a durable transfer row; the wire waits for all of them'
    });
    drain.kick(s.engineKey);
  };

  // The unbypassable HEIC guard, for an engine that does NOT convert HEIC
  // itself (one that does gets the originals, above). The composer's
  // stage-time conversion is a fast-preview optimization; any staging path
  // that skips it (the composer vault restore rebuilding attach blocks on
  // reload, a photo staged while the chat's engine said "heic" and sent after
  // it stopped saying so, or any future entry) reaches this chokepoint
  // carrying raw HEIC. Normalize every HEIC/HEIF file to JPEG BEFORE its bytes
  // are parked and the intent names it, so no staging path can ship raw HEIC
  // to such an engine. An already converted JPEG (the stage-time path) is a
  // no-op here. A decode failure fails the whole send loudly -- the bubble
  // goes failed with a retry that re-runs the conversion -- rather than parking
  // undecodable bytes.
  async function normalizeThenSend(): Promise<void> {
    try {
      for (const f of opts.files) {
        if (!isHeic(f.file)) continue;
        const jpeg = await heicToJpegForUpload(f.file);
        f.file = jpeg;
        f.mime = jpeg.type;
        f.name = jpeg.name;
        const mt = attachMeta[f.key];
        if (mt) {
          mt.mime = jpeg.type;
          mt.name = jpeg.name;
          mt.size = jpeg.size;
          mt.image = isImage(jpeg.type);
        }
        holdPreview(f.key, jpeg, isImage(jpeg.type));
      }
    } catch (e) {
      // Nothing was sent, so no engine will make a JPEG of these: a tile that
      // cannot paint the HEIC here says so instead of waiting for one.
      for (const f of opts.files) if (isHeic(f.file)) noEngineCopy(f.key);
      failAttach(
        intentPayload,
        e instanceof HeicUnconvertible
          ? unconvertibleWords(engineSays(sessionId, 'heic'))
          : e instanceof Error
            ? e.message
            : 'HEIC conversion failed'
      );
      return;
    }
    heicRetries.delete(cid);
    for (const f of opts.files) enqueueOne(f);
    commit();
  }

  // A retry decides again: the engine may have connected, or been updated,
  // since. One that converts HEIC now gets the originals still held here.
  function sendOriginals(): void {
    const still = opts.files.filter((f) => isHeic(f.file));
    for (const f of still) {
      f.mime = heicType(f.file);
      const mt = attachMeta[f.key];
      if (mt) {
        mt.mime = f.mime;
        mt.image = true;
      }
      holdPreview(f.key, f.file, true);
    }
    cyclog('attach.heic-originals', {
      cid,
      session: sessionId,
      files: still.length,
      why: 'on retry this engine converts HEIC itself: the originals go as they are'
    });
    heicRetries.delete(cid);
    for (const f of opts.files) enqueueOne(f);
    commit();
  }
  const decideThenSend = (): void => {
    if (engineSays(sessionId, 'heic') === true) sendOriginals();
    else void normalizeThenSend();
  };

  if (heics.length && !heicOriginals) {
    heicRetries.set(cid, decideThenSend);
    void normalizeThenSend();
    return msg.id;
  }

  for (const f of opts.files) enqueueOne(f);
  commit();
  return msg.id;
}

// A send whose HEIC failed to convert at the chokepoint never wrote an intent
// (there were no bytes to name), so its retry is not the drain's -- it decides
// again from the files still held in memory (decideThenSend): the originals to
// an engine that now converts HEIC, else the conversion here once more. The bubble tap routes
// here through sends.retrySend before the generic rebuild path.
export function retryAttachConversion(sessionId: string, localId: string): boolean {
  const s = sessions.get(sessionId);
  const m = s?.messages.find((x) => x.id === localId) as CycEngineMessage | undefined;
  if (!m || !m.cid) return false;
  const retry = heicRetries.get(m.cid);
  if (!retry) return false;
  // A second tap while it is already owed again does nothing but claim the tap.
  if (m.status === 'failed') {
    m.status = 'sending';
    delete m.failReason;
    notifyNow();
    retry();
  }
  return true;
}

// The user-facing cancel of an attachment send still moving its files (the
// progress line's tap). It cancels the WHOLE pending message, never a single
// file out of it: the send is one intent with one wire whose text carries
// positional offsets (attachMeta at/textLen) for every file, and its delivery
// is already all-or-nothing (any refused row fails the whole message, nothing
// half-sends), so a per-file cancel would have to rewrite the composed text
// and markers, which is the composer's job, not the bubble's. The transfer
// rows are cancelled (in-flight step aborted, bytes released, engine-side
// partials DELETEd best-effort; the engine's 7-day sweeper covers a DELETE
// that never lands), the intent goes, and the pending bubble goes with it.
// Returns false as a no-op when the transfers already finished and the wire
// phase was reached (the message is leaving; a cancel cannot unsend it) or
// when the message is not a pending upload at all.
export function cancelAttachmentSend(sessionId: string, localId: string): boolean {
  const s = sessions.get(sessionId);
  const m = s?.messages.find((x) => x.id === localId) as CycEngineMessage | undefined;
  if (!s || !m || m.role !== 'user' || m.status !== 'sending' || !m.cid) return false;
  const cid = m.cid;
  const intent = intents.get(cid);
  const keys = (intent?.payload as SendPayload | undefined)?.transferKeys ?? [];
  // No intent (settled already) or no transferKeys left (every row finished
  // and wireFromRows swapped the payload to the wire form): too late.
  if (!intent || !keys.length) return false;
  discardSend(cid);
  for (const k of keys) dropPreview(k);
  const i = s.messages.indexOf(m);
  if (i >= 0) s.messages.splice(i, 1);
  notifyNow();
  // The parking window: sendAttachments paints sendPct 0 (the cancel X) from
  // the first frame, while each file's parkAndWrite (the whole blob into IDB
  // plus a sha256 read slice by slice, seconds for a big file) is still
  // running and no row exists yet. discardSend's cancel above catches only the rows that
  // exist NOW; a file still parking gets its queued row written AFTER the
  // cancel and, with the intent already gone, the worker would upload it in
  // full in the background (resuming across reloads) and leave its done row
  // unpruned forever. So wait for every key to finish parking, then cancel
  // again: the late row is found, aborted, its bytes released, its begun id
  // DELETEd. The intent is already gone, so no wire can ever go regardless.
  void Promise.all(keys.map((k) => transfers.enqueued(k))).then(() => {
    transfers.cancel(cid);
  });
  cyclog('attach.cancelled', {
    cid,
    session: sessionId,
    files: keys.length,
    why:
      'user cancelled the upload from the bubble; the whole message goes ' +
      '(one wire, positional offsets, all-or-nothing delivery)'
  });
  return true;
}

// Every row of the intent is done: the wire is built from the results and the
// payload becomes an ordinary wire send (uploadIds in place of transfer keys).
function wireFromRows(payload: SendPayload, rows: TransferRow[]): SendPayload | null {
  const meta = payload.attachMeta ?? {};
  const idOf = new Map<string, string>();
  const results = new Map<string, CycUpload>();
  for (const r of rows) {
    const res = r.result as CycUpload | undefined;
    if (!res?.uploadId) {
      cyclog('attach.result-malformed', {
        cid: payload.cid,
        key: r.key,
        why: 'finish reply has no uploadId'
      });
      return null;
    }
    idOf.set(r.key, res.uploadId);
    results.set(r.key, res);
  }
  const keys = payload.transferKeys ?? [];
  const build = (k: string, wireSide: boolean): CycUpload => {
    const mt = meta[k];
    const res = results.get(k)!;
    const u: CycUpload = {...res};
    if (mt?.fromPage) u.fromPage = mt.fromPage;
    if (mt?.durationS) u.durationS = mt.durationS;
    if (mt?.width && mt?.height) {
      u.width = mt.width;
      u.height = mt.height;
    }
    const at = wireSide ? mt?.wireAt : mt?.at;
    const textLen = wireSide ? mt?.wireTextLen : mt?.textLen;
    if (at !== undefined) u.at = at;
    if (textLen) u.textLen = textLen;
    return u;
  };
  const files = keys.map((k) => build(k, false));
  const wireFiles = keys.map((k) => build(k, true));
  const wire = payload.wire.replace(MARKER_RE, (m0, k: string) => {
    const id = idOf.get(k);
    return id ? wordsMarker(id) : m0;
  });
  const words = (payload.words ?? []).map((k) => idOf.get(k) ?? k);
  const partials = payload.partials?.map((p) => ({...p, id: idOf.get(p.id) ?? p.id}));

  // The image previews follow the real ids so the bubble never flashes: the
  // engine uploadId is aliased to the SAME object URL the transfer key held,
  // so the bubble's <img> src does not change across the swap (a second
  // minted URL forced a reload). Minting is the fallback for a preview whose
  // key entry was evicted while its File is still at hand.
  // Not for a HEIC the engine converted: its uploadId is the engine's JPEG,
  // which this device does not hold (the local file is the HEIC, which a
  // browser that cannot decode HEIC would paint as a broken picture). That
  // picture comes from the engine, through the bounded preview path.
  for (const k of keys) {
    const f = previews.get(k);
    const id = idOf.get(k);
    const converted = !!results.get(k)?.original;
    if (id && meta[k]?.image && !converted && !aliasLocalUpload(k, id) && f) rememberLocalUpload(id, f);
    dropPreview(k);
  }

  const m = findByCid(payload.sessionId, payload.cid);
  if (m) {
    setUploads(m, files);
    delete m.sendPct;
    if (wire !== m.text) m.wireText = wire;
    else delete m.wireText;
    // The progress line leaves with the last transfer: the bubble repaints
    // now, the wire's own status edge is not a paint.
    notifyNow();
  }
  const s = sessions.get(payload.sessionId);
  if (s) s.thinking = true;

  const named: SendPayload = {
    ...payload,
    upload: files[0],
    uploads: files.length > 1 ? files : undefined,
    wire,
    wireUploads: wireFiles,
    words: words.length ? words : undefined,
    partials: partials?.length ? partials : undefined
  };
  delete named.transferKeys;
  delete named.attachMeta;
  cyclog('attach.sent', {
    cid: payload.cid,
    session: payload.sessionId,
    uploads: keys.map((k) => idOf.get(k)).join(','),
    words: words.length,
    why: 'every file is on the engine; the wire names their uploadIds'
  });
  return named;
}

async function readable(blob: Blob): Promise<boolean> {
  try {
    const head = blob.slice(0, 1);
    if (typeof head.arrayBuffer === 'function') await head.arrayBuffer();
    else
      await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = res;
        r.onerror = () => rej(r.error);
        r.readAsArrayBuffer(head);
      });
    return true;
  } catch {
    return false;
  }
}

// `gone`: retry cannot help (a file refused for good, or its bytes gone from
// this device); the bubble offers removal instead of a retry.
function failAttach(payload: SendPayload, why: string, gone = false): {failed: string} {
  const m = findByCid(payload.sessionId, payload.cid);
  if (m) {
    m.status = 'failed';
    m.failReason = why;
    if (gone) m.sendGone = true;
    delete m.sendPct;
    delete m.sendPrep;
  }
  cyclog('attach.failed', {cid: payload.cid, session: payload.sessionId, why});
  notifyNow();
  return {failed: why};
}

// The drain step for a send-files intent, and the whole of its resume after a
// reload: every row done sends; any row gone fails; a row still moving waits
// for the worker (its result kicks the drain); a row that vanished while its
// bytes survive is re-queued from the vault (previews rebuilt); one that
// vanished with its bytes is the definitive failure (nothing left to send).
drain.registerExecutor('send-files', async (intent: Intent): Promise<DrainOutcome> => {
  const payload = intent.payload as SendPayload;
  const s = sessions.get(payload.sessionId);
  if (!s) return {failed: 'no such session on this engine'};
  const keys = payload.transferKeys ?? [];
  // The wire was built already (every row was done): only the send is owed.
  if (!keys.length) return writeAndArm(payload);
  const meta = payload.attachMeta ?? {};
  const rows: TransferRow[] = [];
  let missing = 0;
  let moving = false;
  // A file refused for good fails the whole message with the refusal's own
  // words (the size cap, the engine's 400/422), the same words a reload paints.
  const refused = keys.map((k) => transfers.rowOf(k)).filter((r) => r?.state === 'gone');
  if (refused.length) {
    return failAttach(
      payload,
      refused.find((r) => r?.refused)?.refused ?? 'the engine refused a file of this message',
      true
    );
  }
  for (const k of keys) {
    const row = transfers.rowOf(k);
    if (row?.state === 'done') {
      rows.push(row);
      continue;
    }
    const mt = meta[k];
    if (row) {
      moving = true;
      // After a reload the image preview is gone with the page: it comes back
      // from the vault while the row finishes moving (the bubble's tiles may
      // have asked for it first, restoreLocalPreview is the same read).
      if (mt?.image && !previews.has(k)) {
        await restoreLocalPreview(k);
        if (!intents.get(intent.id)) return 'waiting';
      }
      continue;
    }
    if (transfers.isEnqueuing(k)) {
      // `enqueue` is still parking the bytes and writing the row (the send's
      // own kick lands first): the row is coming, the worker moves it.
      moving = true;
      continue;
    }
    // No row survives, but the bytes might: the vault read is an await, and
    // the intent can be discarded under it.
    const rec = await clipVault.get(k);
    if (!intents.get(intent.id)) return 'waiting';
    if (!rec) {
      abandonLocalUpload(k);
      missing++;
      continue;
    }
    // A vault record can outlive its bytes: WebKit keeps the record while the
    // blob behind it is gone, and every read throws NotFoundError. Re-queuing
    // it failed in `enqueue` and left this send 'waiting' forever, holding
    // every later send of the session (BZ Builder, 2026-10-08). Unreadable
    // bytes are missing bytes.
    const ok = await readable(rec.blob);
    if (!intents.get(intent.id)) return 'waiting';
    if (!ok) {
      abandonLocalUpload(k);
      missing++;
      continue;
    }
    const file = new File([rec.blob], mt?.name ?? 'file', {type: rec.mime});
    holdPreview(k, file, !!mt?.image);
    transfers.enqueue(file, {
      key: k,
      sessionId: payload.sessionId,
      kind: 'upload',
      mime: rec.mime,
      name: mt?.name,
      durationS: mt?.durationS,
      ts: payload.ts,
      ownerCid: payload.cid
    });
    moving = true;
  }
  if (missing) {
    return failAttach(
      payload,
      missing === 1
        ? 'the file is no longer on this device'
        : `${missing} files are no longer on this device`,
      true
    );
  }
  if (moving) {
    transfers.wake();
    return 'waiting';
  }
  // A HEIC sent as its original must come back converted: the JPEG the engine
  // made, with the original under it. An engine that took the bytes without
  // converting them (replaced by an older one between the press and the
  // finish) would hand the agent a file it cannot open, so nothing is sent and
  // the bubble says why; attached again, the photo is converted here first.
  const unconverted = keys.filter((k) => {
    if (!isHeicType(meta[k]?.mime ?? '')) return false;
    const res = rows.find((r) => r.key === k)?.result as CycUpload | undefined;
    return !(res?.original && res.mime === 'image/jpeg');
  });
  if (unconverted.length) {
    const names = unconverted.map((k) => meta[k]?.name || 'a photo').join(', ');
    return failAttach(
      payload,
      `${names} reached an engine that does not convert HEIC, so nothing was sent; ` +
        `remove ${unconverted.length > 1 ? 'them' : 'it'} and attach again`,
      true
    );
  }
  const named = wireFromRows(payload, rows);
  if (!named)
    return failAttach(payload, 'the engine answered a finished upload without an uploadId');
  intents.update(intent.id, named);
  return writeAndArm(named);
});

// Test seam.
export function __resetForTest(): void {
  for (const k of [...previews.keys()]) dropPreview(k);
  heicRetries.clear();
}
