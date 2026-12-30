/* THE HEIC CONVERTER (chat/heic.ts, chat/heic-worker.ts), on real HEIC files.
 *
 * The fixtures (src/fixtures/heic, see its README) are HEVC-coded HEIF stills
 * made by libheif + x265, not mocks. Each one is drawn as what the person
 * should SEE: red top-left, green top-right, blue bottom-left, white
 * bottom-right. The stored pixels are that picture turned by the inverse of
 * the photo's orientation, with libheif's irot/imir boxes (and an EXIF
 * Orientation tag, as an iPhone writes) saying how to turn it back. So a JPEG
 * that shows those four colours in those four places, at the displayed size,
 * was oriented right; one rotated twice or not at all shows them elsewhere.
 *
 *   bun test agent-engine/src/chat/heic.test.ts
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "jpeg-js";
import { convertHeic, heicMime, heicQueueState, heicRefusalText, heicSupported, heicViewName, isHeicUpload,
  releaseHeicWorker, HEIC_MAX_PIXELS } from "./heic.ts";

const FIX = join(import.meta.dir, "../fixtures/heic");
const dir = await mkdtemp(join(tmpdir(), "cyc-heic-"));
afterAll(async () => {
  releaseHeicWorker();
  await rm(dir, { recursive: true, force: true });
});

type Manifest = { name: string; sha256: string; bytes: number; displayed: [number, number] | null; orientation: number | null }[];
const manifest = (await Bun.file(join(FIX, "manifest.json")).json()) as Manifest;
const sha = async (p: string) => new Bun.CryptoHasher("sha256").update(await Bun.file(p).bytes()).digest("hex");

/** The colour at a fraction of the picture, as [r, g, b]. */
function at(img: { data: Uint8Array; width: number; height: number }, fx: number, fy: number) {
  const i = (Math.floor(img.height * fy) * img.width + Math.floor(img.width * fx)) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
}
const near = (got: number[], want: number[]) => got.every((v, i) => Math.abs(v - want[i]) <= 45);
const RED = [220, 30, 30], GREEN = [30, 200, 40], BLUE = [30, 40, 220], WHITE = [235, 235, 235];

test("only HEIC/HEIF is taken for conversion, by type, or by name when the type says nothing", () => {
  expect(isHeicUpload("image/heic", "x.bin")).toBe(true);
  expect(isHeicUpload("image/HEIF; charset=binary", "x")).toBe(true);
  expect(isHeicUpload("image/heic-sequence", "x")).toBe(true);
  expect(isHeicUpload("", "IMG_1.HEIC")).toBe(true);
  expect(isHeicUpload("application/octet-stream", "IMG_1.heif")).toBe(true);
  // a type that says what it is wins over the name
  expect(isHeicUpload("image/jpeg", "IMG_1.heic")).toBe(false);
  expect(isHeicUpload("image/png", "shot.png")).toBe(false);
  expect(isHeicUpload("", "notes.txt")).toBe(false);
  expect(heicViewName("IMG_0001.HEIC")).toBe("IMG_0001.jpg");
  expect(heicViewName("a.b.heif")).toBe("a.b.jpg");
  expect(heicViewName(".heic")).toBe("image.jpg");
  expect(heicMime("", "x.HEIF")).toBe("image/heif");
  expect(heicMime("application/octet-stream", "x.heic")).toBe("image/heic");
  expect(heicMime("image/heic-sequence", "x")).toBe("image/heic-sequence");
});

test("the converter's packages resolve from this engine's own node_modules", () => {
  expect(heicSupported()).toBe(true);
});

