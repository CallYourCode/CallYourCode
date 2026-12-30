/* THE HEIC CONVERSION ITSELF, on its own thread (see chat/heic.ts for why and
 * for the limits it is handed).
 *
 * One job per message: read the stored original, check it is a HEIF file at
 * all, parse the container, check the primary image's size, and only then
 * decode its pixels (transformations applied: libheif turns irot/imir into an
 * upright image, so the JPEG needs no Orientation tag and carries none), encode
 * a JPEG and write it 0600 at `dest`. The answer is {ok, width, height, bytes}
 * or {ok: false, error} in words the bubble can show. Nothing here touches the
 * original.
 *
 * libheif-js (WASM, LGPL-3.0) and jpeg-js (BSD-3-Clause) are pinned in
 * package.json; neither runs an install script, neither reaches the network.
 */

import libheif, { type HeifImage } from "libheif-js/wasm-bundle.js";
import { encode } from "jpeg-js";
import { writePrivate } from "../../../shared/runfiles.ts";

declare const self: Worker;

export type HeicJob = { src: string; dest: string; maxPixels: number; quality: number };
export type HeicAnswer =
  | { ok: true; width: number; height: number; bytes: number; decodeMs: number; encodeMs: number }
  | { ok: false; error: string };

/* The brands of an HEVC-coded HEIF still or sequence (and the two generic HEIF
 * brands iPhones list beside them). Anything else is not a HEIC, whatever its
 * name says, and is refused before libheif is asked to parse it. */
const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs",
  "mif1", "msf1"]);

function brandsOf(b: Uint8Array): string[] {
  if (b.length < 16) return [];
  const ascii = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (ascii(4) !== "ftyp") return [];
  const size = Math.min(b.length, (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0);
  const out = [ascii(8)];
  for (let at = 16; at + 4 <= size; at += 4) out.push(ascii(at));
  return out;
}

/* libheif-js reports why a parse failed only on console.log; the words are
 * taken for the answer instead of being lost in the engine's output. */
function capturingLog<T>(f: () => T): { value: T; said: string } {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  try {
    return { value: f(), said: lines.join("; ") };
  } finally {
    console.log = log;
  }
}

async function convert(job: HeicJob): Promise<HeicAnswer> {
  const bytes = new Uint8Array(await Bun.file(job.src).arrayBuffer());
  const brands = brandsOf(bytes);
  if (!brands.some((b) => HEIF_BRANDS.has(b))) {
    return { ok: false, error: "this file is named or typed as HEIC but is not a HEIC/HEIF image" };
  }
  const decoder = new libheif.HeifDecoder();
  const parsed = capturingLog(() => decoder.decode(bytes));
  const images: HeifImage[] = parsed.value;
  try {
    if (!images.length) {
      return { ok: false, error: "the HEIC photo could not be read" +
        (parsed.said ? ` (${parsed.said.replace(/^Could not parse HEIF file\s*/, "").replace(/\s+/g, " ")
          .trim().slice(0, 160)})` : "") };
    }
    const primary = images.find((i) => libheif.heif_image_handle_is_primary_image(i.handle)) ?? images[0];
    const width = primary.get_width();
    const height = primary.get_height();
    /* THE SIZE IS CHECKED BEFORE ANY PIXEL EXISTS. The container says how big
     * the picture is; an 80 MP image in an 18 KB file is a few lines of
     * metadata until display() is called, and then it is a gigabyte. */
    if (!(width > 0 && height > 0) || width > 65535 || height > 65535) {
      return { ok: false, error: `the HEIC photo reports an impossible size (${width} x ${height})` };
    }
    if (width * height > job.maxPixels) {
      const mp = (n: number) => Math.round(n / 1e6);
      return { ok: false, error: `the HEIC photo is ${width} x ${height} (${mp(width * height)} MP), ` +
        `over the ${mp(job.maxPixels)} MP this engine converts` };
    }
    const t0 = performance.now();
    const data = new Uint8ClampedArray(width * height * 4);
    const shown = await new Promise<boolean>((resolve) =>
      primary.display({ data, width, height }, (out) => resolve(!!out)));
    if (!shown) return { ok: false, error: "the HEIC photo's pixels could not be decoded" };
    const t1 = performance.now();
    const jpeg = encode({ data, width, height }, job.quality);
    const t2 = performance.now();
    await writePrivate(job.dest, jpeg.data);
    return { ok: true, width, height, bytes: jpeg.data.byteLength,
      decodeMs: Math.round(t1 - t0), encodeMs: Math.round(t2 - t1) };
  } finally {
    for (const i of images) i.free();
    if (decoder.decoder) libheif.heif_context_free(decoder.decoder);
  }
}

self.onmessage = (ev: MessageEvent<HeicJob>) => {
  convert(ev.data).then(
    (answer) => postMessage(answer),
    (e: unknown) => postMessage({ ok: false, error: "the HEIC conversion failed: " +
      String((e as Error)?.message ?? e).slice(0, 160) } satisfies HeicAnswer),
  );
};
