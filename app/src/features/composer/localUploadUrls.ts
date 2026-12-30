const CACHE_MAX_BYTES = 64 * 1024 * 1024;

// One minted object URL, possibly reachable under several ids (the transfer
// key it was staged under, and the engine uploadId that adopts it). The URL is
// revoked, and its bytes uncounted, only when the last id holding it goes.
//
// Two kinds of entry. A PENDING one is the local face of a send still moving
// its files: the engine has never had those bytes, so this URL is the only
// place the bubble can paint them from, and the send itself holds the File
// until it is on the engine (attachSend's previews). It is not cache: it is
// never evicted or counted, and it goes when the send lets go of the file
// (settled onto its uploadId, or cancelled). Evicting it painted "Image no
// longer on disk" over every photo past the first 64 MB of a pending album,
// because the fallback was the engine URL of a transfer key the engine never
// had (31 x 12 MP: tiles 0-4 for 10 s; 53: 26 tiles for 21 s;
// scratchpad/photo-batch/handoff). A SETTLED entry is a cache of bytes the
// engine has: bounded to CACHE_MAX_BYTES, oldest first, and a miss falls back
// to the engine URL, which answers.
type Entry = {objectUrl: string; bytes: number; refs: number; file: File; pending: boolean};

const entries = new Map<string, Entry>();
// Painters waiting for a pending id whose file is not at hand yet: after a
// reload the pending album paints before its files are read back from the
// vault. Each waiter resolves with the file once it is remembered; with a src
// to paint instead when the file is not coming back but a copy exists (its
// upload finished and the vault let its bytes go: the engine's copy); or with
// undefined once the send lets go of the id with neither (the bytes are gone,
// or the send went). Nothing waits forever.
export type LocalUploadAnswer = File | string | undefined;
type Waiter = {promise: Promise<LocalUploadAnswer>; resolve: (a?: LocalUploadAnswer) => void};
const waiting = new Map<string, Waiter>();

function wake(id: string, answer?: LocalUploadAnswer) {
  const w = waiting.get(id);
  if (!w) return;
  waiting.delete(id);
  w.resolve(answer);
}

// The src a painter is handed for a pending photo whose file is still being
// read back: mediaBox.setTunnelSrc waits on it (whenLocalUpload) and paints the
// file's preview the moment it is there, without the row being rebuilt.
export const PENDING_LOCAL_SRC = 'cyc-pending-local:';
export const pendingLocalSrc = (uploadId: string) => PENDING_LOCAL_SRC + uploadId;

export function whenLocalUpload(uploadId: string): Promise<LocalUploadAnswer> {
  const e = entries.get(uploadId);
  if (e) return Promise.resolve(e.file);
  let w = waiting.get(uploadId);
  if (!w) {
    let resolve!: (a?: LocalUploadAnswer) => void;
    const promise = new Promise<LocalUploadAnswer>((r) => (resolve = r));
    w = {promise, resolve};
    waiting.set(uploadId, w);
  }
  return w.promise;
}

// No file is coming for this id (its bytes are not in the vault, or its send
// went): its waiting painters stop waiting, or paint `instead`.
export function abandonLocalUpload(uploadId: string, instead?: string): void {
  wake(uploadId, instead);
}

