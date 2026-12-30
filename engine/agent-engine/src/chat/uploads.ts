/* UPLOAD STAGING AND ADOPTION (L2 domain).
 *
 * POST /upload arrives before any session is named, so files land in the data
 * dir's staging area; when a message referencing one is accepted for a
 * session, the file is ADOPTED into that agent's own directory and the
 * persisted path is the adopted one. The store is the directory: a successful
 * upload writes `${dir}${uploadId}-${name}`, and that filename is the record.
 * A client attachment may name an uploadId and must not name a path; whatever
 * `path` it sent is ignored and replaced by this lookup, or the attachment is
 * dropped. Confinement is the files.ts pattern: realpath the directory,
 * realpath the file, then inside().
 *
 *   bun test agent-engine/src/chat/uploads-store.test.ts
 */

import { join } from "node:path";
import { readdir, rename, stat, unlink } from "node:fs/promises";
import { mkdirPrivate } from "../../../shared/runfiles.ts";
import { agentUploadsDir } from "../storage/datadir.ts";
import { rootOf, resolveInRoot } from "../storage/files.ts";
import { attachmentsOf, uploadBlobIds, type ChatMsg, type UploadRec } from "./chatmsg.ts";

/* The attachment ceiling: 2 GiB, the owner's call (2026-12-12, raised from the
 * 1 GiB of 2026-11-07, itself raised after a 120000794-byte phone video was
 * refused at the old 50 MiB). /upload streams to disk (writeBodyCapped), so
 * this bounds disk, never engine memory. */
export const UPLOAD_MAX = 2 * 1024 * 1024 * 1024;

/* Attachments were the one store with no bound at all. Same shape as the audio
 * cache: newest first, a count cap AND a byte cap, because one large file is
 * under any count cap forever. The caps bound the DEBRIS (staged and never
 * sent); a held file is never deleted, whatever the caps say, though it still
 * counts toward the totals.
 *
 * HELD means one of three things, and none of them is a guess from age or size:
 *   - REFERENCED: a persisted or live message names it (referencedIds);
 *   - PENDING: a transfer that produced it still has its dir on disk, so the
 *     message it was uploaded for may yet be sent (pendingIds: the uploadIds in
 *     each transfer dir's staged.json). That record survives a restart and
 *     expires with the transfer dir itself (TRANSFER_TTL_MS, routes/transfer.ts),
 *     which is when an unsent upload becomes debris;
 *   - IN HAND: /upload is writing it now, or has handed it back to a transfer
 *     finish that has not recorded it in staged.json yet (`holding`), or a
 *     message naming it is between binding its path and adopting the file
 *     (`claimUploads`). In memory: none outlives the process doing it.
 *
 * THE HANDOFF ORDER, and why no trim can see a file in none of the three. An id
 * enters `holding` before its file exists (media.ts adds it before the write
 * opens the file), and leaves it only after the next record has it: a transfer
 * finish writes staged.json (awaited) and only then releases the hold. A trim
 * therefore reads the sets in the opposite order: it lists the files, THEN
 * snapshots `holding`, THEN reads pendingIds(). A listed file's id was in
 * `holding` before the listing; if it is still there at the snapshot it is
 * held, and if it left before the snapshot, its staged.json was on disk before
 * pendingIds() began to read. Reading pending first and holding later (what
 * this did until 2026-12-13) let a finish land between the two reads: the id
 * was in neither, and a finished 300 MiB upload was unlinked before its
 * message was sent (2 of 6 large uploads on the rig).
 *
 * ONE TRIM AT A TIME, under the staging lock, decisions and unlinks together;
 * a claim takes the same lock. So a claim lands either before a trim decides
 * (the trim sees it) or after the trim's unlinks are done (the binder sees the
 * real directory: a file the trim took is reported missing and the message is
 * refused, never delivered with a path that vanishes after binding).
 * A message's attachments are sent only once every one of them has finished, so
 * before this a later sibling's trim deleted an earlier one whenever the
 * message's files added up past the byte cap (900 MiB x 3, 2026-11-07). */
export const UPLOAD_KEEP = 200; // attachment files retained, newest first
export const UPLOAD_KEEP_BYTES = 256 * 1024 * 1024;

/* Requests whose caller records the staged upload durably itself: a transfer
 * finish hands its assembled bytes to /upload this way and writes the returned
 * uploadId into its staged.json. /upload leaves such an upload in `holding`
 * for the caller to release once that record is on disk, so there is no gap
 * between "written" and "recorded" in which a concurrent trim could take it. */
const recordedByCaller = new WeakSet<Request>();
export function callerRecordsUpload(req: Request): void {
  recordedByCaller.add(req);
}
export function isRecordedByCaller(req: Request): boolean {
  return recordedByCaller.has(req);
}

const UPLOAD_ID_RE = /^[0-9a-f-]{36}$/i;

