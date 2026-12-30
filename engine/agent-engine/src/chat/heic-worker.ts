/* THE HEIC CONVERSION ITSELF, on its own thread (see chat/heic.ts for why and
 * for the limits it is handed).
 *
 * One job per message:
 *   1. read the stored original;
 *   2. account for what decoding it will cost from its own coded streams
 *      (chat/heif-budget.ts), and refuse before the decoder sees it if that is
 *      over the limits, or if the file is not one this can account for;
 *   3. read it into a libheif context of our own, with libheif's own size limit
 *      set as well (it checks what the container claims);
 *   4. decode the primary picture, transformations applied (libheif turns
 *      irot/imir into an upright image, so the JPEG needs no Orientation tag and
 *      carries none), checking the decoded plane is exactly the size libheif
 *      reported before a byte of it is copied;
 *   5. encode a JPEG and write it 0600 at `dest`.
 * The answer is {ok, width, height, bytes} or {ok: false, reason} where reason
 * is one of a fixed set of codes: the words the sender reads are chosen from
 * those codes in chat/heic.ts, so no decoder message, stack, source text or
 * path can reach a bubble. `detail` is for the engine's own log only.
 * Nothing here touches the original.
 *
 * libheif-js (WASM, LGPL-3.0) and jpeg-js (BSD-3-Clause) are pinned in
 * package.json; neither runs an install script, neither reaches the network.
 */

import libheif, { type HeifContext, type HeifHandle } from "libheif-js/wasm-bundle.js";
import { encode } from "jpeg-js";
import { writePrivate } from "../../../shared/runfiles.ts";
import { heifDecodeBudget } from "./heif-budget.ts";

declare const self: Worker;

export type HeicJob = { src: string; dest: string; maxPixels: number; quality: number };
export type HeicRefusal = "not-heif" | "unreadable" | "unsupported" | "too-big" | "decode-failed"
  | "converter-failed" | "timeout" | "too-many-bytes" | "gone";
export type HeicAnswer =
  | { ok: true; width: number; height: number; bytes: number; decodeMs: number; encodeMs: number }
  | { ok: false; reason: HeicRefusal; mp?: number; mb?: number; limitMb?: number; detail?: string };

const refuse = (reason: HeicRefusal, detail: string, mp?: number): HeicAnswer =>
  ({ ok: false, reason, detail: detail.replace(/\s+/g, " ").slice(0, 160), ...(mp ? { mp } : {}) });

async function convert(job: HeicJob): Promise<HeicAnswer> {
  const bytes = new Uint8Array(await Bun.file(job.src).arrayBuffer());
  const budget = heifDecodeBudget(bytes, job.maxPixels);
  if (!budget.ok) return refuse(budget.reason, budget.detail, budget.codedPixels);

  const ctx: HeifContext | null = libheif.heif_context_alloc();
  if (!ctx) return refuse("converter-failed", "no heif context");
  const handles: HeifHandle[] = [];
  try {
    libheif._heif_context_set_maximum_image_size_limit(ctx.$$.ptr, Math.floor(Math.sqrt(job.maxPixels)));
    const read = libheif.heif_context_read_from_memory(ctx, bytes);
    if (read.code !== libheif.heif_error_code.heif_error_Ok) return refuse("unreadable", read.message || "read");
    const ids = libheif.heif_js_context_get_list_of_top_level_image_IDs(ctx);
    if (!ids || ids.code || !ids.length) return refuse("unreadable", "no images");
    let primary: HeifHandle | null = null;
    for (let i = 0; i < ids.length; i++) {
      const handle = libheif.heif_js_context_get_image_handle(ctx, ids[i]);
      if (!handle || handle.code) continue;
      handles.push(handle);
      if (!primary || libheif.heif_image_handle_is_primary_image(handle)) primary = handle;
    }
    if (!primary) return refuse("unreadable", "no image handle");
    const width = libheif.heif_image_handle_get_width(primary);
    const height = libheif.heif_image_handle_get_height(primary);
    if (!(width > 0 && height > 0) || width > 65535 || height > 65535) {
      return refuse("unreadable", `impossible size ${width}x${height}`);
    }
    if (width * height > job.maxPixels) return refuse("too-big", `shown ${width}x${height}`, width * height);

    const t0 = performance.now();
    const decoded = libheif.heif_js_decode_image2(primary, libheif.heif_colorspace.heif_colorspace_RGB,
      libheif.heif_chroma.heif_chroma_interleaved_RGBA);
    if (!decoded || decoded.code) return refuse("decode-failed", "decode");
    let data: Uint8ClampedArray | null = null;
    try {
      const plane = decoded.channels.find((c) => c.id === libheif.heif_channel.heif_channel_interleaved);
      const row = width * 4;
      if (!plane || plane.width !== width || plane.height !== height || plane.stride < row ||
        plane.data.length < plane.stride * (height - 1) + row) {
        return refuse("decode-failed", `plane ${plane?.width}x${plane?.height} for ${width}x${height}`);
      }
      data = new Uint8ClampedArray(width * height * 4);
      if (plane.stride === row) data.set(plane.data.subarray(0, row * height));
      else for (let y = 0; y < height; y++) data.set(plane.data.subarray(y * plane.stride, y * plane.stride + row), y * row);
    } finally {
      libheif.heif_image_release(decoded.image);
    }
    const t1 = performance.now();
    const jpeg = encode({ data, width, height }, job.quality);
    const t2 = performance.now();
    await writePrivate(job.dest, jpeg.data);
    return { ok: true, width, height, bytes: jpeg.data.byteLength,
      decodeMs: Math.round(t1 - t0), encodeMs: Math.round(t2 - t1) };
  } finally {
    for (const h of handles) libheif.heif_image_handle_release(h);
    libheif.heif_context_free(ctx);
  }
}

self.onmessage = (ev: MessageEvent<HeicJob>) => {
  convert(ev.data).then(
    (answer) => postMessage(answer),
    (e: unknown) => postMessage(refuse("decode-failed", (e as Error)?.name ?? "error")),
  );
};
