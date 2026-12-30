/* A HEIC SENT AS IT IS (chat/heic.ts), through the real transfer and /upload
 * routes: begin, the chunk PUTs, finish (assemble + sha256), then /upload,
 * exactly as the app's transfer worker drives them.
 *
 * What has to hold: the reply is the JPEG's record (what every bubble, older
 * app and agent sees) with the original named under it; the original is kept
 * byte for byte and served back as it came; both files are held by the
 * transfer's staged.json; a repeated finish converts nothing again; a photo
 * that cannot be converted is refused with a fronted 415 and its words, and
 * nothing of it is left in staging; everything that is not a HEIC is exactly
 * what it was before.
 *
 *   bun test agent-engine/src/routes/heic-upload.test.ts
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { decode } from "jpeg-js";

import { transferRoutes, stagedUploadIds } from "./transfer.ts";
import { mediaRoutes } from "./media.ts";
import { CHUNK } from "../transport/tunnel.ts";
import { makeUploads, type Uploads } from "../chat/uploads.ts";
import { transfersDir } from "../storage/datadir.ts";
import { initClips, resetForTest as resetClips } from "../chat/clips.ts";
import { releaseHeicWorker } from "../chat/heic.ts";
import { serveRoutes, type ServedRoutes } from "../test-utils/serve-routes.ts";
import { tmpDataDir } from "../test-utils/tmp.ts";

const FIX = join(import.meta.dir, "../fixtures/heic");
const SID = "ws://box/ws|pane1";
let http: ServedRoutes;
let uploads: Uploads;
let dataRoot: string;
let staging: string;
const logs: { event: string; fields: Record<string, unknown> }[] = [];

const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
const fixture = (n: string) => Bun.file(join(FIX, n)).bytes();

beforeAll(async () => {
  const { root, data } = await tmpDataDir("cyc-heic-up-");
  dataRoot = root;
  process.env.CYC_DATA_DIR = data;
  staging = join(data, "staging-uploads") + "/";
  await initClips({ blobOwner: () => new Map(), agentIdFor: () => { throw new Error("no session"); },
    stagingDir: join(data, "staging-audio") + "/" });
  uploads = await makeUploads({ stagingDir: staging, blobOwner: () => new Map(),
    agentIdFor: () => { throw new Error("no session"); }, referencedIds: () => new Set(),
    pendingIds: () => stagedUploadIds(), log: () => {} });
  http = serveRoutes({ groups: [transferRoutes, mediaRoutes], ctx: { uploads } });
  http.ctx.log = (event, fields) => { logs.push({ event, fields }); };
  const fakeSrv = { requestIP: () => null } as unknown as import("bun").Server;
  http.ctx.routeRequest = async (req) => {
    const url = new URL(req.url);
    for (const g of [transferRoutes, mediaRoutes]) {
      const r = await g(http.ctx, req, url, url.pathname, fakeSrv);
      if (r) return r;
    }
    return new Response("not found", { status: 404 });
  };
});

afterAll(async () => {
  http?.stop();
  resetClips();
  releaseHeicWorker();
  delete process.env.CYC_DATA_DIR;
  await rm(dataRoot, { recursive: true, force: true }).catch(() => {});
});

/** The app's transfer, start to finish. Returns the transfer id and the finish reply. */
async function transfer(bytes: Uint8Array, name: string, mime: string, cid: string) {
  const b = await http.post("/transfer/begin", { kind: "upload", sessionId: SID, size: bytes.byteLength,
    mime, name, sha256: sha(bytes), cid });
  const { id } = (await b.json()) as { id: string };
  for (let off = 0, n = 0; off < bytes.byteLength; off += CHUNK, n++) {
    const r = await http.fetch(`/transfer/${id}/${n}`, { method: "PUT",
      body: bytes.subarray(off, Math.min(off + CHUNK, bytes.byteLength)) as unknown as BodyInit });
    expect(r.status).toBe(200);
  }
  const fin = await http.fetch(`/transfer/${id}/finish`, { method: "POST" });
  return { id, fin, body: (await fin.json()) as Record<string, any> };
}

const stagedNames = async () => (await readdir(staging).catch(() => [] as string[])).sort();

test("a HEIC transfer answers with its JPEG, keeps the original byte for byte, and holds both", async () => {
  const heic = await fixture("o6.heic");
  const { id, fin, body } = await transfer(heic, "IMG_0006.HEIC", "image/heic", "c-heic-1");
  expect(fin.status).toBe(200);
  expect(fin.headers.get("x-cyc-fronted")).toBe("1");
  expect(body).toMatchObject({ name: "IMG_0006.jpg", mime: "image/jpeg", image: true, width: 48, height: 64,
    original: { name: "IMG_0006.HEIC", mime: "image/heic", size: heic.byteLength } });
  expect(body.uploadId).not.toBe(body.original.uploadId);
  expect(body.path).toBe(`${staging}${body.uploadId}-IMG_0006.jpg`);
  expect(body.original.path).toBe(`${staging}${body.original.uploadId}-IMG_0006.HEIC`);

  // the original, served back exactly as it was sent
  const orig = new Uint8Array(await (await http.fetch(`/upload/${body.original.uploadId}`)).arrayBuffer());
  expect(sha(orig)).toBe(sha(heic));
  // the JPEG, upright at the displayed size, its size as the reply says
  const jpgRes = await http.fetch(`/upload/${body.uploadId}`);
  const jpg = new Uint8Array(await jpgRes.arrayBuffer());
  expect(jpg.byteLength).toBe(body.size);
  const img = decode(jpg, { useTArray: true });
  expect([img.width, img.height]).toEqual([48, 64]);

  // both are minted (a later message naming either is not a forge) and both are
  // held by the transfer's own record, not by memory
  expect(uploads.minted.has(body.uploadId) && uploads.minted.has(body.original.uploadId)).toBe(true);
  const held = (await Bun.file(join(transfersDir(), id, "staged.json")).json()) as string[];
  expect(held.sort()).toEqual([body.uploadId, body.original.uploadId].sort());
  expect(uploads.holding.has(body.uploadId) || uploads.holding.has(body.original.uploadId)).toBe(false);
  expect(logs.some((l) => l.event === "upload.heic-converted" && l.fields.viewId === body.uploadId)).toBe(true);
});

