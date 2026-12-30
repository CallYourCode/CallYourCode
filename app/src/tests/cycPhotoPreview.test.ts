import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
vi.hoisted(() => {
  (globalThis as any).indexedDB = {open: () => ({})};
});
const {imageBlob} = vi.hoisted(() => ({imageBlob: vi.fn()}));
vi.mock('../features/media/resolveImage', async (orig) => ({
  ...(await orig<typeof import('../features/media/resolveImage')>()),
  resolveImageBlob: imageBlob,
  resolveImageSource: vi.fn(async (w: {key: string}) => ({
    src: `orig:${w.key}`,
    how: 'cache',
    minted: false
  }))
}));
import {fullRes} from '../features/media/fullRes';
import {previewOf, resetPreviewCache, canPreview} from '../features/media/preview';
import {setTunnelSrc} from '../features/media/mediaBox';
import {
  abandonLocalUpload,
  engineCopyReady,
  noEngineCopy,
  pendingLocalSrc,
  rememberLocalUpload,
  localUploadUrl,
  settleLocalUpload,
  __localUploadStats
} from '../features/composer/localUploadUrls';

// Chat photos and composer chips paint previews scaled to their box, made one
// full-size decode at a time; the original stays what the viewer opens.

let decoded: Blob[] = [];
let drawn: {w: number; h: number}[] = [];
let inFlight = 0;
let peak = 0;
beforeEach(() => {
  decoded = [];
  drawn = [];
  inFlight = 0;
  peak = 0;
  resetPreviewCache();
  imageBlob.mockReset();
  let n = 0;
  (URL as any).createObjectURL = vi.fn(
    (b: Blob) => `blob:t${++n}:${b instanceof File ? b.name : 'preview'}`
  );
  (URL as any).revokeObjectURL = vi.fn();
  (globalThis as any).createImageBitmap = vi.fn(async (b: Blob) => {
    decoded.push(b);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    const name = (b as File).name ?? '';
    if (name.includes('tiny')) return {width: 200, height: 150, close: vi.fn()};
    const portrait = name.includes('portrait');
    return {width: portrait ? 3024 : 4032, height: portrait ? 4032 : 3024, close: vi.fn()};
  });
  (globalThis as any).OffscreenCanvas = class {
    constructor(
      public width: number,
      public height: number
    ) {
      drawn.push({w: width, h: height});
    }
    getContext() {
      return {drawImage: vi.fn(), imageSmoothingQuality: ''};
    }
    convertToBlob(o: {type: string}) {
      return Promise.resolve(new Blob(['p'], {type: o.type}));
    }
  };
});
afterEach(() => {
  delete (globalThis as any).createImageBitmap;
  delete (globalThis as any).OffscreenCanvas;
});

describe('the full-resolution queue', () => {
  test('runs jobs one at a time, in order, and a job that throws synchronously stops nothing', async () => {
    const order: string[] = [];
    const a = fullRes(() => {
      throw new Error('sync');
    });
    const b = fullRes(async () => {
      order.push('b');
      return 2;
    });
    const c = fullRes(
      () => order.push('c'),
      () => true
    );
    const d = fullRes(async () => (order.push('d'), 4));
    await expect(a).rejects.toThrow('sync');
    expect(await b).toBe(2);
    expect(await c).toBeUndefined();
    expect(await d).toBe(4);
    expect(order).toEqual(['b', 'd']);
  });
});

