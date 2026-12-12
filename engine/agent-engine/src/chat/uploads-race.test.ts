/* THE STAGING TRIM RACE (2026-12-13). A finished upload over the debris budget
 * (UPLOAD_KEEP_BYTES, 256 MiB) was unlinked before its message was sent: 2 of
 * 6 large uploads on the isolated rig, engine.out "[upload] trim (upload):
 * removed 1 unreferenced file(s), 307200KB" before transfer.finish.ok, then
 * utterance.dropped missing=... The trim read pendingIds() (staged.json) once
 * and checked `holding` later; a transfer finish writes staged.json and then
 * releases the hold, so a finish that landed between the two reads left the id
 * in neither. These drive the real makeUploads through every point at which a
 * finish (or a message's claim) can land against a trim, deterministically:
 * the trim's only awaits we can stop are pendingIds() (before and after it
 * captures the records) and the order of calls, so each case pins the finish
 * to one of them. The file is sparse (no 300 MiB is written).
 *
 *   bun test agent-engine/src/chat/uploads-race.test.ts
 */

import { expect, test, beforeAll, afterAll } from "bun:test";
import { readdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeUploads, UPLOAD_KEEP_BYTES, type Uploads } from "./uploads.ts";
import { tmpDir } from "../test-utils/tmp.ts";

let base = "";
const oldEnv = process.env.CYC_DATA_DIR;
beforeAll(async () => {
  base = await tmpDir("cyc-uprace-");
  process.env.CYC_DATA_DIR = base;
});
afterAll(() => {
  if (oldEnv === undefined) delete process.env.CYC_DATA_DIR;
  else process.env.CYC_DATA_DIR = oldEnv;
});

const BIG = UPLOAD_KEEP_BYTES + 44 * 1024 * 1024; // 300 MiB: over the debris budget on its own

type Gate = { open: () => void; wait: Promise<void> };
function gate(): Gate {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}

/* One store whose pendingIds() is the transfer dirs' staged.json records
 * (`staged`), read in two halves we can hold: `before` stops it before it
 * captures the records, `after` stops it after capturing and before returning. */
