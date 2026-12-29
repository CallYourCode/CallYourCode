import {test, expect, type Page} from '@playwright/test';
import {createHash} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {bootPinned} from './rig';
import {startTransferEngine, CHAT} from './transferEngine';

// A batch of 31 photos through the composer's own image picker, then Send, in
// the real built app over the real sealed tunnel against the transfer engine.
// The owner's 31-photo pick (2026-12-24, dev 726ju) booted a fresh page three
// times before any send: every stage re-rendered every chip with a fresh object
// URL and <img> load of the full original (496 loads for 31, all live at once),
// started a full-size createImageBitmap per photo at once, and every chip and
// album tile painted its full original.
//
// Asserts, on the picked batch: each picked file gets exactly one object URL
// (its header-only size probe), never more than one full-size decode in flight,
// every chip in pick order with a painted thumbnail that is a small preview,
// not the original; on the sent message: all 31 files, in order, each
// byte-equal to what was picked (sha256 checked by the engine at finish and
// here), with its name and its displayed width and height (portraits carry
// EXIF orientation 6, so their displayed size is their stored size turned);
// the album's tiles painted from previews; and a tap opens the ORIGINAL.
//
// grep token: `photo batch`.

test.skip(({browserName}) => browserName !== 'chromium', 'chromium-only');

const N = 31;
const PHONE = {width: 390, height: 844};
const W = 1600;
const H = 1200;

// Counts only: each wrapper calls the original and returns its result.
const COUNT_INIT = () => {
  const w = window as unknown as {__pb: {fileUrls: number; decodes: number; peakDecodes: number}};
  w.__pb = {fileUrls: 0, decodes: 0, peakDecodes: 0};
  const create = URL.createObjectURL;
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    if (obj instanceof File && obj.type.startsWith('image/')) w.__pb.fileUrls++;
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

// A JPEG with an EXIF APP1 segment carrying the given orientation, so the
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
  const jpegs = await page.evaluate(
    async ({n, w, h}) => {
      const out: string[] = [];
      for (let i = 0; i < n; i++) {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d')!;
        const g = ctx.createLinearGradient(0, 0, w, h);
        g.addColorStop(0, `hsl(${(i * 37) % 360} 70% 50%)`);
        g.addColorStop(1, `hsl(${(i * 37 + 120) % 360} 70% 40%)`);
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#fff';
        ctx.fillRect((i * 40) % (w - 60), 60, 60, h - 120);
        const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/jpeg', 0.9));
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let s = '';
        for (const b of bytes) s += String.fromCharCode(b);
        out.push(btoa(s));
      }
      return out;
    },
    {n: N, w: W, h: H}
  );
  return jpegs.map((b64, i) => {
    const portrait = i % 3 === 2;
    return {
      name: `IMG_${4100 + i}.JPG`,
      buffer: withOrientation(Buffer.from(b64, 'base64'), portrait ? 6 : 1),
      w: portrait ? H : W,
      h: portrait ? W : H
    };
  });
}

const sizes = (page: Page, sel: string) =>
  page.$$eval(sel, (imgs) =>
    (imgs as HTMLImageElement[]).map((i) => ({
      ok: i.complete && i.naturalWidth > 0,
      side: Math.max(i.naturalWidth, i.naturalHeight)
    }))
  );

test('photo batch: 31 photos load once each, preview small, decode one at a time, all arrive in order', async ({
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
      .poll(
        async () =>
          (await sizes(page, '#cyc-thread-pane .cyc-attach-chip img')).filter((s) => s.ok).length,
        {
          timeout: 30_000
        }
      )
      .toBe(N);
    const thumbs = await sizes(page, '#cyc-thread-pane .cyc-attach-chip img');
    expect(
      Math.max(...thumbs.map((t) => t.side)),
      'chip thumbnails are previews'
    ).toBeLessThanOrEqual(256);

    const counts = await page.evaluate(
      () => (window as unknown as {__pb: {fileUrls: number; peakDecodes: number}}).__pb
    );
    expect(counts.fileUrls, 'one object URL per picked photo').toBe(N);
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
    ).map((u) => ({name: u.name, sha: eng.finishedShaOf(u.uploadId), w: u.width, h: u.height}));
    expect(sent).toEqual(
      photos.map((p) => ({
        name: p.name,
        sha: createHash('sha256').update(p.buffer).digest('hex'),
        w: p.w,
        h: p.h
      }))
    );
    await expect(chips).toHaveCount(0);

    // the album: every tile painted, from a preview
    const tile = '#cyc-thread-pane .cyc-message img.cyc-still';
    await expect
      .poll(async () => (await sizes(page, tile)).filter((s) => s.ok).length, {timeout: 30_000})
      .toBe(N);
    expect(
      Math.max(...(await sizes(page, tile)).map((t) => t.side)),
      'album tiles are previews'
    ).toBeLessThan(W);
    expect(
      (await page.evaluate(() => (window as any).__pb.peakDecodes)) as number
    ).toBeLessThanOrEqual(1);

    // a tap opens the original, at its own size
    await page.locator('#cyc-thread-pane .cyc-message .cyc-media-box').first().click();
    await expect
      .poll(() =>
        page.$$eval('.cyc-imgview-img', (imgs) =>
          Math.max(
            0,
            ...(imgs as HTMLImageElement[]).filter((i) => i.complete).map((i) => i.naturalWidth)
          )
        )
      )
      .toBe(photos[0].w);
  } finally {
    await eng.close();
  }
});