describe('previews', () => {
  const photo = (name: string) => new File(['x'], name, {type: 'image/jpeg'});
  test('31 previews decode one at a time and are scaled to the box, never above the original', async () => {
    const files = Array.from({length: 31}, (_, i) =>
      photo(i % 3 === 2 ? `p${i}-portrait.jpg` : `p${i}.jpg`)
    );
    const out = await Promise.all(
      files.map((f, i) => previewOf(`k${i}`, async () => f, {w: 107, h: 107, fit: 'cover'}))
    );
    expect(peak).toBe(1);
    expect(decoded).toEqual(files);
    // cover 107 px: short side >= 107, long side the 256 bucket
    expect(drawn.every((d) => Math.max(d.w, d.h) === 256 && Math.min(d.w, d.h) === 192)).toBe(true);
    expect(out.map((p) => [p!.width, p!.height])).toEqual(
      files.map((f) => (f.name.includes('portrait') ? [3024, 4032] : [4032, 3024]))
    );
  });
  test('one preview per source and box size; a box no smaller than the photo keeps the original', async () => {
    const f = photo('a.jpg');
    const [x, y] = await Promise.all([
      previewOf('a', async () => f, {w: 300, h: 300, fit: 'cover'}),
      previewOf('a', async () => f, {w: 300, h: 300, fit: 'cover'})
    ]);
    expect(x).toBe(y);
    expect(decoded).toHaveLength(1);
    const tiny = photo('tiny.jpg');
    const kept = await previewOf('t', async () => tiny, {w: 300, h: 300, fit: 'cover'});
    expect(kept).toEqual({blob: null, width: 200, height: 150});
  });
  test('GIF and SVG keep their originals', () => {
    expect(canPreview('image/gif')).toBe(false);
    expect(canPreview('image/svg+xml')).toBe(false);
    expect(canPreview('image/jpeg')).toBe(true);
  });
  test('a preview nobody wants any more is skipped without decoding', async () => {
    const f = photo('gone.jpg');
    expect(
      await previewOf(
        'g',
        async () => f,
        {w: 84, h: 84, fit: 'cover'},
        () => true
      )
    ).toBeUndefined();
    expect(decoded).toHaveLength(0);
  });
});