for (const m of manifest.filter((x) => x.orientation !== null && x.name.startsWith("o"))) {
  test(`orientation ${m.orientation}: the JPEG is upright at the displayed size and the original is untouched`, async () => {
    const src = join(FIX, m.name);
    const dest = join(dir, m.name + ".jpg");
    const r = await convertHeic(src, dest);
    expect(r).toMatchObject({ ok: true, width: m.displayed![0], height: m.displayed![1] });
    const jpg = await Bun.file(dest).bytes();
    expect(jpg[0] === 0xff && jpg[1] === 0xd8, "not a JPEG").toBe(true);
    // no EXIF (so no Orientation tag a viewer would apply a second time)
    expect(Buffer.from(jpg).includes(Buffer.from("Exif\0\0"))).toBe(false);
    const img = decode(jpg, { useTArray: true });
    expect([img.width, img.height]).toEqual(m.displayed!);
    expect(near(at(img, 0.25, 0.25), RED), `top-left ${at(img, 0.25, 0.25)}`).toBe(true);
    expect(near(at(img, 0.75, 0.25), GREEN), `top-right ${at(img, 0.75, 0.25)}`).toBe(true);
    expect(near(at(img, 0.25, 0.75), BLUE), `bottom-left ${at(img, 0.25, 0.75)}`).toBe(true);
    expect(near(at(img, 0.75, 0.75), WHITE), `bottom-right ${at(img, 0.75, 0.75)}`).toBe(true);
    expect(await sha(src)).toBe(m.sha256);
    expect((await Bun.file(dest).stat()).mode & 0o777).toBe(0o600);
  });
}

test("a truncated HEIC is refused in plain words, before the decoder reads it, and leaves no JPEG behind", async () => {
  const dest = join(dir, "truncated.jpg");
  const r = await convertHeic(join(FIX, "truncated.heic"), dest);
  expect(r).toMatchObject({ ok: false, reason: "unreadable" });
  expect(heicRefusalText(r)).toBe("this HEIC photo could not be read; it may be damaged or incomplete");
  expect(await Bun.file(dest).exists()).toBe(false);
});

test("a file named .heic that is not HEIF is refused before the decoder parses it", async () => {
  const r = await convertHeic(join(FIX, "not-heif.heic"), join(dir, "nh.jpg"));
  expect(r).toMatchObject({ ok: false, reason: "not-heif" });
  expect(heicRefusalText(r)).toBe("this file is named or typed as HEIC but is not a HEIC photo");
});

test("an 80 MP HEIC in an 18 KB file is refused from its coded stream, before any pixel is allocated", async () => {
  const before = process.memoryUsage().rss;
  const t0 = performance.now();
  const r = await convertHeic(join(FIX, "huge-flat.heic"), join(dir, "huge.jpg"));
  const ms = performance.now() - t0;
  expect(r).toMatchObject({ ok: false, reason: "too-big", mp: 80_000_000 });
  expect(heicRefusalText(r)).toBe(`this HEIC photo decodes to 80 MP, over the ${HEIC_MAX_PIXELS / 1e6} MP the engine converts`);
  // decoding it would take about a gigabyte and seconds; the refusal takes neither
  expect(ms).toBeLessThan(3000);
  expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
  expect(await Bun.file(join(dir, "huge.jpg")).exists()).toBe(false);
});

/* THE VERIFIER'S FILE (photo-heic verification, 2026-12-30): huge-flat.heic's
 * 80 MP stream with its `ispe` patched to say 100 x 80. libheif and its own
 * size limit both believe the claim; before the coded-stream budget it was
 * decoded in full (660 MB) and the worker died, and the bubble showed a slice
 * of the decoder's minified source as the reason. */
test("a file claiming 100 x 80 over an 80 MP stream is refused from the stream, early, small, in plain words; the next photo converts", async () => {
  const before = process.memoryUsage().rss;
  let peak = before;
  const t = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
  const t0 = performance.now();
  const r = await convertHeic(join(FIX, "lie-small-80mp.heic"), join(dir, "lie.jpg"));
  const ms = performance.now() - t0;
  clearInterval(t);
  expect(r).toMatchObject({ ok: false, reason: "too-big", mp: 80_000_000 });
  expect(heicRefusalText(r)).toBe("this HEIC photo decodes to 80 MP, over the 50 MP the engine converts");
  expect(ms).toBeLessThan(2000);
  expect(peak - before).toBeLessThan(150 * 1024 * 1024);
  expect(await Bun.file(join(dir, "lie.jpg")).exists()).toBe(false);
  // the converter is not poisoned: the very next photo converts in the same worker
  expect(heicQueueState().worker).toBe(true);
  const next = await convertHeic(join(FIX, "o6.heic"), join(dir, "after-lie.jpg"));
  expect(next).toMatchObject({ ok: true, width: 48, height: 64 });
});

