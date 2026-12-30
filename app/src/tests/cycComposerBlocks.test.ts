import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
const {toast, cyclog} = vi.hoisted(() => {
  (globalThis as any).indexedDB = {open: () => ({})};
  return {toast: vi.fn(), cyclog: vi.fn()};
});
vi.mock('../components/widgets', () => ({toast}));
vi.mock('../shared/logging', async (orig) => ({
  ...(await orig<typeof import('../shared/logging')>()),
  cyclog
}));
import {
  createComposerBlocks,
  type ComposerBlocksDeps
} from '../features/composer/components/composerBlocks';
import {setPresentationTheme, themePainterCount} from '../components/presentation';
import {resetPreviewCache} from '../features/media/preview';
import {fullResWaiting} from '../features/media/fullRes';
import {HeicUnconvertible} from '../features/media/heic';

// jsdom's Blob has no arrayBuffer(); read through FileReader as browsers would.
Blob.prototype.arrayBuffer ??= function (this: Blob) {
  return new Promise<ArrayBuffer>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as ArrayBuffer);
    r.onerror = () => rej(r.error);
    r.readAsArrayBuffer(this);
  });
};
beforeEach(() => {
  (URL as any).createObjectURL = vi.fn(() => 'blob:test');
  (URL as any).revokeObjectURL = vi.fn();
  toast.mockClear();
  cyclog.mockClear();
});
function makeBlocks(over: Partial<ComposerBlocksDeps> = {}) {
  const input = document.createElement('div');
  const composerRows = document.createElement('div');
  const btnAttach = document.createElement('button');
  const setEmpty = vi.fn();
  const applyPlaceholder = vi.fn();
  const api = createComposerBlocks({
    input,
    composerRows,
    btnAttach,
    isDisabled: () => false,
    setEmpty,
    applyPlaceholder,
    ...over
  });

  composerRows.append(api.blocksRow, api.blocksThumb);
  return {api, input, composerRows, btnAttach, setEmpty, applyPlaceholder};
}
const png = (name = 'shot.png') => new File(['x'], name, {type: 'image/png'});
const pdf = (name = 'doc.pdf') => new File(['x'], name, {type: 'application/pdf'});
describe('attachments', () => {
  test('an empty composition hides the row', () => {
    const {api} = makeBlocks();
    expect(api.blocksRow.classList.contains('cyc-off')).toBe(true);
    expect(api.blocksRow.children.length).toBe(0);
  });
  test('staging an image renders a chip with a thumbnail and starts the upload', async () => {
    let resolveUpload!: () => void;
    const onStage = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveUpload = res;
        })
    );
    const {api, setEmpty} = makeBlocks({onStage});
    api.stage(png());
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(api.blocksRow.classList.contains('cyc-off')).toBe(false);
    const chip = api.blocksRow.querySelector('.cyc-attach-chip');
    expect(chip).toBeTruthy();
    expect(chip.querySelector('img.cyc-attach-thumb')).toBeTruthy();
    expect(chip.querySelector('.cyc-attach-name').textContent).toBe('shot.png');

    expect(chip.classList.contains('cyc-attach-uploading')).toBe(true);
    resolveUpload();
    await Promise.resolve();
    await Promise.resolve();
    expect(chip.classList.contains('cyc-attach-uploading')).toBe(false);
    expect(api.staged()[0].done).toBe(true);
    expect(setEmpty).toHaveBeenCalled();
  });
  test('a non-image renders the document glyph, no thumbnail', () => {
    const {api} = makeBlocks();
    api.stage(pdf());
    const chip = api.blocksRow.querySelector('.cyc-attach-chip');
    expect(chip.querySelector('img.cyc-attach-thumb')).toBeNull();
    expect(chip.querySelector('.cyc-attach-name').textContent).toBe('doc.pdf');
  });
  test('a page answer is tinted and named by its label, not its file', () => {
    const {api} = makeBlocks();
    api.stage(png('answer.png'), {label: 'Option B', page: 'quiz'});
    const chip = api.blocksRow.querySelector('.cyc-attach-chip');
    expect(chip.classList.contains('cyc-attach-frompage')).toBe(true);
    expect(chip.querySelector('.cyc-attach-name').textContent).toBe('Option B');
    expect(chip.querySelector('.cyc-attach-from').textContent).toBe('quiz');
  });
  test('the remove cross round-trips: chip gone, row hidden again', () => {
    const {api} = makeBlocks();
    api.stage(png());
    const remove = api.blocksRow.querySelector<HTMLElement>('.cyc-block-remove');
    remove.click();
    expect(api.blocks.length).toBe(0);
    expect(api.blocksRow.children.length).toBe(0);
    expect(api.blocksRow.classList.contains('cyc-off')).toBe(true);
  });
  test('a failed upload marks the chip and a tap retries it', async () => {
    let calls = 0;
    const onStage = vi.fn(() => {
      calls++;
      return calls === 1 ? Promise.reject(new Error('refused')) : Promise.resolve();
    });
    const {api} = makeBlocks({onStage});
    api.stage(png());
    await Promise.resolve();
    await Promise.resolve();
    const chip = api.blocksRow.querySelector<HTMLElement>('.cyc-attach-chip');
    expect(chip.classList.contains('cyc-attach-failed')).toBe(true);
    expect(chip.querySelector('.cyc-attach-name').textContent).toContain('tap to retry');
    chip.click();
    expect(onStage).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(chip.classList.contains('cyc-attach-failed')).toBe(false);
  });
});
describe('picking a file', () => {
  const pick = (picker: HTMLInputElement, files: File[]) => {
    Object.defineProperty(picker, 'files', {value: files, configurable: true});
    picker.dispatchEvent(new Event('change'));
  };
  const logged = (event: string) => cyclog.mock.calls.filter(([e]) => e === event);
  const notReadable = () =>
    Promise.reject(
      new DOMException(
        'The requested file could not be read, typically due to permission problems',
        'NotReadableError'
      )
    );
  // A File whose bytes cannot be read at all (the Android picker case): every
  // read of it, whole or a slice, throws NotReadableError.
  const unreadable = (name = 'IMG_0001.jpg', type = 'image/jpeg') => {
    const f = new File(['xyz'], name, {type});
    f.arrayBuffer = notReadable;
    f.slice = () => {
      const b = new Blob(['x']);
      b.arrayBuffer = notReadable;
      return b;
    };
    return f;
  };
  test('a pick is in the box at once, before any byte is read; the checkpoints name no file', async () => {
    const {api} = makeBlocks();
    const reads: string[] = [];
    let chipsAtFirstRead = -1;
    const f = png('holiday.png');
    const slice = f.slice.bind(f);
    f.slice = (...a: Parameters<Blob['slice']>) => {
      if (chipsAtFirstRead < 0)
        chipsAtFirstRead = api.blocksRow.querySelectorAll('.cyc-attach-chip').length;
      reads.push('slice');
      return slice(...a);
    };
    f.arrayBuffer = () => {
      reads.push('whole');
      return Promise.resolve(new ArrayBuffer(1));
    };
    pick(api.imagePicker, [f, pdf('notes.pdf')]);
    // in the change handler: every chip is up before the first byte is asked for
    expect(chipsAtFirstRead).toBe(2);
    expect(api.staged().map((s) => s.file.name)).toEqual(['holiday.png', 'notes.pdf']);
    expect(api.blocksRow.querySelectorAll('.cyc-attach-chip')).toHaveLength(2);
    expect(logged('attach.picker-change')[0][1]).toMatchObject({
      picker: 'image',
      files: 2,
      bytes: 2,
      types: {png: 1, 'application/pdf': 1}
    });
    expect(logged('attach.staged')[0][1]).toMatchObject({picker: 'image', files: 2, refused: 0});
    await vi.waitFor(() => expect(logged('attach.probed')).toHaveLength(1));
    expect(logged('attach.probed')[0][1]).toMatchObject({files: 2, probed: 2, unreadable: 0});
    // a photo is probed by its first byte only; its preview and upload read the rest
    expect(reads).toEqual(['slice']);
    expect(JSON.stringify(cyclog.mock.calls)).not.toMatch(/holiday|notes/);
    expect(logged('attach.picked')).toHaveLength(0);
    expect(toast).not.toHaveBeenCalled();
  });
  test('a photo whose bytes cannot be read shows, then leaves the box with the toast and a log line', async () => {
    const {api} = makeBlocks();
    pick(api.imagePicker, [unreadable(), png()]);
    expect(api.staged().map((s) => s.file.name)).toEqual(['IMG_0001.jpg', 'shot.png']);
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    const bad = logged('attach.unreadable')[0][1];
    expect(bad).toMatchObject({picker: 'image', at: 0, ext: 'jpg', size: 3});
    expect(bad.err).toMatch(/^NotReadableError: The requested file could not be read/);
    expect(api.staged().map((s) => s.file.name)).toEqual(['shot.png']);
    expect(api.blocksRow.querySelectorAll('.cyc-attach-chip')).toHaveLength(1);
    expect(toast.mock.calls[0][0]).toBe(
      "This photo can't be read on this phone. Try picking it with File instead."
    );
    expect(logged('attach.probed')[0][1]).toMatchObject({files: 2, unreadable: 1});
  });
  test('two unreadable photos: one toast that counts them', async () => {
    const {api} = makeBlocks();
    pick(api.imagePicker, [unreadable('a.jpg'), png(), unreadable('b.jpg')]);
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0]).toBe(
      "2 photos can't be read on this phone. Try picking them with File instead."
    );
    expect(api.staged().map((s) => s.file.name)).toEqual(['shot.png']);
  });
  test('an unreadable file from the File picker does not point back at File', async () => {
    const {api} = makeBlocks();
    pick(api.filePicker, [unreadable('scan.pdf', 'application/pdf')]);
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(logged('attach.unreadable')[0][1]).toMatchObject({picker: 'file'});
    expect(api.staged()).toHaveLength(0);
    expect(toast.mock.calls[0][0]).toBe("This file can't be read on this phone.");
  });
  test('a read that never answers holds nothing: every chip is up, in order, and the stall is logged once', async () => {
    vi.useFakeTimers();
    try {
      const {api} = makeBlocks();
      const stuck = png('IMG_2.png');
      stuck.slice = () => {
        const b = new Blob(['x']);
        b.arrayBuffer = () => new Promise<ArrayBuffer>(() => {});
        return b;
      };
      const files = [png('IMG_1.png'), stuck, png('IMG_3.png'), png('IMG_4.png')];
      pick(api.imagePicker, files);
      expect(api.staged().map((s) => s.file)).toEqual(files);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(logged('attach.probe-slow')).toHaveLength(1);
      expect(logged('attach.probe-slow')[0][1]).toMatchObject({picker: 'image', at: 1, of: 4});
      expect(api.staged().map((s) => s.file)).toEqual(files);
      expect(toast).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  test('a chip removed (or sent) before its probe is not read', async () => {
    const {api} = makeBlocks();
    const reads: string[] = [];
    const mk = (name: string) => {
      const f = png(name);
      const slice = f.slice.bind(f);
      f.slice = (...a: Parameters<Blob['slice']>) => {
        reads.push(name);
        return slice(...a);
      };
      return f;
    };
    pick(api.imagePicker, [mk('a.png'), mk('b.png'), mk('c.png')]);
    api.blocksRow.querySelectorAll<HTMLElement>('.cyc-attach-remove')[2].click();
    await vi.waitFor(() => expect(logged('attach.probed')).toHaveLength(1));
    expect(reads).toEqual(['a.png', 'b.png']);
    expect(api.staged().map((s) => s.file.name)).toEqual(['a.png', 'b.png']);
  });
  test('the picker opens synchronously in the tap, and an open, a cancel and an empty answer are logged', () => {
    const {api, btnAttach} = makeBlocks();
    document.body.append(btnAttach);
    const clicks = vi.spyOn(api.imagePicker, 'click').mockImplementation(() => {});
    btnAttach.click();
    const item = [...document.querySelectorAll<HTMLElement>('.cyc-menu-item')].find((e) =>
      (e.textContent ?? '').includes('Photo or Video')
    )!;
    item.click();
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(logged('attach.picker-open')[0][1]).toMatchObject({picker: 'image'});
    api.imagePicker.dispatchEvent(new Event('cancel'));
    expect(logged('attach.picker-cancel')[0][1]).toMatchObject({picker: 'image'});
    expect(typeof logged('attach.picker-cancel')[0][1].msSinceOpen).toBe('number');
    pick(api.imagePicker, []);
    expect(logged('attach.picker-change')[0][1]).toMatchObject({files: 0, msSinceOpen: null});
    expect(api.staged()).toHaveLength(0);
    btnAttach.remove();
    document.querySelectorAll('.cyc-sheet, .cyc-menu').forEach((e) => e.remove());
  });
});
// The owner's 31-photo pick (2026-12-24, dev 726ju) booted a fresh page every
// time. Each stage re-rendered every chip with a fresh object URL and <img>
// load of the full original (31 picks: 496 loads live at once), every image
// got a full-size createImageBitmap at the same moment, and every chip painted
// its full original into 28 px.
describe('a large photo batch', () => {
  const jpg = (name: string) => new File(['x'], name, {type: 'image/jpeg'});
  const photos = (n: number) => Array.from({length: n}, (_, i) => jpg(`IMG_${4100 + i}.JPG`));
  // A browser with createImageBitmap and OffscreenCanvas: every decode is
  // counted, with how many ran at once, and the preview blob is recognisable.
  let decodes: File[] = [];
  let inFlight = 0;
  let peak = 0;
  let release: (() => void)[] = [];
  let hold = false;
  let made: HTMLImageElement[] = [];
  const OrigImage = window.Image;
  beforeEach(() => {
    decodes = [];
    inFlight = 0;
    peak = 0;
    release = [];
    hold = false;
    made = [];
    resetPreviewCache();
    (globalThis as any).createImageBitmap = vi.fn((f: File) => {
      decodes.push(f);
      inFlight++;
      peak = Math.max(peak, inFlight);
      const bmp = {width: 4032, height: 3024, close: vi.fn()};
      const done = () => {
        inFlight--;
        return bmp;
      };
      return hold
        ? new Promise((r) => release.push(() => r(done())))
        : Promise.resolve().then(done);
    });
    (globalThis as any).OffscreenCanvas = class {
      constructor(
        public width: number,
        public height: number
      ) {}
      getContext() {
        return {drawImage: vi.fn(), imageSmoothingQuality: ''};
      }
      convertToBlob() {
        return Promise.resolve(
          new Blob([`preview ${this.width}x${this.height}`], {type: 'image/jpeg'})
        );
      }
    };
    (window as any).Image = function () {
      const i = new OrigImage();
      made.push(i);
      return i;
    };
  });
  afterEach(() => {
    delete (globalThis as any).createImageBitmap;
    delete (globalThis as any).OffscreenCanvas;
    (window as any).Image = OrigImage;
  });
  const settle = () =>
    vi.waitFor(() => expect(fullResWaiting()).toBe(0)).then(() => Promise.resolve());
  const thumbs = (api: ReturnType<typeof makeBlocks>['api']) => [
    ...api.blocksRow.querySelectorAll<HTMLImageElement>('img.cyc-attach-thumb')
  ];
  const urlsOf = (pred: (b: Blob) => boolean) =>
    (URL.createObjectURL as any).mock.calls.filter(([b]: [Blob]) => pred(b)).length;

  test('31 photos: one decode at a time, a small preview per chip, no original painted, order kept', async () => {
    const {api} = makeBlocks();
    const files = photos(31);
    for (const f of files) api.stage(f);
    await vi.waitFor(() => expect(thumbs(api).filter((i) => i.src).length).toBe(31));
    expect(decodes).toEqual(files);
    expect(peak).toBe(1);
    // each picked file gets exactly one URL: its header-only dimension probe
    expect(urlsOf((b) => files.includes(b as File))).toBe(31);
    expect(made.filter((i) => i.src).length).toBe(31);
    // every chip shows a preview at least 84 px (28 px at DPR 3) on its short side
    expect(urlsOf((b) => !(b instanceof File))).toBe(31);
    const chips = [...api.blocksRow.querySelectorAll('.cyc-attach-chip')];
    expect(chips.map((c) => c.querySelector('.cyc-attach-name').textContent)).toEqual(
      files.map((f) => f.name)
    );
    expect(api.staged().map((s) => s.file)).toEqual(files);
  });
  test('a later render moves the same chips: no new loads, remove keeps the rest', async () => {
    const {api} = makeBlocks();
    for (const f of photos(5)) api.stage(f);
    await settle();
    const before = [...api.blocksRow.querySelectorAll('.cyc-attach-chip')];
    const urls = (URL.createObjectURL as any).mock.calls.length;
    api.addQuote('and a quote');
    api.blocksRow.querySelectorAll<HTMLElement>('.cyc-attach-remove')[1].click();
    await settle();
    expect((URL.createObjectURL as any).mock.calls.length).toBe(urls);
    expect(decodes).toHaveLength(5);
    const after = [...api.blocksRow.querySelectorAll('.cyc-attach-chip')];
    expect(after).toEqual([before[0], before[2], before[3], before[4]]);
  });
  test('a chip removed before its turn is never decoded; a switched-away one is, on return', async () => {
    hold = true;
    const {api} = makeBlocks();
    const files = photos(3);
    for (const f of files) api.stage(f);
    await vi.waitFor(() => expect(decodes).toHaveLength(1));
    api.blocksRow.querySelectorAll<HTMLElement>('.cyc-attach-remove')[1].click();
    const held = api.getBlocks();
    api.setBlocks([]);
    release.shift()!();
    await settle();
    expect(decodes).toEqual([files[0]]);
    hold = false;
    api.setBlocks(held);
    await settle();
    expect(decodes).toEqual([files[0], files[2]]);
    expect(thumbs(api).every((i) => i.src)).toBe(true);
  });
  test('a chip handed back after a switch is the same chip, repainted for the current theme', () => {
    setPresentationTheme('day');
    const {api, composerRows} = makeBlocks({onStage: () => Promise.reject(new Error('refused'))});
    document.body.append(composerRows);
    api.stage(png());
    return Promise.resolve().then(async () => {
      await Promise.resolve();
      const chip = api.blocksRow.querySelector('.cyc-attach-chip');
      expect(chip.classList.contains('bg-[#d64246]!')).toBe(true);
      const held = api.getBlocks();
      api.setBlocks([]);
      setPresentationTheme('night');
      const painters = themePainterCount();
      api.setBlocks(held);
      expect(api.blocksRow.querySelector('.cyc-attach-chip')).toBe(chip);
      expect(chip.classList.contains('bg-[#ff6262]!')).toBe(true);
      expect(themePainterCount()).toBe(painters + 1);
      api.renderBlocks();
      expect(themePainterCount()).toBe(painters + 1);
      setPresentationTheme('day');
      expect(chip.classList.contains('bg-[#d64246]!')).toBe(true);
      composerRows.remove();
    });
  });
  test('a retried upload that succeeds gets its plain name back', async () => {
    let calls = 0;
    const {api} = makeBlocks({
      onStage: () => (++calls === 1 ? Promise.reject(new Error('refused')) : Promise.resolve())
    });
    api.stage(png('a.png'));
    const name = () => api.blocksRow.querySelector('.cyc-attach-name').textContent;
    await vi.waitFor(() => expect(name()).toBe('a.png, tap to retry'));
    api.blocksRow.querySelector<HTMLElement>('.cyc-attach-chip').click();
    await vi.waitFor(() => expect(api.staged()[0].done).toBe(true));
    expect(name()).toBe('a.png');
  });
  test('a HEIC chip is rebuilt once, for its JPEG, and its conversion uses the shared queue', async () => {
    (window as any).__cycHeicDecoder = async () => new Blob(['j'], {type: 'image/jpeg'});
    try {
      const {api} = makeBlocks();
      api.stage(new File(['h'], 'IMG_1.HEIC', {type: 'image/heic'}));
      const first = api.blocksRow.querySelector('.cyc-attach-chip');
      await vi.waitFor(() => expect(api.staged()[0].file.name).toBe('IMG_1.jpg'));
      await settle();
      const chip = api.blocksRow.querySelector('.cyc-attach-chip');
      expect(chip).not.toBe(first);
      expect(chip.querySelector('.cyc-attach-name').textContent).toBe('IMG_1.jpg');
      // the HEIC itself was never previewed; its JPEG was, once
      expect(decodes.map((f) => f.name)).toEqual(['IMG_1.jpg']);
    } finally {
      delete (window as any).__cycHeicDecoder;
    }
  });
  test('to an engine that converts HEIC, the original stays staged: nothing converted, one bounded preview', async () => {
    const decoder = vi.fn(async () => new Blob(['j'], {type: 'image/jpeg'}));
    (window as any).__cycHeicDecoder = decoder;
    try {
      const {api} = makeBlocks({engineTakesHeic: () => true});
      const heic = new File(['h'], 'IMG_2.HEIC', {type: 'image/heic'});
      api.stage(heic);
      await settle();
      expect(decoder).not.toHaveBeenCalled();
      expect(api.staged()[0].file).toBe(heic);
      const chip = api.blocksRow.querySelector('.cyc-attach-chip');
      expect(chip.querySelector('.cyc-attach-name').textContent).toBe('IMG_2.HEIC');
      // the chip asked for its preview of the original, once, on the shared queue
      expect(decodes).toEqual([heic]);
      expect(thumbs(api)[0].src).toBeTruthy();
    } finally {
      delete (window as any).__cycHeicDecoder;
    }
  });
  test('to an engine not heard from yet (offline), the original stays staged: the send decides', async () => {
    const decoder = vi.fn(async () => new Blob(['j'], {type: 'image/jpeg'}));
    (window as any).__cycHeicDecoder = decoder;
    try {
      const {api} = makeBlocks({engineTakesHeic: () => undefined});
      const heic = new File(['h'], 'IMG_4.HEIC', {type: 'image/heic'});
      api.stage(heic);
      await settle();
      expect(decoder).not.toHaveBeenCalled();
      expect(api.staged()[0].file).toBe(heic);
      expect(api.staged()[0].error).toBeNull();
    } finally {
      delete (window as any).__cycHeicDecoder;
    }
  });
  test('no converter here and an engine that has none: the chips fail with one message for the pick, and a tap after the engine says "heic" keeps the original', async () => {
    (window as any).__cycHeicDecoder = vi.fn(async () => {
      throw new HeicUnconvertible();
    });
    let takes: boolean | undefined = false;
    try {
      const {api} = makeBlocks({engineTakesHeic: () => takes});
      const a = new File(['a'], 'IMG_5.HEIC', {type: 'image/heic'});
      const b = new File(['b'], 'IMG_6.HEIC', {type: 'image/heic'});
      api.stage(a);
      api.stage(b);
      await vi.waitFor(() => expect(api.staged().every((x) => x.error instanceof HeicUnconvertible)).toBe(true));
      expect(toast).toHaveBeenCalledTimes(1);
      expect(String(toast.mock.calls[0][0])).toContain("This browser can't convert HEIC photos");
      const chip = api.blocksRow.querySelector('.cyc-attach-chip')!;
      expect(chip.querySelector('.cyc-attach-name')!.textContent).toBe('IMG_5.HEIC, tap to retry');
      // the engine connects and says it converts HEIC: the tap keeps the original
      takes = true;
      (chip as HTMLElement).click();
      await settle();
      expect(api.staged()[0].file).toBe(a);
      expect(api.staged()[0].error).toBeNull();
      expect((window as any).__cycHeicDecoder).toHaveBeenCalledTimes(2);
    } finally {
      delete (window as any).__cycHeicDecoder;
    }
  });
  test('a HEIC whose type the picker dropped is staged typed from its name, same bytes', async () => {
    const {api} = makeBlocks({engineTakesHeic: () => true});
    const bare = new File(['hh'], 'IMG_3.heif', {type: ''});
    api.stage(bare);
    await settle();
    const st = api.staged()[0].file;
    expect(st.type).toBe('image/heif');
    expect(st.name).toBe('IMG_3.heif');
    expect(st.size).toBe(bare.size);
    // an image chip with a thumbnail, not a document card
    expect(api.blocksRow.querySelector('.cyc-attach-chip img.cyc-attach-thumb')).toBeTruthy();
  });
  test("an unpainted <img>'s header load gives the displayed dimensions at once", () => {
    hold = true; // no preview finishes: the dimensions do not wait for one
    const {api} = makeBlocks();
    const files = photos(31);
    for (const f of files) api.stage(f, undefined);
    api.stage(jpg('answer.jpg'), {label: 'Option B', page: 'quiz'});
    expect(made).toHaveLength(32);
    made.forEach((img, i) => {
      Object.defineProperty(img, 'naturalWidth', {value: i % 3 === 2 ? 3024 : 4032});
      Object.defineProperty(img, 'naturalHeight', {value: i % 3 === 2 ? 4032 : 3024});
      img.dispatchEvent(new Event('load'));
    });
    expect(api.staged().map((s) => [s.width, s.height])).toEqual(
      made.map((_, i) => (i % 3 === 2 ? [3024, 4032] : [4032, 3024]))
    );
    expect(decodes.length).toBeLessThanOrEqual(1);
  });
  test('a 53-photo pick stages all 53 in one render, then probes them one at a time', async () => {
    let reading = 0;
    let most = 0;
    const slow = (name: string) => {
      const f = jpg(name);
      f.slice = () => {
        const b = new Blob(['x']);
        b.arrayBuffer = async () => {
          reading++;
          most = Math.max(most, reading);
          await new Promise((r) => setTimeout(r, 1));
          reading--;
          return new ArrayBuffer(1);
        };
        return b;
      };
      return f;
    };
    const {api} = makeBlocks();
    const renders = vi.fn();
    api.onBlocks(renders);
    const files = Array.from({length: 53}, (_, i) => slow(`IMG_${5000 + i}.JPG`));
    Object.defineProperty(api.imagePicker, 'files', {value: files, configurable: true});
    api.imagePicker.dispatchEvent(new Event('change'));
    expect(api.staged().map((s) => s.file)).toEqual(files);
    expect(renders).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(cyclog.mock.calls.filter(([e]) => e === 'attach.probed')).toHaveLength(1)
    );
    expect(most).toBe(1);
  });
});
describe('quotes and replies', () => {
  test('addQuote renders a quote card with its title and text', () => {
    const {api} = makeBlocks();
    api.addQuote('the words', 'Claude');
    const card = api.blocksRow.querySelector('.cyc-block-quote');
    expect(card.querySelector('.cyc-block-quote-from').textContent).toBe('Claude');
    expect(card.querySelector('.cyc-block-quote-text').textContent).toBe('the words');
  });
  test('setReplyTo puts the reply first and getReplyTo reads it back', () => {
    const {api} = makeBlocks();
    api.addQuote('a quote');
    const r = {ts: 9, role: 'claude' as const, title: 'Claude', text: 'answered'};
    api.setReplyTo(r);
    expect(api.blocks[0].kind).toBe('reply');
    expect(api.getReplyTo()).toBe(r);
    expect(api.blocksRow.querySelector('.cyc-block-reply')).toBeTruthy();
    api.setReplyTo(undefined);
    expect(api.getReplyTo()).toBeUndefined();
    expect(api.blocksRow.querySelector('.cyc-block-reply')).toBeNull();
  });
});
describe('voice cards', () => {
  test('a clip with provisional words draws the two-tone split and the dots', () => {
    const {api} = makeBlocks();
    api.addVoice({durationS: 3, text: 'hello there', committed: 5});
    const card = api.blocksRow.querySelector('.cyc-block-voice');
    expect(card.querySelector('.cyc-vb-done').textContent).toBe('hello');
    expect(card.querySelector('.cyc-vb-tail').textContent).toBe(' there');
    expect(card.querySelector('.cyc-transcript-dots')).toBeTruthy();
  });
  test('the handle streams words into the card and settles them', () => {
    const {api} = makeBlocks();
    const handle = api.addVoice({durationS: 3, text: ''});
    handle.update({text: 'all done', committed: undefined});
    const card = api.blocksRow.querySelector('.cyc-block-voice');
    expect(card.querySelector('.cyc-vb-done').textContent).toBe('all done');

    expect(card.querySelector('.cyc-transcript-dots')).toBeNull();
  });
  test('attach() stages the blob, carries the duration, and file() returns it', () => {
    const {api} = makeBlocks();
    const handle = api.addVoice({durationS: 7, text: 'words'});
    expect(handle.file()).toBeNull();
    const f = new File(['a'], 'take.webm', {type: 'audio/webm'});
    handle.attach(f);
    expect(handle.file()).toBe(f);
    expect(api.staged()[0].durationS).toBe(7);
    handle.remove();
    expect(handle.file()).toBeNull();
    expect(api.blocks.length).toBe(0);
  });
  test('lost, waiting, restored and unsure each say so on the card', () => {
    const {api} = makeBlocks();
    const handle = api.addVoice({durationS: 2, text: 'frag'});
    const note = () => api.blocksRow.querySelector('.cyc-block-voice-note')?.textContent ?? '';
    handle.update({waiting: true});
    expect(note()).toContain('waiting for this recording');
    handle.update({waiting: false, lost: true});
    expect(note()).toContain('never reached the app');
    handle.update({lost: false, restored: true});
    expect(note()).toContain('before the reload');
    handle.update({restored: false, unsure: true});
    expect(note()).toContain('transcript incomplete');
  });
});
describe('the block list contract', () => {
  test('onBlocks fires for a change and NOT for setBlocks', () => {
    const {api} = makeBlocks();
    const sub = vi.fn();
    api.onBlocks(sub);
    api.addQuote('q');
    expect(sub).toHaveBeenCalledTimes(1);
    api.setBlocks([{kind: 'prompt', text: 'bit'}]);
    expect(sub).toHaveBeenCalledTimes(1);
    expect(api.blocksRow.querySelector('.cyc-block-prompt')).toBeTruthy();
  });
  test('getBlocks returns a copy, not the live list', () => {
    const {api} = makeBlocks();
    api.addQuote('q');
    const copy = api.getBlocks();
    copy.length = 0;
    expect(api.blocks.length).toBe(1);
  });
});