describe('chat photos', () => {
  const box = () => {
    const holder = document.createElement('div');
    holder.className = 'cyc-media-box';
    const img = document.createElement('img');
    img.className = 'cyc-still';
    holder.append(img);
    document.body.append(holder);
    return img;
  };
  test('a just-sent photo paints a preview of its picked file; its original URL stays for the viewer', async () => {
    const f = new File(['x'], 'IMG_1.JPG', {type: 'image/jpeg'});
    rememberLocalUpload('key-1', f);
    const original = localUploadUrl('key-1')!;
    const img = box();
    setTunnelSrc(img, original, {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() => expect(img.src).toMatch(/preview$/));
    expect(decoded).toEqual([f]);
    expect(img.dataset.cycSrc).toBe(original);
    expect(localUploadUrl('key-1')).toBe(original);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(original);
  });
  test('a photo from history previews the original bytes from the cache or wire', async () => {
    const bytes = new File(['y'], 'h.jpg', {type: 'image/jpeg'});
    imageBlob.mockResolvedValue(bytes);
    const img = box();
    setTunnelSrc(img, 'http://127.0.0.1:1/upload/x', {w: 960, h: 1772, fit: 'contain'});
    await vi.waitFor(() => expect(img.src).toMatch(/preview$/));
    expect(imageBlob).toHaveBeenCalledWith('http://127.0.0.1:1/upload/x', expect.anything());
    expect(decoded).toEqual([bytes]);
  });
  test('history photo, wire never up: the tap-to-load card, not a blank tile; gone: the failure path', async () => {
    const {ImageResolveError} = await import('../features/media/resolveImage');
    imageBlob.mockRejectedValueOnce(
      new ImageResolveError('wire-down', 'http://127.0.0.1:1/upload/w')
    );
    const img = box();
    setTunnelSrc(img, 'http://127.0.0.1:1/upload/w', {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() => expect(img.parentElement!.querySelector('.cyc-media-tap')).toBeTruthy());
    imageBlob.mockRejectedValueOnce(
      new ImageResolveError('gone', 'http://127.0.0.1:1/upload/g', 404)
    );
    const gone = box();
    const errored = vi.fn();
    gone.addEventListener('error', errored);
    setTunnelSrc(gone, 'http://127.0.0.1:1/upload/g', {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() => expect(errored).toHaveBeenCalled());
    expect(gone.dataset.cycMediaUrl).toBe('http://127.0.0.1:1/upload/g');
    expect(decoded).toHaveLength(0);
  });
  test('a row rebuilt while its preview is on the way never leaves the box pulsing', async () => {
    let finish!: (b: Blob) => void;
    imageBlob.mockReturnValueOnce(new Promise<Blob>((r) => (finish = r)));
    const fresh = box();
    const holder = fresh.parentElement!;
    setTunnelSrc(fresh, 'http://127.0.0.1:1/upload/c', {w: 320, h: 320, fit: 'cover'});
    expect(holder.className).toMatch(/cyc-media-pulse/);
    // carryStillImages: an older, already painted <img> takes this box
    const old = document.createElement('img');
    old.className = 'cyc-still';
    fresh.replaceWith(old);
    finish(new File(['z'], 'c.jpg', {type: 'image/jpeg'}));
    await vi.waitFor(() => expect(fresh.src).toMatch(/preview$/));
    expect(holder.className).not.toMatch(/cyc-media-pulse/);
    expect(holder.style.backgroundColor).toBe('');
  });
  test('a photo whose preview cannot be made says so; its original is never painted in its place', async () => {
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      throw new DOMException('cannot decode', 'InvalidStateError');
    });
    const f = new File(['x'], 'IMG_9.JPG', {type: 'image/jpeg'});
    rememberLocalUpload('key-9', f, {pending: true});
    const original = localUploadUrl('key-9')!;
    const img = box();
    setTunnelSrc(img, original, {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() =>
      expect(img.parentElement!.querySelector('.cyc-media-gone-undecodable')).toBeTruthy()
    );
    expect(img.getAttribute('src')).toBeNull();
    expect(img.classList.contains('cyc-off')).toBe(true);
    expect(img.parentElement!.textContent).toContain("This image can't be shown here");
  });
  // A HEIC sent as its original to an engine that converts it, in a browser
  // that cannot decode HEIC: the pending tile waits (pulsing) for the engine's
  // JPEG, named the moment that file's own upload finished, instead of saying
  // a photo that is on its way cannot be shown.
  test("a pending HEIC this browser cannot decode pulses, then paints the engine's JPEG of it", async () => {
    (globalThis as any).createImageBitmap = vi.fn(async (b: Blob) => {
      if (b.type === 'image/heic') throw new DOMException('cannot decode', 'InvalidStateError');
      decoded.push(b);
      return {width: 1600, height: 1200, close: vi.fn()};
    });
    const jpeg = new File(['j'], 'IMG_6.jpg', {type: 'image/jpeg'});
    imageBlob.mockResolvedValue(jpeg);
    const f = new File(['h'], 'IMG_6.HEIC', {type: 'image/heic'});
    rememberLocalUpload('key-h', f, {pending: true});
    const img = box();
    const holder = img.parentElement!;
    setTunnelSrc(img, localUploadUrl('key-h')!, {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() => expect(__localUploadStats().waiting).toBe(1));
    expect(holder.className).toMatch(/cyc-media-pulse/);
    expect(holder.querySelector('.cyc-media-gone')).toBeNull();
    engineCopyReady('key-h', 'http://127.0.0.1:1/upload/jpg-6');
    await vi.waitFor(() => expect(img.src).toMatch(/preview$/));
    expect(imageBlob).toHaveBeenCalledWith('http://127.0.0.1:1/upload/jpg-6', expect.anything());
    expect(decoded).toEqual([jpeg]);
    expect(img.dataset.cycSrc).toBe('http://127.0.0.1:1/upload/jpg-6');
    expect(holder.querySelector('.cyc-media-gone')).toBeNull();
    expect(__localUploadStats().waiting).toBe(0);
    settleLocalUpload('key-h');
  });
  test('a pending HEIC whose send lets go before any JPEG says it cannot be shown', async () => {
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      throw new DOMException('cannot decode', 'InvalidStateError');
    });
    rememberLocalUpload('key-x', new File(['h'], 'IMG_X.HEIC', {type: 'image/heic'}), {pending: true});
    const img = box();
    setTunnelSrc(img, localUploadUrl('key-x')!, {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() => expect(__localUploadStats().waiting).toBe(1));
    settleLocalUpload('key-x'); // cancelled, or refused
    await vi.waitFor(() =>
      expect(img.parentElement!.querySelector('.cyc-media-gone-undecodable')).toBeTruthy()
    );
    expect(__localUploadStats().waiting).toBe(0);
  });
  test('a refused pending HEIC (no engine copy coming) says it cannot be shown, also when painted after the refusal', async () => {
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      throw new DOMException('cannot decode', 'InvalidStateError');
    });
    rememberLocalUpload('key-r415', new File(['h'], 'PANO.HEIC', {type: 'image/heic'}), {pending: true});
    const before = box();
    setTunnelSrc(before, localUploadUrl('key-r415')!, {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() => expect(__localUploadStats().waiting).toBe(1));
    noEngineCopy('key-r415'); // the engine refused it (415)
    await vi.waitFor(() =>
      expect(before.parentElement!.querySelector('.cyc-media-gone-undecodable')).toBeTruthy()
    );
    // the failed bubble's row rebuilt: a fresh tile does not start a wait nobody ends
    const after = box();
    setTunnelSrc(after, localUploadUrl('key-r415')!, {w: 320, h: 320, fit: 'cover'});
    await vi.waitFor(() =>
      expect(after.parentElement!.querySelector('.cyc-media-gone-undecodable')).toBeTruthy()
    );
    expect(__localUploadStats().waiting).toBe(0);
    settleLocalUpload('key-r415');
  });
  // After a reload a pending album paints before its files are read back from
  // the vault, and a reused row is never repainted by later renders: the tile
  // has to paint the file itself when it is there (verifier B1: 53 tiles black
  // or broken until delivery).
  test('a pending photo whose file is already back paints even if its row joins the document later', async () => {
    const f = new File(['x'], 'IMG_L.JPG', {type: 'image/jpeg'});
    rememberLocalUpload('key-l', f, {pending: true});
    const holder = document.createElement('div');
    holder.className = 'cyc-media-box';
    const img = document.createElement('img');
    img.className = 'cyc-still';
    holder.append(img);
    setTunnelSrc(img, pendingLocalSrc('key-l'), {w: 320, h: 320, fit: 'cover'});
    await Promise.resolve();
    document.body.append(holder);
    await vi.waitFor(() => expect(img.src).toMatch(/preview$/));
    expect(decoded).toEqual([f]);
  });
  test('a resumed pending photo pulses, then paints its local preview by itself when its file is back', async () => {
    const img = box();
    const holder = img.parentElement!;
    setTunnelSrc(img, pendingLocalSrc('key-r'), {w: 320, h: 320, fit: 'cover'});
    expect(holder.className).toMatch(/cyc-media-pulse/);
    expect(img.getAttribute('src')).toBeNull();
    expect(decoded).toHaveLength(0);
    const f = new File(['x'], 'IMG_R.JPG', {type: 'image/jpeg'});
    rememberLocalUpload('key-r', f, {pending: true});
    await vi.waitFor(() => expect(img.src).toMatch(/preview$/));
    expect(decoded).toEqual([f]);
    expect(img.dataset.cycSrc).toBe(localUploadUrl('key-r'));
    expect(holder.className).not.toMatch(/cyc-media-pulse/);
    expect(__localUploadStats().waiting).toBe(0);
  });
  test("a pending photo whose upload already finished paints the engine's copy it is pointed to", async () => {
    const bytes = new File(['e'], 'e.jpg', {type: 'image/jpeg'});
    imageBlob.mockResolvedValue(bytes);
    const img = box();
    setTunnelSrc(img, pendingLocalSrc('key-e'), {w: 320, h: 320, fit: 'cover'});
    abandonLocalUpload('key-e', 'http://127.0.0.1:1/upload/up-E');
    await vi.waitFor(() => expect(img.src).toMatch(/preview$/));
    expect(imageBlob).toHaveBeenCalledWith('http://127.0.0.1:1/upload/up-E', expect.anything());
    expect(img.dataset.cycSrc).toBe('http://127.0.0.1:1/upload/up-E');
  });
  test('a pending photo whose file never comes stops pulsing; one repainted with another source is left alone', async () => {
    const gone = box();
    setTunnelSrc(gone, pendingLocalSrc('key-g'), {w: 320, h: 320, fit: 'cover'});
    const repainted = box();
    setTunnelSrc(repainted, pendingLocalSrc('key-d'), {w: 320, h: 320, fit: 'cover'});
    repainted.dataset.cycSrc = 'blob:another';
    abandonLocalUpload('key-g');
    rememberLocalUpload('key-d', new File(['x'], 'IMG_D.JPG', {type: 'image/jpeg'}), {
      pending: true
    });
    await vi.waitFor(() => expect(gone.parentElement!.className).not.toMatch(/cyc-media-pulse/));
    for (let i = 0; i < 10; i++) await Promise.resolve(); // the waiters' turns have run
    expect(gone.getAttribute('src')).toBeNull();
    expect(repainted.getAttribute('src')).toBeNull();
    expect(decoded).toHaveLength(0);
    expect(__localUploadStats().waiting).toBe(0);
  });
  test('without a box the original is painted, as before', async () => {
    const img = box();
    setTunnelSrc(img, 'http://127.0.0.1:1/upload/y');
    await vi.waitFor(() =>
      expect(img.getAttribute('src')).toBe('orig:http://127.0.0.1:1/upload/y')
    );
    expect(decoded).toHaveLength(0);
  });
});