test("a repeated finish returns the same reply and converts nothing again", async () => {
  const heic = await fixture("o3.heic");
  const first = await transfer(heic, "IMG_0003.heic", "image/heic", "c-heic-2");
  const files = await stagedNames();
  const again = await http.fetch(`/transfer/${first.id}/finish`, { method: "POST" });
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual(first.body);
  expect(await stagedNames()).toEqual(files);
});

test("a HEIC that cannot be read is refused with a fronted 415 in words, and nothing of it is kept", async () => {
  const before = await stagedNames();
  const bad = await fixture("truncated.heic");
  const { fin, body } = await transfer(bad, "IMG_9999.HEIC", "image/heic", "c-heic-3");
  expect(fin.status).toBe(415);
  expect(fin.headers.get("x-cyc-fronted")).toBe("1");
  expect(body.error).toBe("this HEIC photo could not be read; it may be damaged or incomplete");
  expect(await stagedNames()).toEqual(before);
  expect(logs.some((l) => l.event === "upload.heic-refused")).toBe(true);
});

test("an 80 MP HEIC is refused from its coded stream, quickly, and nothing is kept", async () => {
  const before = await stagedNames();
  const t0 = performance.now();
  const { fin, body } = await transfer(await fixture("huge-flat.heic"), "PANO.HEIC", "image/heic", "c-heic-4");
  expect(performance.now() - t0).toBeLessThan(3000);
  expect(fin.status).toBe(415);
  expect(body.error).toBe("this HEIC photo decodes to 80 MP, over the 50 MP the engine converts");
  expect(await stagedNames()).toEqual(before);
});

/* The verifier's file: 80 MP of stream under an `ispe` saying 100 x 80. The
 * refusal the sender reads is the engine's fixed sentence; before the coded-
 * stream budget it was "the HEIC converter stopped: 1 | var libheif=(()=>{..."
 * after the whole stream had been decoded. */
test("a HEIC claiming a small size over an 80 MP stream is refused early in plain words, and the next photo converts", async () => {
  const before = await stagedNames();
  const t0 = performance.now();
  const { fin, body } = await transfer(await fixture("lie-small-80mp.heic"), "IMG_LIE.HEIC", "image/heic", "c-heic-lie");
  expect(performance.now() - t0).toBeLessThan(3000);
  expect(fin.status).toBe(415);
  expect(fin.headers.get("x-cyc-fronted")).toBe("1");
  expect(body).toEqual({ error: "this HEIC photo decodes to 80 MP, over the 50 MP the engine converts" });
  expect(await stagedNames()).toEqual(before);
  const refused = logs.filter((l) => l.event === "upload.heic-refused").at(-1)!;
  expect(refused.fields).toMatchObject({ reason: "too-big", status: 415 });
  const next = await transfer(await fixture("o5.heic"), "IMG_0005.HEIC", "image/heic", "c-heic-after-lie");
  expect(next.fin.status).toBe(200);
  expect(next.body).toMatchObject({ name: "IMG_0005.jpg", mime: "image/jpeg", width: 48, height: 64 });
});

test("a direct POST of a HEIC whose type the client dropped is converted too", async () => {
  const heic = await fixture("o1.heic");
  const res = await http.fetch("/upload", { method: "POST",
    headers: { "content-type": "application/octet-stream", "x-filename": "IMG_0001.HEIC" },
    body: heic as unknown as BodyInit });
  expect(res.status).toBe(200);
  const j = (await res.json()) as Record<string, any>;
  expect(j).toMatchObject({ name: "IMG_0001.jpg", mime: "image/jpeg", width: 64, height: 48,
    original: { name: "IMG_0001.HEIC", mime: "image/heic", size: heic.byteLength } });
  const orig = new Uint8Array(await (await http.fetch(`/upload/${j.original.uploadId}`)).arrayBuffer());
  expect(sha(orig)).toBe(sha(heic));
});

test("a JPEG, a PNG, and a file merely NAMED .heic but typed as JPEG are stored exactly as before", async () => {
  for (const [name, mime] of [["IMG_5.JPG", "image/jpeg"], ["shot.png", "image/png"], ["odd.heic", "image/jpeg"]]) {
    const bytes = new TextEncoder().encode(`not converted: ${name}`);
    const { fin, body } = await transfer(bytes, name, mime, `c-plain-${name}`);
    expect(fin.status).toBe(200);
    expect(body.original).toBeUndefined();
    expect(body).toMatchObject({ name, mime, size: bytes.byteLength });
    const back = new Uint8Array(await (await http.fetch(`/upload/${body.uploadId}`)).arrayBuffer());
    expect(sha(back)).toBe(sha(bytes));
  }
});