test("no refusal ever carries decoder text, source, a stack or a path", async () => {
  const words = /^[a-z][a-zA-Z0-9 ;,.']*$/;
  for (const n of ["truncated.heic", "not-heif.heic", "huge-flat.heic", "lie-small-80mp.heic"]) {
    const r = await convertHeic(join(FIX, n), join(dir, `w-${n}.jpg`));
    expect(r.ok).toBe(false);
    const said = heicRefusalText(r);
    expect(said, `${n}: ${said}`).toMatch(words);
    if (!r.ok && r.detail) expect(said).not.toContain(r.detail);
  }
  // a thread that died is worded the same fixed way, whatever it threw
  expect(heicRefusalText({ ok: false, reason: "converter-failed", detail: "worker RangeError" }))
    .toBe("the engine's HEIC converter failed on this photo");
  expect(heicRefusalText({ ok: false, reason: "timeout" }))
    .toBe("converting this HEIC photo took longer than 90 s and was stopped");
});

test("a tiled HEIC (the iPhone layout) converts upright at its displayed size", async () => {
  const r = await convertHeic(join(FIX, "grid-o6.heic"), join(dir, "grid.jpg"));
  expect(r).toMatchObject({ ok: true, width: 190, height: 250 });
  const img = decode(await Bun.file(join(dir, "grid.jpg")).bytes(), { useTArray: true });
  expect([img.width, img.height]).toEqual([190, 250]);
  expect(near(at(img, 0.25, 0.25), RED) && near(at(img, 0.75, 0.25), GREEN) &&
    near(at(img, 0.25, 0.75), BLUE) && near(at(img, 0.75, 0.75), WHITE)).toBe(true);
});

/* 192 tiles of 512 x 512 decode 50.3 MP for the 48.8 MP shown: the coded
 * budget allows that overhang, so the camera's own largest photo, rotated,
 * still converts. */
test("a rotated 48 MP tiled HEIC still converts, upright at 6048 x 8064", async () => {
  const r = await convertHeic(join(FIX, "grid-48mp-o6.heic"), join(dir, "grid48.jpg"));
  expect(r).toMatchObject({ ok: true, width: 6048, height: 8064 });
  const img = decode(await Bun.file(join(dir, "grid48.jpg")).bytes(),
    { useTArray: true, maxResolutionInMP: 60, maxMemoryUsageInMB: 1024 });
  expect(near(at(img, 0.25, 0.25), RED) && near(at(img, 0.75, 0.25), GREEN) &&
    near(at(img, 0.25, 0.75), BLUE) && near(at(img, 0.75, 0.75), WHITE)).toBe(true);
}, 30_000);

test("a stored file over the byte limit is refused without being read", async () => {
  const r = await convertHeic(join(FIX, "o1.heic"), join(dir, "big.jpg"), { maxBytes: 100 });
  expect(r).toMatchObject({ ok: false, reason: "too-many-bytes", mb: 0, limitMb: 0 });
  expect(heicRefusalText(r)).toBe("this HEIC file is 0 MB, over the 0 MB the engine converts");
  const gone = await convertHeic(join(dir, "nope.heic"), join(dir, "nope.jpg"));
  expect(gone).toMatchObject({ ok: false, reason: "gone" });
  expect(heicRefusalText(gone)).toBe("the stored HEIC photo is gone");
});

test("conversions run one at a time, in the order asked, and every one answers", async () => {
  const names = ["o1.heic", "truncated.heic", "o6.heic", "o3.heic"];
  const jobs = names.map((n, i) => convertHeic(join(FIX, n), join(dir, `q${i}.jpg`)));
  expect(heicQueueState().waiting).toBe(names.length);
  const out = await Promise.all(jobs);
  expect(out.map((r) => r.ok)).toEqual([true, false, true, true]);
  // each waited at least as long as everything ahead of it ran
  let ahead = 0;
  for (const r of out) {
    expect(r.waitedMs).toBeGreaterThanOrEqual(ahead - 5);
    ahead += r.ms;
  }
  expect(heicQueueState().waiting).toBe(0);
  expect(heicQueueState().worker).toBe(true);
  releaseHeicWorker();
  expect(heicQueueState().worker).toBe(false);
  // a fresh worker comes up for the next job
  expect((await convertHeic(join(FIX, "o5.heic"), join(dir, "again.jpg"))).ok).toBe(true);
  expect((await readdir(dir)).filter((n) => n.startsWith("q")).sort()).toEqual(["q0.jpg", "q2.jpg", "q3.jpg"]);
});