const openChat = async (page: Page) => {
  await page.$$eval(
    '.cyc-session-entry',
    (els, chat) => {
      (els.find((e) => (e.textContent ?? '').includes(chat)) as HTMLElement).click();
    },
    CHAT
  );
  await page.waitForSelector('#cyc-thread-pane .cyc-composer');
};

// A batch over the local photo cache's 64 MB, watched through the whole
// pending interval (Send to delivery). With the cache evicting a send's own
// first photos, their tiles fell back to the engine URL of a transfer key the
// engine never had and showed "Image no longer on disk" until delivery (31 x
// 12 MP: tiles 0-4 for 10 s; 53: 26 tiles for 21 s; scratchpad/photo-batch/
// handoff). Here each photo carries 2.3 MB of trailing bytes after its JPEG
// end marker (decoders ignore them, the upload and sha256 do not), so the
// batch is 31 x ~2.4 MB without 12 MP decodes.
test('photo batch: a pending album over 64 MB paints every photo from its local file, never the engine', async ({
  page
}) => {
  test.setTimeout(90_000);
  const eng = await startTransferEngine({echoUtterances: true});
  try {
    await bootPinned(page, eng.port, {size: PHONE});
    await openChat(page);
    const pad = Buffer.alloc(Math.round(2.3 * 1024 * 1024), 0x5a);
    const photos = (await makePhotos(page)).map((p) => ({
      ...p,
      buffer: Buffer.concat([p.buffer, pad])
    }));
    const total = photos.reduce((n, p) => n + p.buffer.length, 0);
    expect(total, 'the batch is over the 64 MB local cache').toBeGreaterThan(64 * 1024 * 1024);
    // Over Playwright's 50 MB in-memory limit: handed over as files on disk.
    const paths = photos.map((p) => {
      const at = test.info().outputPath(p.name);
      mkdirSync(dirname(at), {recursive: true});
      writeFileSync(at, p.buffer);
      return at;
    });
    await page
      .locator('#cyc-thread-pane .cyc-composer input[type=file][accept="image/*"]')
      .setInputFiles(paths);
    await expect(page.locator('#cyc-thread-pane .cyc-attach-chip')).toHaveCount(N, {
      timeout: 20_000
    });
    await page.locator('#cyc-thread-pane .cyc-send-btn').click();
    let samples = 0;
    let worst = 0;
    const delivered = () =>
      (eng.utterances().find((u) => (u.uploads?.length ?? 0) > 0)?.uploads?.length ?? 0) === N;
    const until = Date.now() + 60_000;
    while (!delivered() && Date.now() < until) {
      const bad = await page.$$eval(
        '#cyc-thread-pane .cyc-message .cyc-media-box',
        (boxes) => boxes.filter((b) => b.querySelector('.cyc-media-gone')).length
      );
      samples++;
      worst = Math.max(worst, bad);
      await page.waitForTimeout(100);
    }
    expect(delivered(), 'all 31 delivered').toBe(true);
    expect(samples, 'the pending album was watched').toBeGreaterThan(5);
    expect(worst, '"Image no longer on disk" tiles while the album was pending').toBe(0);
    expect(
      eng.uploadGets().filter((id) => !id.startsWith('srv-up-')),
      'transfer keys asked of the engine as uploads'
    ).toEqual([]);
    const sent = eng.utterances().find((u) => (u.uploads?.length ?? 0) > 0)!.uploads as unknown as {
      uploadId: string;
      name: string;
    }[];
    expect(sent.map((u) => [u.name, eng.finishedShaOf(u.uploadId)])).toEqual(
      photos.map((p) => [p.name, createHash('sha256').update(p.buffer).digest('hex')])
    );
    const tile = '#cyc-thread-pane .cyc-message img.cyc-still';
    await expect
      .poll(async () => (await sizes(page, tile)).filter((s) => s.ok).length, {timeout: 30_000})
      .toBe(N);
    expect(await page.locator('#cyc-thread-pane .cyc-media-gone').count()).toBe(0);
  } finally {
    await eng.close();
  }
});