async function rig(tag: string) {
  const dir = join(base, tag, "staging") + "/";
  const staged = new Set<string>();
  let before: Gate | null = null;
  let after: Gate | null = null;
  let reads = 0, inRead = 0, maxInRead = 0;
  const u: Uploads = await makeUploads({
    stagingDir: dir, blobOwner: () => new Map(), agentIdFor: () => "ag-race",
    referencedIds: () => new Set(), log: () => {},
    pendingIds: async () => {
      reads++; inRead++; maxInRead = Math.max(maxInRead, inRead);
      try {
        if (before) await before.wait;
        const snap = new Set(staged);
        if (after) await after.wait;
        return snap;
      } finally { inRead--; }
    },
  });
  const id = crypto.randomUUID();
  const name = `${id}-big.mp4`;
  // /upload: in hand from the first byte, then the file
  u.holding.add(id);
  u.minted.add(id);
  await writeFile(join(dir, name), "");
  await truncate(join(dir, name), BIG);
  // a transfer finish: staged.json written (awaited), THEN the hold released
  const finish = () => { staged.add(id); u.holding.delete(id); };
  const left = async () => (await readdir(dir)).includes(name);
  return { u, dir, id, name, staged, finish, left,
    holdBefore: () => (before = gate()), holdAfter: () => (after = gate()),
    stats: () => ({ reads, maxInRead }) };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("a finish before the trim: the record is read, the file stays", async () => {
  const r = await rig("pre");
  r.finish();
  await r.u.trimUploads("upload");
  expect(await r.left()).toBe(true);
});

test("a finish while the trim reads the records, BEFORE it captures them: the file stays", async () => {
  /* The trim listed the file and is reading pendingIds(); the finish writes
   * staged.json and releases the hold before that read captures anything. */
  const r = await rig("mid-before");
  const g = r.holdBefore();
  const trim = r.u.trimUploads("upload");
  await tick();
  r.finish();
  g.open();
  await trim;
  expect(await r.left()).toBe(true);
});

test("a finish while the trim reads the records, AFTER it captured them (the rig loss, the verifier replay): the file stays", async () => {
  /* /tmp/cycu2gv/racescript/race.ts: the record set is captured without the
   * id, then the finish writes it and releases the hold, then the trim checks.
   * Before the fix the id was in neither set and the file was unlinked. */
  const r = await rig("mid-after");
  const g = r.holdAfter();
  const trim = r.u.trimUploads("upload");
  await tick();
  r.finish();
  g.open();
  await trim;
  expect(r.staged.has(r.id)).toBe(true);
  expect(await r.left()).toBe(true);
});

test("a finish after the trim: the file stays, and the next trim reads the record", async () => {
  const r = await rig("post");
  await r.u.trimUploads("upload");
  expect(await r.left()).toBe(true); // still in hand
  r.finish();
  await r.u.trimUploads("upload");
  expect(await r.left()).toBe(true); // pending now
});

test("trims never interleave: a burst of them reads the records one at a time, and joins a waiting one", async () => {
  const r = await rig("burst");
  const g = r.holdBefore();
  const first = r.u.trimUploads("a");
  await tick();
  // the first is inside its read; these three queue behind it and share ONE trim
  const rest = [r.u.trimUploads("b"), r.u.trimUploads("c"), r.u.trimUploads("d")];
  expect(rest[0]).toBe(rest[1]);
  expect(rest[1]).toBe(rest[2]);
  r.finish();
  g.open();
  await Promise.all([first, ...rest]);
  expect(r.stats()).toEqual({ reads: 2, maxInRead: 1 });
  expect(await r.left()).toBe(true);
});

test("an unrecorded file nothing holds is still debris: the trim takes it (cleanup is not weakened)", async () => {
  const r = await rig("debris");
  r.u.holding.delete(r.id); // a direct /upload past its own trim, never sent
  await r.u.trimUploads("upload");
  expect(await r.left()).toBe(false);
});

test("a message's claim lands before a trim decides or after its unlinks, never between", async () => {
  /* A direct upload nothing else holds: a send that binds it must either keep
   * it (claimed before the trim decides) or find it gone at bind time (the trim
   * finished first), never bind it and lose it before adoption. */
  const a = await rig("claim-first");
  a.u.holding.delete(a.id);
  const releaseA = await a.u.claimUploads([a.id]);
  await a.u.trimUploads("upload");
  expect(await a.left()).toBe(true);
  releaseA();
  releaseA(); // idempotent
  await a.u.trimUploads("upload");
  expect(await a.left()).toBe(false); // released and never adopted: debris again

  const b = await rig("claim-during");
  b.u.holding.delete(b.id);
  const g = b.holdAfter();
  const trim = b.u.trimUploads("upload");
  await tick();
  let claimed = false;
  const claim = b.u.claimUploads([b.id]).then((rel) => { claimed = true; return rel; });
  await tick();
  expect(claimed, "the claim waits for the trim that is deciding").toBe(false);
  g.open();
  await trim;
  const rel = await claim;
  // the trim finished first and took the file: the binder sees that, honestly
  expect(await b.left()).toBe(false);
  expect(await b.u.ownedUploadPath(b.id)).toBeNull();
  const bound = await b.u.bindOwnedUploads([{ uploadId: b.id, name: "big.mp4", mime: "video/mp4",
    size: BIG, path: "", image: false }]);
  expect(bound.missing).toEqual(["big.mp4"]);
  rel();
});

test("two sends claiming one id: the first to finish does not release the other", async () => {
  const r = await rig("claim-twice");
  r.u.holding.delete(r.id);
  const one = await r.u.claimUploads([r.id]);
  const two = await r.u.claimUploads([r.id]);
  one();
  await r.u.trimUploads("upload");
  expect(await r.left()).toBe(true);
  two();
  await r.u.trimUploads("upload");
  expect(await r.left()).toBe(false);
});
