import {test, expect, type Page} from '@playwright/test';
import {createHash} from 'node:crypto';
import {bootPinned} from './rig';
import {startTransferEngine, CHAT} from './transferEngine';

// A batch of 31 photos through the composer's own image picker, then Send, in
// the real built app over the real sealed tunnel against the transfer engine.
// The owner's 31-photo pick (2026-12-24, dev 726ju) booted a fresh page three
// times before any send: every stage re-rendered every chip with a fresh object
// URL and <img> load of the full original (496 loads for 31, all live at once)
// and started a full-size createImageBitmap per photo at the same moment.
//
// Asserts, on the picked batch: one thumbnail object URL per photo, never more
// than one full-size decode in flight, every chip in pick order with a loaded
// thumbnail; and on the sent message: all 31 files, in order, each byte-equal
// to what was picked (sha256 checked by the engine at finish and here), with
// its name and its displayed width and height (portraits carry EXIF
// orientation 6, so their displayed size is their stored size turned).
//
// grep token: `photo batch`.

test.skip(({browserName}) => browserName !== 'chromium', 'chromium-only');

const N = 31;
const PHONE = {width: 390, height: 844};

// Counts only: each wrapper calls the original and returns its result.
const COUNT_INIT = () => {
  const w = window as unknown as {__pb: {urls: number; decodes: number; peakDecodes: number}};
  w.__pb = {urls: 0, decodes: 0, peakDecodes: 0};
  const create = URL.createObjectURL;
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    if (obj instanceof Blob && obj.type.startsWith('image/')) w.__pb.urls++;
    return create.call(URL, obj);
  };
  const cib = window.createImageBitmap;
  window.createImageBitmap = ((...args: Parameters<typeof createImageBitmap>) => {
    w.__pb.decodes++;
    w.__pb.peakDecodes = Math.max(w.__pb.peakDecodes, w.__pb.decodes);
    return cib.apply(window, args).finally(() => {
      w.__pb.decodes--;
    });
  }) as typeof createImageBitmap;
};

// A small JPEG with an EXIF APP1 segment carrying the given orientation, so the
// displayed size of an orientation-6 photo is its stored size turned.
function withOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.from([
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08,
    0x00,
    0x01,
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    orientation,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00
  ]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const app1 = Buffer.concat([
    Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]),
    body
  ]);
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

async function makePhotos(
  page: Page
): Promise<{name: string; buffer: Buffer; w: number; h: number}[]> {
  const jpegs = await page.evaluate(async (n) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const c = document.createElement('canvas');
      c.width = 96;
      c.height = 72;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = `hsl(${(i * 37) % 360} 70% 50%)`;
      ctx.fillRect(0, 0, 96, 72);
      ctx.fillStyle = '#fff';
      ctx.fillRect(i % 90, 10, 6, 52);
      const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/jpeg', 0.9));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b);
      out.push(btoa(s));
    }
    return out;
  }, N);
  return jpegs.map((b64, i) => {
    const portrait = i % 3 === 2;
    return {
      name: `IMG_${4100 + i}.JPG`,
      buffer: withOrientation(Buffer.from(b64, 'base64'), portrait ? 6 : 1),
      w: portrait ? 72 : 96,
      h: portrait ? 96 : 72
    };
  });
}

test('photo batch: 31 photos load once each, decode one at a time, and all arrive in order', async ({
  page
}) => {
  test.setTimeout(90_000);
  const eng = await startTransferEngine({echoUtterances: true});
  try {
    await page.addInitScript(COUNT_INIT);
    await bootPinned(page, eng.port, {size: PHONE});
    await page.$$eval(
      '.cyc-session-entry',
      (els, chat) => {
        (els.find((e) => (e.textContent ?? '').includes(chat)) as HTMLElement).click();
      },
      CHAT
    );
    await page.waitForSelector('#cyc-thread-pane .cyc-composer');
    const photos = await makePhotos(page);

    await page
      .locator('#cyc-thread-pane .cyc-composer input[type=file][accept="image/*"]')
      .setInputFiles(photos.map((p) => ({name: p.name, mimeType: 'image/jpeg', buffer: p.buffer})));
    const chips = page.locator('#cyc-thread-pane .cyc-attach-chip');
    await expect(chips).toHaveCount(N, {timeout: 20_000});
    await expect
      .poll(() =>
        page.$$eval(
          '#cyc-thread-pane .cyc-attach-chip img',
          (imgs) =>
            (imgs as HTMLImageElement[]).filter((i) => i.complete && i.naturalWidth > 0).length
        )
      )
      .toBe(N);

    const counts = await page.evaluate(
      () => (window as unknown as {__pb: {urls: number; peakDecodes: number}}).__pb
    );
    expect(counts.urls, 'one thumbnail object URL per photo').toBe(N);
    expect(counts.peakDecodes, 'full-size decodes in flight at once').toBeLessThanOrEqual(1);
    expect(
      await chips.locator('.cyc-attach-name').allTextContents(),
      'the chips keep pick order'
    ).toEqual(photos.map((p) => p.name));

    await page.locator('#cyc-thread-pane .cyc-send-btn').click();
    await expect
      .poll(
        () => eng.utterances().find((u) => (u.uploads?.length ?? 0) > 0)?.uploads?.length ?? 0,
        {
          timeout: 45_000
        }
      )
      .toBe(N);
    const sent = (
      eng.utterances().find((u) => (u.uploads?.length ?? 0) > 0)!.uploads as unknown as {
        uploadId: string;
        name: string;
        width?: number;
        height?: number;
      }[]
    ).map((u) => ({
      name: u.name,
      sha: eng.finishedShaOf(u.uploadId),
      w: u.width,
      h: u.height
    }));
    expect(sent).toEqual(
      photos.map((p) => ({
        name: p.name,
        sha: createHash('sha256').update(p.buffer).digest('hex'),
        w: p.w,
        h: p.h
      }))
    );
    await expect(chips).toHaveCount(0);
  } finally {
    await eng.close();
  }
});