// The picker hands over a batch whose third photo reads slowly (an asset the
// phone is still fetching, say). Read before staging, that one photo held the
// whole batch out of the box (one at a time: the sum of every read; together:
// the slowest). Every chip is up at once now, in pick order, and the stall is
// logged; the slow read holds nothing.
test('photo batch: a slow picked photo holds no chip back', async ({page}) => {
  test.setTimeout(60_000);
  const eng = await startTransferEngine({echoUtterances: true});
  try {
    await page.addInitScript(() => {
      const slow = new WeakSet<Blob>();
      const isSlow = (b: Blob) => (b instanceof File && b.name === 'IMG_4102.JPG') || slow.has(b);
      const slice = Blob.prototype.slice;
      Blob.prototype.slice = function (...a: Parameters<Blob['slice']>) {
        const out = slice.apply(this, a);
        if (isSlow(this)) slow.add(out);
        return out;
      };
      const ab = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function () {
        if (!isSlow(this)) return ab.call(this);
        return new Promise<void>((r) => setTimeout(r, 20_000)).then(() => ab.call(this));
      };
    });
    await bootPinned(page, eng.port, {size: PHONE});
    await openChat(page);
    const lines: string[] = [];
    page.on('console', (m) => {
      if (/ app attach\./.test(m.text())) lines.push(m.text());
    });
    const photos = (await makePhotos(page)).slice(0, 8);
    const t0 = Date.now();
    await page
      .locator('#cyc-thread-pane .cyc-composer input[type=file][accept="image/*"]')
      .setInputFiles(photos.map((p) => ({name: p.name, mimeType: 'image/jpeg', buffer: p.buffer})));
    const chips = page.locator('#cyc-thread-pane .cyc-attach-chip');
    await expect(chips).toHaveCount(8, {timeout: 3_000});
    expect(Date.now() - t0, 'chips up while the slow read is still out').toBeLessThan(5_000);
    expect(await chips.locator('.cyc-attach-name').allTextContents()).toEqual(
      photos.map((p) => p.name)
    );
    await expect
      .poll(() => lines.some((l) => / attach\.probe-slow .*at=2 of=8/.test(l)), {timeout: 8_000})
      .toBe(true);
    expect(lines.some((l) => / attach\.picker-change .*files=8/.test(l))).toBe(true);
    expect(lines.some((l) => / attach\.staged .*files=8/.test(l))).toBe(true);
    expect(lines.join('\n')).not.toContain('IMG_41');
  } finally {
    await eng.close();
  }
});

// Every tile of the newest album, as painted: a decoded picture, an <img> with
// no source, one whose source failed (the broken glyph), or a failure card.
const albumTiles = (page: Page) =>
  page.evaluate(() => {
    const ms = [...document.querySelectorAll('#cyc-thread-pane .cyc-message')].filter((m) =>
      m.querySelector('.cyc-media-box')
    );
    const m = ms[ms.length - 1];
    return [...(m?.querySelectorAll<HTMLElement>('.cyc-media-box') ?? [])].map((b) => {
      const i = b.querySelector<HTMLImageElement>('img.cyc-still');
      const src = i?.getAttribute('src') ?? '';
      return {
        decoded: !!i && !!src && i.complete && i.naturalWidth > 0,
        empty: !src,
        broken: !!i && !!src && i.complete && i.naturalWidth === 0,
        card: !!b.querySelector('.cyc-media-gone, .cyc-media-tap')
      };
    });
  });

// The send-files intent rows on this device's disk.
const sendRowsOnDisk = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((done) => {
        const rq = indexedDB.open('cyc-clips');
        rq.onsuccess = () => {
          const db = rq.result;
          const g = db.transaction('intents', 'readonly').objectStore('intents').getAll();
          g.onsuccess = () => {
            done((g.result as {kind?: string}[]).filter((r) => r.kind === 'send-files').length);
            db.close();
          };
        };
      })
  );

// The composition rows on this device's disk, blocks per row.
const compositionRows = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number[]>((done) => {
        const rq = indexedDB.open('cyc-clips');
        rq.onsuccess = () => {
          const db = rq.result;
          const g = db.transaction('compositions', 'readonly').objectStore('compositions').getAll();
          g.onsuccess = () => {
            done((g.result as {blocks?: unknown[]}[]).map((r) => r.blocks?.length ?? 0));
            db.close();
          };
        };
      })
  );

