import {fullRes} from './fullRes';

// Previews: a photo painted in a small box (a 28 px composer chip, an album
// tile, a bubble) is painted from a copy scaled to that box, never from the
// original. Painted from the original, a browser that decodes at the image's
// own size holds 48 MB per visible 12 MP photo: 31 chips or tiles took the
// WebKit content process past 2 GB in the rig (scratchpad/photo-batch/round2).
// The original stays what is uploaded, opened in the viewer and downloaded;
// a preview is only ever an <img> source.
//
// One preview is made per source and box size: its full-size decode runs on the
// shared full-resolution queue (fullRes.ts), is scaled into a canvas of the
// box's size, read back, and closed. The cache keeps the small preview blobs,
// never URLs: every paint mints its own object URL and revokes it once loaded,
// so dropping a cache entry can never break a tile that is showing.

export type Need = {w: number; h: number; fit: 'cover' | 'contain'};

// A preview's long side is one of these, the smallest that covers the box, so
// nearby box sizes share one preview.
const BUCKETS = [128, 256, 384, 512, 768, 1024, 1536, 2048];
const bucketOf = (px: number) => BUCKETS.find((b) => b >= px) ?? BUCKETS[BUCKETS.length - 1];

// What a preview resolved to: a scaled copy, or null when the original is no
// bigger than the box (it is painted as it is). width/height are the
// original's displayed size (EXIF orientation applied).
export type Preview = {blob: Blob | null; width: number; height: number};

export const dpr = () =>
  Math.min(3, Math.max(1, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1));

// Animated and vector formats keep their original (a scaled copy would freeze
// a GIF and blur an SVG); so does a browser without createImageBitmap.
export function canPreview(type: string): boolean {
  return (
    typeof createImageBitmap === 'function' &&
    /^image\//i.test(type) &&
    !/^image\/(gif|svg\+xml)$/i.test(type)
  );
}

async function bitmapOf(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob, {imageOrientation: 'from-image'});
  } catch (err) {
    if (err instanceof TypeError) return createImageBitmap(blob);
    throw err;
  }
}

async function render(src: Blob, need: Need): Promise<Preview> {
  // A GIF or SVG from the wire keeps its original too.
  if (src.type && /^image\/(gif|svg\+xml)$/i.test(src.type))
    return {blob: null, width: 0, height: 0};
  const bmp = await bitmapOf(src);
  try {
    const W = bmp.width;
    const H = bmp.height;
    if (!W || !H) throw new Error('empty image');
    const s =
      need.fit === 'cover' ? Math.max(need.w / W, need.h / H) : Math.min(need.w / W, need.h / H);
    const long = Math.max(W, H);
    const side = bucketOf(Math.ceil(long * Math.min(1, s)));
    if (side >= long) return {blob: null, width: W, height: H};
    const k = side / long;
    const tw = Math.max(1, Math.round(W * k));
    const th = Math.max(1, Math.round(H * k));
    // PNG keeps a screenshot's edges and any transparency; photos go JPEG.
    const type = /^image\/(png|webp)$/i.test(src.type) ? 'image/png' : 'image/jpeg';
    let out: Blob | null;
    if (typeof OffscreenCanvas === 'function') {
      const c = new OffscreenCanvas(tw, th);
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, 0, 0, tw, th);
      out = await c.convertToBlob({type, quality: 0.88});
    } else {
      const c = document.createElement('canvas');
      c.width = tw;
      c.height = th;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, 0, 0, tw, th);
      out = await new Promise<Blob | null>((r) => c.toBlob(r, type, 0.88));
      c.width = c.height = 0;
    }
    if (!out) throw new Error('canvas read-back failed');
    return {blob: out, width: W, height: H};
  } finally {
    bmp.close();
  }
}

type Entry = {job: Promise<Preview | undefined>; wants: Set<() => boolean>; bytes: number};
const cache = new Map<string, Entry>();
const CACHE_MAX_BYTES = 48 * 1024 * 1024;
let cachedBytes = 0;

function trim(): void {
  for (const [k, e] of cache) {
    if (cachedBytes <= CACHE_MAX_BYTES) break;
    if (!e.bytes) continue; // still being made
    cache.delete(k);
    cachedBytes -= e.bytes;
  }
}

// A stable identity for an in-memory source (a picked File), for cache keys.
const ids = new WeakMap<Blob, string>();
let nextId = 0;
export function blobKey(b: Blob): string {
  let id = ids.get(b);
  if (!id) {
    id = `blob#${++nextId}`;
    ids.set(b, id);
  }
  return id;
}

// The preview of `key` for a box `need`. `source` hands over the original's
// bytes when the job's turn comes; `gone` says this requester no longer wants
// it (the job is skipped only when every requester is gone, and resolves
// undefined). Rejects when the source cannot be read or decoded.
export function previewOf(
  key: string,
  source: () => Promise<Blob>,
  need: Need,
  gone?: () => boolean
): Promise<Preview | undefined> {
  const k = `${key}|${need.fit}|${bucketOf(need.w)}x${bucketOf(need.h)}`;
  const hit = cache.get(k);
  if (hit) {
    cache.delete(k); // most recently used goes last
    cache.set(k, hit);
    hit.wants.add(gone ?? (() => false));
    return hit.job;
  }
  const wants = new Set<() => boolean>([gone ?? (() => false)]);
  const entry: Entry = {job: Promise.resolve(undefined), wants, bytes: 0};
  entry.job = fullRes(
    async () => render(await source(), need),
    () => [...wants].every((w) => w())
  ).then(
    (p) => {
      if (!p) {
        if (cache.get(k) === entry) cache.delete(k);
        return p;
      }
      if (cache.get(k) === entry) {
        entry.bytes = Math.max(1, p.blob?.size ?? 0);
        cachedBytes += entry.bytes;
        trim();
      }
      return p;
    },
    (err: unknown) => {
      if (cache.get(k) === entry) cache.delete(k);
      throw err;
    }
  );
  cache.set(k, entry);
  return entry.job;
}

// Tests only.
export function resetPreviewCache(): void {
  cache.clear();
  cachedBytes = 0;
}
