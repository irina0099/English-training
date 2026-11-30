import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { charBoxes, pageGlyphs } from '../src/reading/glyphs';

// A page whose letters are placed with everything that moves them (letter and word spacing,
// stretch, kerning in TJ, a scaled page matrix), and where each one should end up.

async function pdfjs() {
  // The build for older engines: Node lacks some of what the browsers' build uses.
  const m = await import('pdfjs-dist/legacy/build/pdf.mjs');
  m.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;
  return m;
}

const SIZE = 12;

async function makePdf() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 300]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.node.setFontDictionary(PDFName.of('F1'), font.ref);
  // Raw content, so every text operator can be used.
  const content = [
    'BT /F1 12 Tf 1 0 0 1 20 250 Tm 0.6 Tc 3 Tw 90 Tz [(Wav) 120 (es of) ( fine) -400 (words)] TJ ET',
    'q 1.5 0 0 1.5 10 0 cm BT /F1 12 Tf 0 Tc 0 Tw 100 Tz 10 100 Td (Two lines) Tj ET Q',
  ].join('\n');
  const stream = doc.context.flateStream(content);
  page.node.set(PDFName.of('Contents'), doc.context.register(stream));
  return { bytes: await doc.save(), font };
}

/** Where each letter of a TJ array should start and end, in PDF units across. */
function expected(font: { widthOfTextAtSize(t: string, s: number): number }, parts: (string | number)[], x0: number, tc: number, tw: number, th: number, scale = 1) {
  const out: [string, number, number][] = [];
  let x = 0;
  for (const p of parts) {
    if (typeof p === 'number') {
      x -= (p / 1000) * SIZE * th;
      continue;
    }
    for (const ch of p) {
      const w = font.widthOfTextAtSize(ch, SIZE);
      out.push([ch, x0 + x * scale, x0 + (x + w * th) * scale]);
      x += (w + tc + (ch === ' ' ? tw : 0)) * th;
    }
  }
  return out;
}

describe('letters on the page', () => {
  it('finds where each printed letter starts and ends', async () => {
    const m = await pdfjs();
    const { bytes, font } = await makePdf();
    const doc = await m.getDocument({ data: bytes, useWorkerFetch: false }).promise;
    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const glyphs = await pageGlyphs(page as never, viewport, m.OPS as unknown as Record<string, number>, m.AnnotationMode.DISABLE);
    const want = [
      ...expected(font, ['Wav', 120, 'es of', ' fine', -400, 'words'], 20, 0.6, 3, 0.9),
      ...expected(font, ['Two lines'], 10 + 10 * 1.5, 0, 0, 1, 1.5),
    ];
    expect(glyphs.map((g) => g.ch).join('')).toBe(want.map((w) => w[0]).join(''));
    glyphs.forEach((g, i) => {
      expect(g.x0).toBeCloseTo(want[i][1], 3);
      expect(g.x1).toBeCloseTo(want[i][2], 3);
    });

    // Matched to the page's text as pdf.js reads it: every letter gets its own place.
    const content = await page.getTextContent();
    const items = content.items.filter((i) => 'str' in i && i.str !== '') as { str: string }[];
    const boxes = charBoxes(items, glyphs);
    const placed = items.flatMap((item, n) => [...item.str].map((ch, i) => [ch, boxes[n]?.[i * 2], boxes[n]?.[i * 2 + 1]] as const)).filter(([ch]) => ch.trim());
    const letters = want.filter((w) => w[0].trim());
    expect(placed.map((p) => p[0]).join('')).toBe(letters.map((w) => w[0]).join(''));
    placed.forEach(([, a, b], i) => {
      expect(a).toBeCloseTo(letters[i][1], 3);
      expect(b).toBeCloseTo(letters[i][2], 3);
    });
    await doc.loadingTask.destroy();
  });

  it('shares a ligature between its letters and leaves out what it cannot match', () => {
    const glyphs = [
      { ch: 'ﬁ', x0: 0, y0: 10, x1: 10, y1: 10 },
      { ch: 'n', x0: 10, y0: 10, x1: 16, y1: 10 },
      { ch: 'e', x0: 16, y0: 10, x1: 22, y1: 10 },
    ];
    const [fine, other] = charBoxes([{ str: 'fine' }, { str: 'xyz' }], glyphs);
    expect([...fine!]).toEqual([0, 5, 5, 10, 10, 16, 16, 22]);
    expect(other).toBeNull();
  });
});
