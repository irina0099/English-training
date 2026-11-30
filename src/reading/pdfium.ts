import type { WrappedPdfiumModule } from '@embedpdf/pdfium';
import type { Glyph } from './glyphs';

// PDFium, the PDF engine of Chrome, for one thing: where each printed letter is. Its text API
// gives every character's box exactly around the letter as printed, so a word's highlight can run
// from the edge of its first letter to the edge of its last. Pages are still drawn by pdf.js.

let lib: Promise<WrappedPdfiumModule> | null = null;

function pdfium(): Promise<WrappedPdfiumModule> {
  lib ??= (async () => {
    const [{ init }, wasm] = await Promise.all([import('@embedpdf/pdfium'), import('@embedpdf/pdfium/pdfium.wasm?url')]);
    const wasmBinary = await (await fetch(wasm.default)).arrayBuffer();
    const m = await init({ wasmBinary });
    m.PDFiumExt_Init();
    return m;
  })();
  lib.catch(() => (lib = null));
  return lib;
}

/** For tests (Node): PDFium from the wasm file's bytes. */
export function usePdfium(make: () => Promise<WrappedPdfiumModule>) {
  lib = make();
}

/** The one magazine open in PDFium: its file sits in PDFium's memory while it's open. */
let open: { key: string; doc: Promise<{ m: WrappedPdfiumModule; doc: number; buf: number }> } | null = null;

function openDoc(key: string, bytes: () => Promise<ArrayBuffer>) {
  if (open?.key !== key) {
    void closeDoc();
    const doc = (async () => {
      const [m, data] = await Promise.all([pdfium(), bytes()]);
      const buf = m.pdfium.wasmExports.malloc(data.byteLength);
      if (!buf) throw new Error('PDFium: out of memory');
      // Emscripten's view of its memory (renewed when memory grows, so read after malloc).
      (m.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8.set(new Uint8Array(data), buf);
      const doc = m.FPDF_LoadMemDocument(buf, data.byteLength, '');
      if (!doc) {
        m.pdfium.wasmExports.free(buf);
        throw new Error(`PDFium: can't open (${m.FPDF_GetLastError()})`);
      }
      return { m, doc, buf };
    })();
    open = { key, doc };
    doc.catch(() => {
      if (open?.doc === doc) open = null;
    });
  }
  return open!.doc;
}

/** Frees the magazine's file from PDFium's memory (only that magazine's, when a key is given). */
export async function closeDoc(key?: string): Promise<void> {
  if (key && open?.key !== key) return;
  const was = open;
  open = null;
  if (!was) return;
  const d = await was.doc.catch(() => null);
  if (!d) return;
  d.m.FPDF_CloseDocument(d.doc);
  d.m.pdfium.wasmExports.free(d.buf);
}

/**
 * Every character on a page, in the page's order, with the left and right edges of its letter as
 * printed, in viewport pixels. Characters PDFium adds itself (spaces, line ends) are left out.
 */
export async function pdfiumGlyphs(
  key: string,
  bytes: () => Promise<ArrayBuffer>,
  pageIndex: number,
  toViewport: (x: number, y: number) => number[],
): Promise<Glyph[]> {
  const opening = openDoc(key, bytes);
  const { m, doc } = await opening;
  // Closed meanwhile (another magazine was opened): its memory is gone.
  if (open?.doc !== opening) throw new Error('PDFium: closed');
  const page = m.FPDF_LoadPage(doc, pageIndex);
  if (!page) throw new Error('PDFium: no page');
  const text = m.FPDFText_LoadPage(page);
  const out: Glyph[] = [];
  // Room for four doubles the calls write their answers into.
  const mem = m.pdfium.wasmExports.malloc(32);
  const at = (i: number) => m.pdfium.getValue(mem + i * 8, 'double');
  try {
    if (!text) throw new Error('PDFium: no text');
    const n = m.FPDFText_CountChars(text);
    for (let i = 0; i < n; i++) {
      if (m.FPDFText_IsGenerated(text, i) === 1) continue;
      const code = m.FPDFText_GetUnicode(text, i);
      const ch = code ? String.fromCodePoint(code) : '';
      // The letter's own box (left, right, bottom, top), and where its baseline is.
      if (!m.FPDFText_GetCharBox(text, i, mem, mem + 8, mem + 16, mem + 24)) continue;
      const left = at(0);
      const right = at(1);
      if (!m.FPDFText_GetCharOrigin(text, i, mem, mem + 8)) continue;
      const base = at(1);
      const [x0, y0] = toViewport(left, base);
      const [x1, y1] = toViewport(right, base);
      out.push({ ch, x0, y0, x1, y1 });
    }
  } finally {
    m.pdfium.wasmExports.free(mem);
    if (text) m.FPDFText_ClosePage(text);
    m.FPDF_ClosePage(page);
  }
  return out;
}