export type UploadsDeps = {
  /** the staging dir, with trailing slash (stagingUploadsDir() + "/") */
  stagingDir: string;
  /** uploadId -> owning agentId (the blob index; lazily read, the map is built later in boot) */
  blobOwner(): Map<string, string>;
  agentIdFor(sessionId: string): string;
  /** every uploadId a persisted or live message still points at */
  referencedIds(): Set<string>;
  /** every uploadId a transfer still on disk handed to /upload (its message may
   *  not be sent yet); a rejection means "unknown", and the trim then removes nothing */
  pendingIds(): Promise<Set<string>>;
  log(event: string, fields: Record<string, unknown>): void;
};

export type Uploads = {
  readonly dir: string;
  /** every uploadId this process minted or inherited from disk at boot */
  readonly minted: Set<string>;
  /** uploadIds in hand right now: being written by /upload, or handed back to a
   *  transfer finish that has not recorded them yet. Never trimmed. */
  readonly holding: Set<string>;
  ownedUploadPath(uploadId: string): Promise<string | null>;
  bindOwnedUploads(claimed: UploadRec[], cid?: string): Promise<{ ups: UploadRec[]; missing: string[] }>;
  adoptStagedUploads(sessionId: string, ups: UploadRec[]): Promise<void>;
  /** Hold these uploadIds in hand while a message binds and adopts them; the
   *  returned function lets go (idempotent). Takes the staging lock, so it never
   *  lands in the middle of a trim. */
  claimUploads(ids: Iterable<string>): Promise<() => void>;
  trimUploads(why: string): Promise<void>;
};

