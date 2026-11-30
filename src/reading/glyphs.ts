import type { PDFPageProxy } from 'pdfjs-dist';

// Where each printed letter really is. pdf.js's text layer sets every line of text in a stand-in
// font, so the letters inside a line sit only roughly where the magazine's font put them. Here the
// page's drawing instructions are followed the way pdf.js draws them on the canvas (fonts, sizes,
// letter and word spacing, kerning, matrices), giving each letter's exact start and end.

type Matrix = [number, number, number, number, number, number];

/** A letter on the page: where its advance starts and ends on the baseline, in viewport pixels. */
export interface Glyph {
  ch: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Applies `n` first, then `m` (as a canvas's `transform` does). */
const mul = (m: Matrix, n: ArrayLike<number>): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

interface State {
  ctm: Matrix;
  textMatrix: Matrix | null;
  x: number;
  y: number;
  lineX: number;
  lineY: number;
  charSpacing: number;
  wordSpacing: number;
  hScale: number;
  leading: number;
  rise: number;
  fontMatrix: ArrayLike<number>;
  fontSize: number;
  fontDirection: number;
  vertical: boolean;
}

interface FontInfo {
  fontMatrix?: number[];
  vertical?: boolean;
}

interface OpGlyph {
  unicode: string;
  width: number;
  isSpace: boolean;
}

type Ops = Record<string, number>;

/** The fonts a list of drawing instructions uses, once pdf.js has them. */
function fontsOf(page: PDFPageProxy, fnArray: number[], argsArray: unknown[][], OPS: Ops): Promise<Map<string, FontInfo>> {
  const objs = (page as unknown as { commonObjs: { get(id: string, cb: (d: FontInfo) => void, err: (e: unknown) => void): void } }).commonObjs;
  const names = new Set<string>();
  fnArray.forEach((fn, i) => {
    if (fn === OPS.setFont) names.add(argsArray[i][0] as string);
  });
  return Promise.all(
    [...names].map(
      (name) =>
        new Promise<[string, FontInfo]>((resolve) => {
          // A font that never arrives (a broken one) mustn't hold the page's text back.
          const timer = setTimeout(() => resolve([name, {}]), 3000);
          objs.get(
            name,
            (font) => {
              clearTimeout(timer);
              resolve([name, font ?? {}]);
            },
            () => resolve([name, {}]),
          );
        }),
    ),
  ).then((list) => new Map(list));
}

/** Every letter drawn on the page, in drawing order, as the canvas puts it. */
export async function pageGlyphs(page: PDFPageProxy, viewport: { transform: number[] }, OPS: Ops, annotationsOff: number): Promise<Glyph[]> {
  const list = await page.getOperatorList({ annotationMode: annotationsOff });
  const { fnArray, argsArray } = list as unknown as { fnArray: number[]; argsArray: unknown[][] };
  const fonts = await fontsOf(page, fnArray, argsArray, OPS);
  const out: Glyph[] = [];
  const stack: State[] = [];
  let s: State = {
    ctm: viewport.transform.slice(0, 6) as Matrix,
    textMatrix: null,
    x: 0,
    y: 0,
    lineX: 0,
    lineY: 0,
    charSpacing: 0,
    wordSpacing: 0,
    hScale: 1,
    leading: 0,
    rise: 0,
    fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    fontSize: 0,
    fontDirection: 1,
    vertical: false,
  };
  const moveText = (x: number, y: number) => {
    s.x = s.lineX += x;
    s.y = s.lineY += y;
  };

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const a = argsArray[i] ?? [];
    switch (fn) {
      case OPS.save:
        stack.push({ ...s });
        break;
      case OPS.restore:
        if (stack.length) s = stack.pop()!;
        break;
      case OPS.paintFormXObjectBegin:
        stack.push({ ...s });
        if (a[0]) s.ctm = mul(s.ctm, a[0] as number[]);
        break;
      case OPS.paintFormXObjectEnd:
        if (stack.length) s = stack.pop()!;
        break;
      case OPS.transform:
        s.ctm = mul(s.ctm, a as number[]);
        break;
      case OPS.beginText:
        s.textMatrix = null;
        s.x = s.lineX = s.y = s.lineY = 0;
        break;
      case OPS.setCharSpacing:
        s.charSpacing = a[0] as number;
        break;
      case OPS.setWordSpacing:
        s.wordSpacing = a[0] as number;
        break;
      case OPS.setHScale:
        s.hScale = (a[0] as number) / 100;
        break;
      case OPS.setLeading:
        s.leading = -(a[0] as number);
        break;
      case OPS.setTextRise:
        s.rise = a[0] as number;
        break;
      case OPS.setFont: {
        const font = fonts.get(a[0] as string) ?? {};
        let size = a[1] as number;
        s.fontDirection = size < 0 ? -1 : 1;
        if (size < 0) size = -size;
        s.fontSize = size;
        s.fontMatrix = font.fontMatrix ?? [0.001, 0, 0, 0.001, 0, 0];
        s.vertical = !!font.vertical;
        break;
      }
      case OPS.moveText:
        moveText(a[0] as number, a[1] as number);
        break;
      case OPS.setLeadingMoveText:
        s.leading = a[1] as number;
        moveText(a[0] as number, a[1] as number);
        break;
      case OPS.nextLine:
        moveText(0, s.leading);
        break;
      case OPS.setTextMatrix:
        s.textMatrix = Array.from(a[0] as ArrayLike<number>) as Matrix;
        s.x = s.lineX = s.y = s.lineY = 0;
        break;
      case OPS.showText:
      case OPS.showSpacedText:
        showText(a[0] as (OpGlyph | number)[]);
        break;
    }
  }
  return out;

  function showText(glyphs: (OpGlyph | number)[]) {
    if (!s.fontSize || !Array.isArray(glyphs)) return;
    const hScale = s.hScale * s.fontDirection;
    // The canvas: page matrix, then text matrix, then the pen position, then the stretch.
    let m = s.textMatrix ? mul(s.ctm, s.textMatrix) : s.ctm;
    m = mul(m, [1, 0, 0, 1, s.x, s.y + s.rise]);
    m = mul(m, [hScale, 0, 0, 1, 0, 0]);
    const advance = s.fontSize * s.fontMatrix[0];
    let x = 0;
    for (const g of glyphs) {
      if (typeof g === 'number') {
        x += ((s.vertical ? 1 : -1) * g * s.fontSize) / 1000;
        continue;
      }
      const spacing = (g.isSpace ? s.wordSpacing : 0) + s.charSpacing;
      const w = g.width * advance + spacing * s.fontDirection;
      if (!s.vertical) {
        const [x0, y0] = apply(m, x, 0);
        const [x1, y1] = apply(m, x + g.width * advance, 0);
        out.push({ ch: g.unicode ?? '', x0, y0, x1, y1 });
      }
      x += w;
    }
    if (s.vertical) s.y -= x;
    else s.x += x * hScale;
  }
}

/**
 * Each character's start and end (viewport pixels across) for each text item, matched to the
 * letters drawn. Null for a character with no letter of its own: a space pdf.js added between
 * words, or one it couldn't be matched to.
 */
export function charBoxes(items: { str: string }[], glyphs: Glyph[]): (Float64Array | null)[] {
  // Letters one character each: a ligature (ﬁ) is shared out evenly between its characters.
  const chars: { ch: string; x0: number; x1: number; y: number }[] = [];
  for (const g of glyphs) {
    const n = (g.ch || '').normalize('NFKC');
    const len = [...n].length;
    let k = 0;
    for (const ch of n) {
      chars.push({ ch, x0: g.x0 + ((g.x1 - g.x0) * k) / len, x1: g.x0 + ((g.x1 - g.x0) * (k + 1)) / len, y: g.y0 });
      k++;
    }
  }
  let at = 0;
  const same = (a: string, b: string) => a === b;
  /** Finds where `str` continues: nearby, or further on if the next few characters agree too. */
  const find = (str: string[], i: number): number => {
    const c = str[i];
    for (let j = at; j < Math.min(chars.length, at + 12); j++) if (same(chars[j].ch, c)) return j;
    for (let j = at + 12; j < Math.min(chars.length, at + 2000); j++) {
      if (!same(chars[j].ch, c)) continue;
      let ok = true;
      for (let k = 1; k <= 3 && i + k < str.length && ok; k++) {
        const next = str[i + k];
        if (/\s/.test(next)) break;
        ok = chars[j + k] !== undefined && same(chars[j + k].ch, next);
      }
      if (ok) return j;
    }
    return -1;
  };
  return items.map((item) => {
    if (!item.str) return null;
    const str = [...item.str.normalize('NFKC')];
    // Characters, not code points, are what the text layer's offsets count: only plain text is placed.
    if (str.length !== item.str.length) return null;
    const out = new Float64Array(str.length * 2).fill(NaN);
    let y: number | null = null;
    for (let i = 0; i < str.length; i++) {
      if (/\s/.test(str[i])) {
        if (chars[at] && /\s/.test(chars[at].ch)) at++;
        continue;
      }
      const j = find(str, i);
      if (j < 0) return null;
      const c = chars[j];
      // One line: letters on one baseline, going left to right.
      if (y !== null && Math.abs(c.y - y) > 0.5) return null;
      y = c.y;
      out[i * 2] = c.x0;
      out[i * 2 + 1] = c.x1;
      at = j + 1;
    }
    for (let i = 2; i < out.length; i += 2) if (!isNaN(out[i])) {
      for (let p = i - 2; p >= 0; p -= 2) if (!isNaN(out[p])) {
        if (out[i] < out[p] - 0.5) return null;
        break;
      }
    }
    return out;
  });
}
