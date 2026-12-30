/* A CONVERTED HEIC AT THE DELIVERY SEAM: what the agent is handed, and where
 * the two files end up.
 *
 * The real wiring (wireCore delivery layer, fake herdr as the pane), the real
 * /upload route on this wiring's own store, a real HEIC fixture. The agent must
 * get the JPEG's path and nothing of the HEIC (it cannot open one); the
 * message's record must carry the original, adopted into the agent's own
 * uploads dir beside its JPEG, rebound from this engine's store (a forged
 * original is dropped, a minted one whose file is gone fails the message).
 *
 *   bun test agent-engine/src/chat/heic-delivery.test.ts
 */

import { test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { unlink } from "node:fs/promises";
import { join } from "node:path";

import { onUtterance } from "./deliver.ts";
import { mediaRoutes } from "../routes/media.ts";
import { releaseHeicWorker } from "./heic.ts";
import { uploadIdsOf } from "./uploads.ts";
import type { ChatMsg, UploadRec } from "./chatmsg.ts";
import { wireCore, type WireCore, wireId } from "../test-utils/wire-core.ts";
import { serveRoutes, type ServedRoutes } from "../test-utils/serve-routes.ts";
import { PANE } from "../test-utils/fake-herdr.ts";
import { until } from "../test-utils/wait.ts";

const FIX = join(import.meta.dir, "../fixtures/heic");
const priorSettle = process.env.DELIVER_SETTLE_MS;
beforeAll(() => { process.env.DELIVER_SETTLE_MS = "5"; });
afterAll(() => {
  releaseHeicWorker();
  if (priorSettle === undefined) delete process.env.DELIVER_SETTLE_MS;
  else process.env.DELIVER_SETTLE_MS = priorSettle;
});

let core: WireCore | null = null;
let http: ServedRoutes | null = null;
afterEach(async () => {
  http?.stop();
  http = null;
  await core?.stop();
  core = null;
});

async function rig(): Promise<WireCore> {
  core = await wireCore({ with: ["delivery"] });
  await until(() => core!.sessions.size === 1, { what: "the pane to reconcile" });
  http = serveRoutes({ groups: [mediaRoutes], ctx: { uploads: core.uploads! } });
  return core;
}

async function stage(name: string, mime: string, bytes: Uint8Array): Promise<UploadRec> {
  const res = await http!.fetch("/upload", { method: "POST",
    headers: { "content-type": mime, "x-filename": name }, body: bytes as unknown as BodyInit });
  if (!res.ok) throw new Error(`POST /upload ${name}: HTTP ${res.status}`);
  return (await res.json()) as UploadRec;
}

const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
const bubbleFor = (cl: { of(t: string): Record<string, any>[] }, text: string) =>
  cl.of("chat").find((f) => f.role === "user" && f.text === text);

test("the agent gets the JPEG's path; the HEIC original is adopted beside it, byte for byte", async () => {
  const c = await rig();
  const cl = c.client();
  const heic = await Bun.file(join(FIX, "o6.heic")).bytes();
  const rec = await stage("IMG_0006.HEIC", "image/heic", heic);
  expect(rec.original?.name).toBe("IMG_0006.HEIC");
  const png = await stage("shot.png", "image/png", new TextEncoder().encode("png bytes"));

  await onUtterance(cl.sock, { id: wireId(PANE), text: "what is in these", uploads: [rec, png] });

  const bubble = bubbleFor(cl, "what is in these");
  expect(bubble, "the message never came back").toBeDefined();
  const [shown, plain] = bubble!.uploads as UploadRec[];
  expect(shown).toMatchObject({ uploadId: rec.uploadId, name: "IMG_0006.jpg", mime: "image/jpeg", image: true });
  expect(shown.path.includes("/agents/") && shown.path.endsWith(`${rec.uploadId}-IMG_0006.jpg`),
    `the JPEG is not adopted: ${shown.path}`).toBe(true);
  expect(shown.original!.path.includes("/agents/") &&
    shown.original!.path.endsWith(`${rec.original!.uploadId}-IMG_0006.HEIC`),
    `the original is not adopted with it: ${shown.original!.path}`).toBe(true);
  expect(sha(await Bun.file(shown.original!.path).bytes())).toBe(sha(heic));
  expect(plain.original).toBeUndefined();

  expect(c.submitted.length).toBe(1);
  const delivered = c.submitted[0].text;
  expect(delivered).toContain(`[attached image: ${shown.path}]`);
  expect(delivered).toContain(`[attached image: ${plain.path}]`);
  expect(delivered, `the agent was handed the HEIC: ${delivered}`).not.toMatch(/\.HEIC|\.heic/);

  // the trim's reference set keeps the original alive while the message exists
  const ids = uploadIdsOf([bubble as unknown as ChatMsg]);
  expect(ids.has(rec.uploadId) && ids.has(rec.original!.uploadId)).toBe(true);
});

test("an original this engine never minted is dropped from the record; the JPEG still goes", async () => {
  const c = await rig();
  const cl = c.client();
  const rec = await stage("IMG_1.HEIC", "image/heic", await Bun.file(join(FIX, "o1.heic")).bytes());
  const forged = { ...rec, original: { ...rec.original!, uploadId: "00000000-0000-4000-8000-000000000000",
    path: "/etc/passwd" } };
  await onUtterance(cl.sock, { id: wireId(PANE), text: "forged original", upload: forged });
  const bubble = bubbleFor(cl, "forged original")!;
  expect(bubble.upload.original).toBeUndefined();
  expect(c.submitted[0].text).not.toContain("/etc/passwd");
  expect(c.submitted[0].text).toContain(`[attached image: ${bubble.upload.path}]`);
  expect(c.logs.some((l) => l.event === "utterance.attach-original-dropped")).toBe(true);
});

test("an original that was minted and is gone fails the message, named, instead of losing it quietly", async () => {
  const c = await rig();
  const cl = c.client();
  const rec = await stage("IMG_3.HEIC", "image/heic", await Bun.file(join(FIX, "o3.heic")).bytes());
  await until(() => !c.uploads!.holding.has(rec.original!.uploadId), { what: "the direct upload to leave the hand" });
  await unlink(rec.original!.path);
  await onUtterance(cl.sock, { id: wireId(PANE), text: "original gone", upload: rec, cid: "c-gone" });
  expect(c.submitted).toEqual([]);
  const failed = cl.of("send-failed").find((f) => f.cid === "c-gone");
  expect(failed?.reason).toContain("IMG_3.HEIC");
});
