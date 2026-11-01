import {test, expect} from '@playwright/test';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {bootIsolated, openFixtureChat} from './rig';

const T = 1_700_000_000_000;
const owner =
  '**Under $1k**\n1. What buyers say\n2. Rival prices\n3. Ads to run\n\n**$1k to $5k**\n1. Rival prices\n2. Creators\n3. What buyers say\n\n**$5k to $20k**\n1. Ads to run\n2. Next best seller\n3. Ready content\n\n**$20k+**\n1. Creators\n2. Google + ChatGPT\n3. What buyers say';
const paragraph =
  'The conversation has room for a clear explanation without making every short acknowledgement fill the reading column. A longer paragraph still wraps naturally at the existing maximum, and the timestamp stays at the inline end of the final line.';
const shapes = [
  owner,
  'First line\nSecond line',
  'First paragraph\n\nSecond paragraph',
  '- one',
  '# Heading',
  '> Quoted',
  '```\nx\n```',
  '| a | b |\n| - | - |\n| c | d |'
];

for (const width of [390, 1280]) {
  for (const theme of ['light', 'dark']) {
    test(`${width} ${theme}: block minimum, compact acknowledgements, unchanged media`, async ({
      page
    }, info) => {
      await page.addInitScript(
        (theme) => localStorage.setItem('cyc-skin', theme),
        theme === 'dark' ? 'night' : 'day'
      );
      await bootIsolated(page, width, 1400);
      await openFixtureChat(page);
      const scene = [
        {role: 'claude', kind: 'text', text: owner},
        {role: 'user', kind: 'text', text: 'ok'},
        {role: 'claude', kind: 'text', text: 'First line\nSecond line'},
        {role: 'claude', kind: 'text', text: paragraph},
        {role: 'user', kind: 'voice', text: '', durationS: 3},
        {
          role: 'user',
          kind: 'text',
          text: 'A quiet afternoon',
          upload: {
            uploadId: 'width-image',
            name: 'view.png',
            path: 'view.png',
            mime: 'image/png',
            size: 10,
            image: true,
            width: 240,
            height: 100
          }
        }
      ];
      const render = async (messages: unknown[]) =>
        page.evaluate(
          async ({messages, T}) => {
            const inner = document.querySelector<HTMLElement>(
              '#cyc-thread-pane .cyc-message-list-inner'
            )!;
            (window as any).__cycRenderMessages(
              inner,
              messages.map((m: any, i: number) => ({
                ...m,
                id: String(i + 1),
                ts: T + i * 1000,
                status: 'sent'
              }))
            );
            // The render hook has no single-upload source callback. Supply fixture
            // pixels directly, leaving the real image/caption layout unchanged.
            for (const image of inner.querySelectorAll<HTMLImageElement>('img')) {
              image.src =
                'data:image/svg+xml,' +
                encodeURIComponent(
                  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="100"><rect width="240" height="100" fill="#8bb9b1"/><circle cx="175" cy="35" r="18" fill="#f4de99"/><path d="M0 100L65 35L125 100L185 60L240 100" fill="#547c73"/></svg>'
                );
              image.classList.remove('invisible');
            }
            await document.fonts.ready;
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const scroll = inner.closest<HTMLElement>('.cyc-message-list-scroll')!;
            scroll.scrollTop = scroll.scrollHeight;
          },
          {messages, T}
        );
      await render(scene);
      await page.locator('.cyc-message img').evaluateAll(async (images) => {
        await Promise.all(images.map((image) => (image as HTMLImageElement).decode()));
      });
      const sceneSizes = await page.locator('#cyc-thread-pane [data-mid]').evaluateAll((nodes) =>
        nodes.map((node) => {
          const bubble = node.querySelector('.cyc-message-content')!;
          const {width, height} = bubble.getBoundingClientRect();
          return {width, height, block: !!bubble.querySelector('.cyc-block-body')};
        })
      );
      expect(sceneSizes).toHaveLength(6);
      expect(sceneSizes[4].block).toBe(false);
      expect(sceneSizes[5].block).toBe(false);
      const stem = `${info.project.name}-${width}-${theme}`;
      const baseline = process.env.CYC_WIDTH_BASELINE;
      if (baseline) {
        const before = JSON.parse(readFileSync(join(baseline, `${stem}-scene.json`), 'utf8'));
        for (const i of [1, 3, 4, 5]) {
          expect(sceneSizes[i].width, `scene ${i} width vs base`).toBe(before[i].width);
          expect(sceneSizes[i].height, `scene ${i} height vs base`).toBe(before[i].height);
        }
      }
      const evidence = process.env.CYC_WIDTH_EVIDENCE;
      if (evidence) {
        mkdirSync(evidence, {recursive: true});
        writeFileSync(join(evidence, `${stem}-scene.json`), JSON.stringify(sceneSizes, null, 2));
        await page.screenshot({
          path: join(evidence, `${stem}.png`),
          fullPage: true
        });
      }
      // Exercise both directions, semantic blocks and reply metadata.
      await render(
        ['claude', 'user'].flatMap((role) => [
          ...shapes.map((text) => ({role, kind: 'text', text})),
          {role, kind: 'text', text: 'ok'},
          {role, kind: 'text', text: 'Yes, done'},
          {
            role,
            kind: 'text',
            text: 'ok',
            replyTo: {ts: T - 1, role: 'claude', title: 'Claude', text: 'One line\nAnother line'}
          }
        ])
      );
      const measured = await page.evaluate(() => {
        const nodes = [...document.querySelectorAll<HTMLElement>('#cyc-thread-pane [data-mid]')];
        return nodes.map((node) => {
          const frame = node.querySelector<HTMLElement>('.cyc-message-frame')!;
          const bubble = node.querySelector<HTMLElement>('.cyc-message-content')!;
          const stamp = node.querySelector<HTMLElement>('.cyc-stamp')!;
          const b = bubble.getBoundingClientRect();
          const s = stamp.getBoundingClientRect();
          const width = b.width;
          let stampOverlapsText = false;
          const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            if (!text.textContent?.trim() || text.parentElement?.closest('.cyc-stamp')) continue;
            const range = document.createRange();
            range.selectNodeContents(text);
            for (const r of range.getClientRects()) {
              if (
                Math.min(r.right, s.right) - Math.max(r.left, s.left) > 0.5 &&
                Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top) > 0.5
              )
                stampOverlapsText = true;
            }
          }
          // Reference the original compact layout without a block minimum.
          frame.style.minWidth = '0';
          bubble.style.width = 'auto';
          const compact = bubble.getBoundingClientRect().width;
          frame.style.removeProperty('min-width');
          bubble.style.removeProperty('width');
          const row = node.getBoundingClientRect();
          return {
            width,
            compact,
            rowWidth: row.width,
            stampInside: s.left >= b.left && s.right <= b.right + 1 && s.bottom <= b.bottom + 1,
            stampAtEnd: Math.abs(s.right - (b.right - 10)) <= 1,
            stampOverlapsText
          };
        });
      });
      if (evidence)
        writeFileSync(
          join(evidence, `${info.project.name}-${width}-${theme}.json`),
          JSON.stringify(measured, null, 2)
        );
      expect(measured).toHaveLength(22);
      for (let i = 0; i < measured.length; i++) {
        const m = measured[i];
        const block = i % 11 < shapes.length;
        const frameMax = width === 390 ? m.rowWidth - 44 : 480;
        const minimum = width === 390 ? frameMax * 0.78 : 352;
        if (block) expect(m.width, `block ${i} minimum`).toBeGreaterThanOrEqual(minimum - 1);
        else expect(m.width, `compact ${i} unchanged`).toBeCloseTo(m.compact, 0);
        expect(m.width).toBeLessThanOrEqual(frameMax + 1);
        expect(m.stampInside, `stamp ${i} inside bubble`).toBe(true);
        expect(m.stampAtEnd, `stamp ${i} at inline end`).toBe(true);
        expect(m.stampOverlapsText, `stamp ${i} does not overlap text`).toBe(false);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
    });
  }
}