// A reload while a send's files are still moving: the album comes back from the
// intent, its photos read back from the vault. A reused row is never repainted
// by later renders, so the album stayed blank (Chromium: the broken glyph on
// every tile) until delivery (verifier B1, 53 x 12 MP). Here the engine holds
// every chunk, so delivery cannot repaint anything: the tiles must paint from
// the vault by themselves.
test('photo batch: a pending album resumed after a reload paints from the vault while its upload is held', async ({
  page
}) => {
  test.setTimeout(90_000);
  const eng = await startTransferEngine({echoUtterances: true, putDelayMs: 600_000});
  try {
    await bootPinned(page, eng.port, {size: PHONE});
    await openChat(page);
    const photos = await makePhotos(page);
    await page
      .locator('#cyc-thread-pane .cyc-composer input[type=file][accept="image/*"]')
      .setInputFiles(photos.map((p) => ({name: p.name, mimeType: 'image/jpeg', buffer: p.buffer})));
    await expect(page.locator('#cyc-thread-pane .cyc-attach-chip')).toHaveCount(N, {
      timeout: 20_000
    });
    await page.locator('#cyc-thread-pane .cyc-send-btn').click();
    // the send's intent row is on disk
    await expect.poll(() => sendRowsOnDisk(page), {timeout: 30_000}).toBe(1);
    await page.reload();
    await page.waitForSelector('.cyc-session-entry', {timeout: 20_000});
    await openChat(page);
    await expect
      .poll(
        async () => {
          const t = await albumTiles(page);
          return t.length === N && t.every((x) => x.decoded)
            ? 'painted'
            : JSON.stringify(t.filter((x) => !x.decoded).slice(0, 2));
        },
        {timeout: 30_000}
      )
      .toBe('painted');
    expect(eng.finishes(), 'nothing was delivered: the upload is held').toBe(0);
    expect(eng.utterances().filter((u) => (u.uploads?.length ?? 0) > 0)).toHaveLength(0);
    const tiles = await albumTiles(page);
    expect(tiles.filter((x) => x.empty || x.broken || x.card)).toEqual([]);
    expect(
      eng.uploadGets().filter((id) => !id.startsWith('srv-up-')),
      'transfer keys asked of the engine'
    ).toEqual([]);
  } finally {
    await eng.close();
  }
});

// A send cancelled while its files are still being parked never reaches disk
// as a send; the composition row kept its photos for a reload until then. The
// cancel must take them out of the row, and photos picked and removed by hand
// later must stay removed. A count of owed sends that only a landing cleared
// stayed up after the cancel, so both came back after a reload (verifier B2).
test('photo batch: a send cancelled while parking, then photos picked and removed, leave an empty box after a reload', async ({
  page
}) => {
  test.setTimeout(90_000);
  const eng = await startTransferEngine({echoUtterances: true});
  try {
    // Every read of a picked file's bytes waits 4 s while `slow` is on: the
    // files are still being parked and hashed when the cancel comes.
    await page.addInitScript(() => {
      const w = window as unknown as {__slow: boolean};
      w.__slow = false;
      const ab = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function () {
        if (!w.__slow) return ab.call(this);
        return new Promise<void>((r) => setTimeout(r, 4000)).then(() => ab.call(this));
      };
    });
    await bootPinned(page, eng.port, {size: PHONE});
    await openChat(page);
    const photos = (await makePhotos(page)).slice(0, 8);
    const pick = (ps: typeof photos) =>
      page
        .locator('#cyc-thread-pane .cyc-composer input[type=file][accept="image/*"]')
        .setInputFiles(ps.map((p) => ({name: p.name, mimeType: 'image/jpeg', buffer: p.buffer})));
    const chips = page.locator('#cyc-thread-pane .cyc-attach-chip');
    await pick(photos);
    await expect(chips).toHaveCount(8);
    await expect.poll(() => compositionRows(page), {timeout: 15_000}).toEqual([8]);
    await page.evaluate(() => ((window as unknown as {__slow: boolean}).__slow = true));
    await page.locator('#cyc-thread-pane .cyc-send-btn').click();
    await page.locator('#cyc-thread-pane .cyc-send-cancel').last().click();
    expect(await sendRowsOnDisk(page), 'cancelled before its intent row landed').toBe(0);
    await expect(page.locator('#cyc-thread-pane .cyc-message .cyc-media-box')).toHaveCount(0);
    await expect.poll(() => compositionRows(page), {timeout: 15_000}).toEqual([]);
    await page.evaluate(() => ((window as unknown as {__slow: boolean}).__slow = false));

    await pick(photos.slice(0, 3));
    await expect(chips).toHaveCount(3);
    await expect.poll(() => compositionRows(page), {timeout: 15_000}).toEqual([3]);
    while ((await chips.count()) > 0) await chips.first().locator('.cyc-attach-remove').click();
    await expect.poll(() => compositionRows(page), {timeout: 15_000}).toEqual([]);

    await page.reload();
    await page.waitForSelector('.cyc-session-entry', {timeout: 20_000});
    await openChat(page);
    expect(await compositionRows(page)).toEqual([]);
    await expect(chips).toHaveCount(0);
    expect(eng.utterances().filter((u) => (u.uploads?.length ?? 0) > 0)).toHaveLength(0);
  } finally {
    await eng.close();
  }
});