export async function makeUploads(deps: UploadsDeps): Promise<Uploads> {
  const dir = deps.stagingDir;
  await mkdirPrivate(dir);

  /* Minted at POST /upload, and inherited from whatever was already on disk at
   * boot. The sweep may delete the file; the id stays, so a composer that
   * still names it fails the whole message instead of sending a hole. An id
   * that was never ours is a forge and is dropped. */
  const minted = new Set<string>();
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const id = /^([0-9a-f-]{36})-/.exec(name)?.[1];
    if (id) minted.add(id);
  }

  const holding = new Set<string>();
  /* Messages between bind and adopt, counted: two sends of the same id each
   * hold it until they are done. */
  const claims = new Map<string, number>();

  /* The staging lock: trims and claims run one at a time, in arrival order. */
  let tail: Promise<unknown> = Promise.resolve();
  function locked<T>(f: () => Promise<T> | T): Promise<T> {
    const run = tail.then(f, f);
    tail = run.catch(() => {});
    return run;
  }

  async function claimUploads(ids: Iterable<string>): Promise<() => void> {
    const mine = [...new Set(ids)].filter((id) => UPLOAD_ID_RE.test(id));
    if (!mine.length) return () => {};
    await locked(() => {
      for (const id of mine) claims.set(id, (claims.get(id) ?? 0) + 1);
    });
    let done = false;
    return () => {
      if (done) return;
      done = true;
      for (const id of mine) {
        const n = (claims.get(id) ?? 1) - 1;
        if (n > 0) claims.set(id, n);
        else claims.delete(id);
      }
    };
  }

  async function ownedUploadPath(uploadId: string): Promise<string | null> {
    if (!UPLOAD_ID_RE.test(uploadId)) return null;
    /* Staging first (the common just-posted case), then the owning agent's own
     * uploads dir (the blob index knows which agent's message adopted it). */
    const dirs = [dir];
    const aid = deps.blobOwner().get(uploadId);
    if (aid) dirs.push(agentUploadsDir(aid) + "/");
    for (const d of dirs) {
      let matches: string[] = [];
      try {
        matches = [...new Bun.Glob(`${uploadId}-*`).scanSync({ cwd: d })];
      } catch {
        continue; // the dir is not there (an agent with no adopted uploads yet)
      }
      if (!matches.length) continue;
      const stored = `${d}${matches[0]}`;
      const rootReal = await rootOf(d);
      // resolveInRoot realpaths both sides and refuses anything outside the root.
      if (await resolveInRoot(rootReal, matches[0])) return stored;
    }
    return null;
  }

  /** Client attachment records with `path` rebound from this engine's store.
   *  A forge (id this engine never had) is dropped. An id we minted whose file
   *  is gone is `missing`, and the caller refuses the whole message. */
  async function bindOwnedUploads(claimed: UploadRec[], cid?: string):
    Promise<{ ups: UploadRec[]; missing: string[] }> {
    const ups: UploadRec[] = [];
    const missing: string[] = [];
    for (const u of claimed) {
      const path = await ownedUploadPath(u.uploadId);
      if (path) {
        /* A converted HEIC's original is rebound the same way: its path is
         * ours or it is not there. One we minted whose file is gone fails the
         * message like its JPEG would; one we never minted is a forge and is
         * dropped from the record (the JPEG it rides on is still ours). */
        const o = u.original;
        if (o && typeof o === "object") {
          const opath = typeof o.uploadId === "string" ? await ownedUploadPath(o.uploadId) : null;
          if (opath) {
            ups.push({ ...u, path, original: { ...o, path: opath } });
            continue;
          }
          if (typeof o.uploadId === "string" && minted.has(o.uploadId)) {
            missing.push(o.name || u.name || o.uploadId);
            continue;
          }
          deps.log("utterance.attach-original-dropped", { cid, upload: u.uploadId, original: o.uploadId,
            why: "no engine upload record for the original's uploadId; the record keeps its own file only" });
          const { original: _forged, ...rest } = u;
          ups.push({ ...rest, path });
          continue;
        }
        ups.push({ ...u, path });
        continue;
      }
      if (u.uploadId && minted.has(u.uploadId)) {
        missing.push(u.name || u.uploadId);
        continue;
      }
      deps.log("utterance.attach-dropped", { cid, upload: u.uploadId,
        why: "no engine upload record for this uploadId, or the file is not confined under the staging dir" });
    }
    return { ups, missing };
  }

  async function adoptStagedUploads(sessionId: string, ups: UploadRec[]): Promise<void> {
    if (!ups.length) return;
    const aid = deps.agentIdFor(sessionId);
    const destDir = agentUploadsDir(aid);
    // a converted HEIC's original moves home with its JPEG
    const files = ups.flatMap((u) => u.original ? [u, u.original] : [u]);
    for (const u of files) {
      if (!u.path || !u.path.startsWith(dir)) continue; // already adopted, or not ours
      const name = u.path.slice(u.path.lastIndexOf("/") + 1);
      const dest = join(destDir, name);
      try {
        await mkdirPrivate(destDir);
        await rename(u.path, dest);
        u.path = dest;
        deps.blobOwner().set(u.uploadId, aid);
      } catch (e) {
        console.error(`[upload] could not adopt ${u.uploadId} into ${aid}:`, e);
      }
    }
  }

  /* Bring staging back under the caps, newest first. HELD FILES (see
   * UPLOAD_KEEP) ARE NEVER DELETED: a message in the log points at a real path
   * and the agent can be asked to read it days later, and a pending one is on
   * its way to being that. A held file still counts toward the totals, so an
   * enormous conversation ends up over the cap rather than losing anything.
   * Best effort throughout.
   *
   * Under the staging lock, and a request made while one is already waiting
   * for the lock joins it (the waiting one has not listed the directory yet,
   * so it sees everything the joiner would). See THE HANDOFF ORDER above for
   * the order of the reads. */
  let waiting: Promise<void> | null = null;
  function trimUploads(why: string): Promise<void> {
    if (waiting) return waiting;
    const run = locked(async () => {
      waiting = null;
      await trimOnce(why);
    });
    waiting = run;
    return run;
  }

  async function trimOnce(why: string) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    // AFTER the listing, BEFORE pendingIds(): every listed file's id was in hand
    // before the listing, so it is either still in hand here or already in a
    // staged.json that the read below sees.
    const inHand = new Set(holding);
    let pending: Set<string>;
    try {
      pending = await deps.pendingIds();
    } catch (e) {
      deps.log("upload.trim-skipped", { why: "the pending-upload records could not be read, so no " +
        "staged file can be told from debris; nothing is removed this time", err: String(e) });
      return;
    }
    const files: { name: string; id: string; size: number; mtime: number }[] = [];
    for (const name of names) {
      const id = /^([0-9a-f-]{36})-/.exec(name)?.[1];
      if (!id) continue; // not ours: leave anything we did not name alone
      const st = await stat(join(dir, name)).catch(() => null);
      if (!st?.isFile()) continue;
      files.push({ name, id, size: st.size, mtime: st.mtimeMs });
    }
    files.sort((a, b) => b.mtime - a.mtime); // newest first

    // A message references an upload only after adopting it, and adopting runs
    // under a claim, which cannot change while this trim holds the lock. The
    // live `holding` is read at each decision too: a hold taken since the
    // snapshot only adds protection.
    const referenced = deps.referencedIds();
    const held = (id: string) => inHand.has(id) || pending.has(id) || holding.has(id) ||
      claims.has(id) || referenced.has(id);
    let n = 0, bytes = 0, dropped = 0, freed = 0;
    for (const f of files) {
      n++;
      bytes += f.size;
      if (n <= UPLOAD_KEEP && bytes <= UPLOAD_KEEP_BYTES) continue;
      if (held(f.id)) continue; // a message, a live transfer, or a write in progress has it
      if (await unlink(join(dir, f.name)).then(() => true).catch(() => false)) {
        dropped++;
        freed += f.size;
      }
    }
    if (dropped) {
      console.log(`[upload] trim (${why}): removed ${dropped} unreferenced file(s), ` +
        `${Math.round(freed / 1024)}KB; ${files.length - dropped} left`);
    }
  }

  return { dir, minted, holding, ownedUploadPath, bindOwnedUploads, adoptStagedUploads, claimUploads,
    trimUploads };
}

/** The one attachment reader the trim's reference set uses, exported so the
 *  caller building referencedIds() cannot drift from attachmentsOf. */
export function uploadIdsOf(msgs: Iterable<ChatMsg>, into = new Set<string>()): Set<string> {
  for (const m of msgs) {
    for (const u of attachmentsOf(m)) for (const id of uploadBlobIds(u)) into.add(id);
    if (m.upload?.uploadId) into.add(m.upload.uploadId);
  }
  return into;
}