// THE ENGINE'S COPY OF A PENDING FILE THIS BROWSER CANNOT PAINT. A HEIC sent as
// its original to an engine that converts it is held here like any pending
// file, but a browser that cannot decode HEIC has no picture of it. Its tile
// waits for the JPEG the engine made instead (attachSend names it the moment
// that file's own upload finished, long before the whole album's wire goes),
// rather than saying the photo cannot be shown. By transfer key; cleared when
// the send lets go of the key, which also ends any wait (answer undefined).
// The answer per key: the copy's src, or null once it is known none is coming.
const copies = new Map<string, string | null>();
const copyWaiting = new Map<string, Waiter>();
function answerCopy(transferKey: string, src?: string): void {
  const w = copyWaiting.get(transferKey);
  if (!w) return;
  copyWaiting.delete(transferKey);
  w.resolve(src);
}
export function engineCopyReady(transferKey: string, src: string): void {
  copies.set(transferKey, src);
  answerCopy(transferKey, src);
}
// No engine copy is coming for this key (its file was refused): its tile stops
// waiting and says the photo cannot be shown, and so does one painted later.
export function noEngineCopy(transferKey: string): void {
  copies.set(transferKey, null);
  answerCopy(transferKey);
}
function endCopyWait(transferKey: string): void {
  copies.delete(transferKey);
  answerCopy(transferKey);
}
// The wait for the engine's copy of the pending file behind `objectUrl`, or
// null when that URL is not a pending file's.
export function whenEngineCopy(objectUrl: string): Promise<string | undefined> | null {
  let key: string | undefined;
  for (const [id, e] of entries) {
    if (e.pending && e.objectUrl === objectUrl) key = id;
  }
  if (!key) return null;
  if (copies.has(key)) return Promise.resolve(copies.get(key) ?? undefined);
  let w = copyWaiting.get(key);
  if (!w) {
    let resolve!: (a?: LocalUploadAnswer) => void;
    const promise = new Promise<LocalUploadAnswer>((r) => (resolve = r));
    w = {promise, resolve};
    copyWaiting.set(key, w);
  }
  return w.promise as Promise<string | undefined>;
}
// object URL -> its file, so a preview painter can read the picked bytes
// directly (and keep them) instead of depending on the URL staying unrevoked.
const fileOfUrl = new Map<string, File>();
let totalBytes = 0;

function release(e: Entry) {
  e.refs--;
  if (e.refs > 0) return;
  if (!e.pending) totalBytes -= e.bytes;
  fileOfUrl.delete(e.objectUrl);
  URL.revokeObjectURL(e.objectUrl);
}

function evictUntilFits(incoming: number) {
  for (const [oldKey, old] of entries) {
    if (totalBytes + incoming <= CACHE_MAX_BYTES) return;
    if (old.pending) continue;
    entries.delete(oldKey);
    release(old);
  }
}

// `pending`: the file of a send not yet on the engine (see Entry).
export function rememberLocalUpload(
  uploadId: string,
  file: File,
  opts: {pending?: boolean} = {}
): void {
  if (entries.has(uploadId)) return;
  const pending = !!opts.pending;
  if (!pending) evictUntilFits(file.size);
  const objectUrl = URL.createObjectURL(file);
  entries.set(uploadId, {objectUrl, bytes: file.size, refs: 1, file, pending});
  fileOfUrl.set(objectUrl, file);
  if (!pending) totalBytes += file.size;
  wake(uploadId, file);
}

// The engine's uploadId adopts the preview minted under the transfer key: the
// SAME object URL answers both ids, so the pending bubble's <img> src string
// is unchanged across the swap and the decoded picture is kept (minting a
// second URL for the same file forced a visible reload at send completion).
// True when toId now resolves; false when the source id is not held.
export function aliasLocalUpload(fromId: string, toId: string): boolean {
  if (entries.has(toId)) return true;
  const e = entries.get(fromId);
  if (!e) return false;
  e.refs++;
  entries.set(toId, e);
  return true;
}

// The send let go of `transferKey`: its file is on the engine (adopted by its
// uploadId, see aliasLocalUpload) or the send was cancelled. The key's id goes;
// an entry another id still holds becomes cache, counted and evictable.
export function settleLocalUpload(transferKey: string): void {
  endCopyWait(transferKey);
  const e = entries.get(transferKey);
  if (!e) return wake(transferKey);
  entries.delete(transferKey);
  if (e.pending && e.refs > 1) {
    e.pending = false;
    // Moved to the newest end: the album that was just sent is the last to go.
    const ids = [...entries].filter(([, x]) => x === e).map(([id]) => id);
    for (const id of ids) {
      entries.delete(id);
      entries.set(id, e);
    }
    evictUntilFits(e.bytes);
    totalBytes += e.bytes;
  }
  release(e);
}

export function localUploadUrl(uploadId: string): string | undefined {
  return entries.get(uploadId)?.objectUrl;
}

// The picked file behind a local preview URL this module minted (undefined once
// evicted, or for any other URL).
export function localUploadFile(objectUrl: string): File | undefined {
  return fileOfUrl.get(objectUrl);
}

// Tests only.
export function __localUploadStats(): {
  entries: number;
  countedBytes: number;
  pending: number;
  waiting: number;
} {
  let pending = 0;
  for (const e of new Set(entries.values())) if (e.pending) pending++;
  return {
    entries: entries.size,
    countedBytes: totalBytes,
    pending,
    waiting: waiting.size + copyWaiting.size
  };
}
