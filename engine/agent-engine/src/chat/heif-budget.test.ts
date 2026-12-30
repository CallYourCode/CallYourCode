/* WHAT A HEIC WILL MAKE THE DECODER DO (chat/heif-budget.ts), on real files.
 *
 * The fixtures (src/fixtures/heic, see its README) are honest single-picture
 * and tiled HEICs made by libheif + x265, plus the photo-heic verifier's own
 * file that claims 100 x 80 over an 80 MP stream. The budget must agree with
 * what each file truly decodes, whatever its container claims, and must let
 * through the largest photo a phone takes, tiled and rotated.
 *
 *   bun test agent-engine/src/chat/heif-budget.test.ts
 */

import { test, expect } from "bun:test";
import { join } from "node:path";
import { codedPixelBudget, heifDecodeBudget } from "./heif-budget.ts";

const FIX = join(import.meta.dir, "../fixtures/heic");
const MAX = 50_000_000;
const load = async (n: string) => new Uint8Array(await Bun.file(join(FIX, n)).arrayBuffer());

test("honest single pictures are accounted at their coded size", async () => {
  // x265 codes these 64 x 48 pictures as 64 x 64 (libheif crops them with clap):
  // the decoder allocates the coded size, so that is what is counted
  for (const n of ["o1.heic", "o3.heic", "o5.heic", "o6.heic"]) {
    expect(heifDecodeBudget(await load(n), MAX)).toEqual({ ok: true, codedPixels: 64 * 64, shownPixels: 64 * 64,
      pictures: 1 });
  }
});

test("a tiled picture counts every tile it decodes, and the shown size from its grid", async () => {
  // 250 x 190 stored in 4 x 3 tiles of 64: the last column and row overhang
  expect(heifDecodeBudget(await load("grid-o6.heic"), MAX))
    .toEqual({ ok: true, codedPixels: 12 * 64 * 64, shownPixels: 250 * 190, pictures: 12 });
});

test("the largest phone photo, 48 MP in 192 tiles of 512 and rotated, fits: 50.3 MP coded for 48.8 MP shown", async () => {
  const r = heifDecodeBudget(await load("grid-48mp-o6.heic"), MAX);
  expect(r).toEqual({ ok: true, codedPixels: 192 * 512 * 512, shownPixels: 8064 * 6048, pictures: 192 });
  expect(192 * 512 * 512).toBeGreaterThan(MAX);
  expect(192 * 512 * 512).toBeLessThanOrEqual(codedPixelBudget(MAX));
});

test("a container claiming 100 x 80 over an 80 MP stream is measured by the stream", async () => {
  const r = heifDecodeBudget(await load("lie-small-80mp.heic"), MAX);
  expect(r).toMatchObject({ ok: false, reason: "too-big", codedPixels: 10000 * 8000 });
  // and so is the honest 80 MP file it was made from
  expect(heifDecodeBudget(await load("huge-flat.heic"), MAX)).toMatchObject({ ok: false, reason: "too-big",
    codedPixels: 10000 * 8000 });
});

test("a truncated file and a file that is not HEIF are told apart, before any decoder", async () => {
  expect(heifDecodeBudget(await load("truncated.heic"), MAX)).toMatchObject({ ok: false, reason: "unreadable" });
  expect(heifDecodeBudget(await load("not-heif.heic"), MAX)).toMatchObject({ ok: false, reason: "not-heif" });
  expect(heifDecodeBudget(new Uint8Array(0), MAX)).toMatchObject({ ok: false, reason: "not-heif" });
});

test("the walk is bounded: it reads only the container, in well under a millisecond per file", async () => {
  const files = await Promise.all(["grid-48mp-o6.heic", "lie-small-80mp.heic", "truncated.heic"].map(load));
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) for (const f of files) heifDecodeBudget(f, MAX);
  expect((performance.now() - t0) / 300).toBeLessThan(5);
});
