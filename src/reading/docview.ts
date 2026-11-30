import type { PDFPageProxy, RenderTask } from 'pdfjs-dist';
import { drawPage, fitLineWidths, makeTextLayer, openDoc } from './pdf';
import { indexText, type TextIndex } from './text';

// A PDF magazine as one column of pages, like Preview, built for iPhone:
// - scrolling is the browser's own (smooth, with momentum), not moved by script;
// - zoom changes the page width; while fingers pinch, the column is only stretched on
//   screen, and when they let go the pages are laid out again at the new size;
// - only pages near the screen get their picture and text; the rest are empty boxes;
// - a page's picture is drawn for the page at its normal size; zoomed in, the part of the page
//   on screen is drawn again, sharp, over it (see `sharpen`), as PDF viewers do. Redrawing whole
//   pages at four times the size took seconds on iPhone, and the page stayed blurry meanwhile.

/** Pages are measured in these units across, whatever the zoom (Markup and notes use them). */
export const UNITS = 600;
const GAP = 8;
const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;
/**
 * The invisible text over a page is laid out once at this width and only scaled when zooming:
 * laying text out again at every zoom was slow, and at each new size the browser's letter widths
 * came out a little different, so the words drifted off the printed ones.
 */
const TEXT_WIDTH = 1000;
/** Safari's limit for one canvas is about 16.7 million pixels. */
const MAX_PIXELS = 16_000_000;
/** The sharp part of a zoomed page: enough for the screen and some around it, and quick to draw. */
const DETAIL_PIXELS = 8_000_000;

/** The sharp drawing of the part of a page on screen, and where it is, in page widths and heights. */
interface Detail {
  canvas: HTMLCanvasElement;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Pixels across the whole page it was drawn for. */
  scale: number;
}

interface Slot {
  el: HTMLElement;
  page: PDFPageProxy;
  /** Page size in PDF points. */
  w: number;
  h: number;
  top: number;
  height: number;
  img: HTMLImageElement | null;
  /** Picture width in device pixels, or 0 while drawing. */
  drawn: number;
  text: HTMLElement | null;
  textIndex: TextIndex | null;
  textPromise: Promise<void> | null;
  overlay: HTMLElement;
  detail?: Detail | null;
}

export class DocView {
  slots: Slot[] = [];
  zoom = 1;
  private alive = true;
  private width = 390;
  private queue = false;
  private sharpenTimer = 0;
  /** The sharp drawing being made, stopped when the zoom or the place on the page changes. */
  private sharpening: { task: RenderTask; slot: Slot } | null = null;
  private raf = 0;
  private pinch: { startZoom: number; cx: number; cy: number } | null = null;

  constructor(
    public scroller: HTMLElement,
    public col: HTMLElement,
    private key: string,
    private onChange: () => void,
    /** Draws the learner's notes on a page (highlights, Markup); called when a page is laid out. */
    private decorate: (pg: number, overlay: HTMLElement) => void,
  ) {}

  get pageWidth() {
    return this.width * this.zoom;
  }

  async init(): Promise<void> {
    const doc = await openDoc(this.key);
    // All at once: one by one, a long issue waited for the worker hundreds of times in a row.
    const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
    if (!this.alive) return;
    for (const [i, page] of pages.entries()) {
      const n = i + 1;
      const vp = page.getViewport({ scale: 1 });
      const el = document.createElement('div');
      el.className = 'pdf-page';
      el.dataset.page = String(n);
      const overlay = document.createElement('div');
      overlay.className = 'pg-overlay';
      el.appendChild(overlay);
      this.col.appendChild(el);
      this.slots.push({ el, page, w: vp.width, h: vp.height, top: 0, height: 0, img: null, drawn: 0, text: null, textIndex: null, textPromise: null, overlay });
    }
    this.width = this.scroller.clientWidth;
    this.layout();
    this.slots.forEach((s, i) => this.decorate(i + 1, s.overlay));
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    window.addEventListener('resize', this.onResize);
    this.bindZoom();
    this.update();
  }

  destroy() {
    this.alive = false;
    clearTimeout(this.sharpenTimer);
    this.sharpenTimer = 0;
    this.sharpening?.task.cancel();
    this.scroller.removeEventListener('scroll', this.onScroll);
    window.removeEventListener('resize', this.onResize);
    cancelAnimationFrame(this.raf);
    for (const s of this.slots) {
      this.release(s, true);
      // Frees what pdf.js keeps for the page (its drawing instructions, its text).
      // The document may already be closed (the magazine was removed): nothing left to free.
      try {
        s.page.cleanup();
      } catch {
        // Already freed with its document.
      }
    }
  }

  // ——— Layout ———

  private layout() {
    const pw = this.pageWidth;
    // Pages start below the space kept for the floating header (the column's top offset).
    let top = this.col.offsetTop;
    this.col.style.width = `${pw}px`;
    // Page units in CSS pixels, for text notes and the text layer.
    this.col.style.setProperty('--pu', String(pw / UNITS));
    for (const s of this.slots) {
      s.height = (pw * s.h) / s.w;
      s.top = top;
      s.el.style.width = `${pw}px`;
      s.el.style.height = `${s.height}px`;
      s.el.style.setProperty('--total-scale-factor', String(pw / s.w));
      top += s.height + GAP;
    }
    // The text layers only scale with the page: nothing in them is laid out again.
    for (const s of this.slots) if (s.text) s.text.style.transform = `scale(${pw / TEXT_WIDTH})`;
  }

  private onResize = () => {
    const w = this.scroller.clientWidth;
    if (Math.abs(w - this.width) < 1) return;
    const pg = this.pageAt(this.scroller.scrollTop + 1);
    this.width = w;
    this.layout();
    this.scrollToPage(pg);
  };

  private onScroll = () => {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.update());
    // Moving around a zoomed page: draw what came on screen sharp once the page slows down.
    if (this.zoom > 1) this.sharpenSoon(120);
  };

  /** The page number at a vertical position in the column. */
  pageAt(y: number): number {
    let n = 1;
    for (let i = 0; i < this.slots.length; i++) if (this.slots[i].top <= y) n = i + 1;
    return n;
  }

  topOf(pg: number): number {
    return this.slots[pg - 1]?.top ?? 0;
  }

  bottomOf(pg: number): number {
    const s = this.slots[pg - 1];
    return s ? s.top + s.height : 0;
  }

  /** The scroll position that shows a page's top just under the floating header. */
  scrollTargetOf(pg: number): number {
    return this.topOf(pg) - this.col.offsetTop;
  }

  scrollToPage(pg: number, offset = 0) {
    this.scroller.scrollTop = this.scrollTargetOf(pg) + offset;
  }

  // ——— Drawing what's on screen ———

  private update() {
    if (!this.alive) return;
    const top = this.scroller.scrollTop;
    const h = this.scroller.clientHeight;
    const near = (s: Slot, k: number) => s.top + s.height > top - h * k && s.top < top + h * (1 + k);
    for (const s of this.slots) {
      if (near(s, 1)) void this.ensureText(s);
      else if (!near(s, 3)) this.release(s, false);
    }
    void this.drain();
    this.onChange();
  }

  /** Keeps pictures for the pages around the screen, drawn at the resolution the zoom needs. */
  private async drain() {
    if (this.queue) return;
    this.queue = true;
    try {
      for (;;) {
        if (!this.alive) return;
        const top = this.scroller.scrollTop;
        const h = this.scroller.clientHeight;
        const middle = top + h / 2;
        // The page at its normal size (zoomed in, the part on screen is drawn sharp over it).
        // Twice the page width at most: iPhone's screens are 3x, but a page drawn at 3x has
        // more than twice the pixels to draw and keep, for a difference the eye barely sees.
        const want = Math.round(this.width * Math.min(window.devicePixelRatio || 1, 2));
        const todo = this.slots
          .filter((s) => s.top + s.height > top - h * 0.5 && s.top < top + h * 1.5)
          .filter((s) => !s.drawn || Math.abs(s.drawn - Math.min(want, cap(s))) > s.drawn * 0.15)
          .sort((a, b) => Math.abs(a.top + a.height / 2 - middle) - Math.abs(b.top + b.height / 2 - middle));
        const s = todo[0];
        if (!s) return;
        const width = Math.min(want, cap(s));
        // A page that fails to draw (out of memory, a broken page) waits for the next scroll.
        const blob = await drawPage(s.page, width).catch(() => null);
        if (!this.alive || !blob) return;
        if (!s.img) {
          s.img = document.createElement('img');
          s.img.className = 'pdf-img';
          s.img.alt = '';
          s.img.draggable = false;
          s.el.insertBefore(s.img, s.el.firstChild);
        } else URL.revokeObjectURL(s.img.src);
        s.img.src = URL.createObjectURL(blob);
        s.drawn = width;
      }
    } finally {
      this.queue = false;
    }
  }

  /** The invisible text over a page, so words can be selected. */
  ensureText(s: Slot): Promise<void> {
    s.textPromise ??= (async () => {
      const text = await makeTextLayer(s.page, TEXT_WIDTH / s.w, this.key);
      if (!this.alive || s.textPromise === null) return;
      text.style.setProperty('--total-scale-factor', String(TEXT_WIDTH / s.w));
      // pdf.js sizes the layer with variables only its own viewer defines: set the size here.
      text.style.width = `${TEXT_WIDTH}px`;
      text.style.height = `${(TEXT_WIDTH * s.h) / s.w}px`;
      text.style.transformOrigin = '0 0';
      text.style.transform = `scale(${this.pageWidth / TEXT_WIDTH})`;
      s.el.insertBefore(text, s.overlay);
      fitLineWidths(text);
      s.text = text;
      s.textIndex = indexText(text);
      // Highlights on this page are drawn again from its words, now that they are laid out.
      this.decorate(this.slots.indexOf(s) + 1, s.overlay);
    })().catch(() => {
      s.textPromise = null;
    });
    return s.textPromise;
  }

  private texts = new Map<number, Promise<string>>();

  /**
   * A page's text for searching, exactly as its text layer will hold it (each line as pdf.js
   * gives it, a space at line ends), so a match's offsets work with the page's TextIndex.
   */
  pageText(pg: number): Promise<string> {
    const s = this.slots[pg - 1];
    if (!s) return Promise.resolve('');
    let p = this.texts.get(pg);
    if (!p) {
      p = s.page
        .getTextContent()
        .then((c) => c.items.map((i) => ('str' in i ? i.str + (i.hasEOL ? ' ' : '') : '')).join(''))
        .catch(() => '');
      this.texts.set(pg, p);
    }
    return p;
  }

  textOf(pg: number): Promise<TextIndex | null> {
    const s = this.slots[pg - 1];
    if (!s) return Promise.resolve(null);
    return this.ensureText(s).then(() => s.textIndex);
  }

  indexOf(pg: number): TextIndex | null {
    return this.slots[pg - 1]?.textIndex ?? null;
  }

  // ——— Sharp drawing of a zoomed page ———

  private sharpenDue = 0;

  private sharpenSoon(delay: number) {
    const due = performance.now() + delay;
    // A drawing already due sooner (just after a zoom) isn't put off by the scroll it caused.
    if (this.sharpenTimer && this.sharpenDue <= due) return;
    clearTimeout(this.sharpenTimer);
    this.sharpenDue = due;
    this.sharpenTimer = window.setTimeout(() => {
      this.sharpenTimer = 0;
      void this.sharpen();
    }, delay);
  }

  /**
   * Draws the part of each page on screen (and some around it) at the screen's full sharpness,
   * straight onto a canvas over the page's picture. Only that part is drawn, so it is quick even
   * zoomed in four times; the drawing it replaces stays until the new one is ready.
   */
  private async sharpen() {
    if (!this.alive || this.pinch) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = this.pageWidth;
    const scale = pw * dpr;
    const view = this.scroller.getBoundingClientRect();
    const wanted: { s: Slot; x: number; y: number; w: number; h: number }[] = [];
    for (const s of this.slots) {
      const r = s.el.getBoundingClientRect();
      const vx0 = Math.max(r.left, view.left);
      const vx1 = Math.min(r.right, view.right);
      const vy0 = Math.max(r.top, view.top);
      const vy1 = Math.min(r.bottom, view.bottom);
      // Not on screen, not zoomed in, or the page's own picture is already as sharp as the screen.
      if (vx1 <= vx0 || vy1 <= vy0 || this.zoom <= 1.02 || scale <= s.drawn * 1.1) {
        this.dropDetail(s);
        continue;
      }
      const d = s.detail;
      // Already drawn at this zoom and covering what's on screen: nothing to do.
      const fx0 = (vx0 - r.left) / r.width;
      const fx1 = (vx1 - r.left) / r.width;
      const fy0 = (vy0 - r.top) / r.height;
      const fy1 = (vy1 - r.top) / r.height;
      if (d && Math.abs(d.scale - scale) < 1 && d.x <= fx0 + 1e-4 && d.y <= fy0 + 1e-4 && d.x + d.w >= fx1 - 1e-4 && d.y + d.h >= fy1 - 1e-4) continue;
      // What's on screen and a quarter of a screen around it, as far as the pixels allow.
      let mx = view.width * 0.25;
      let my = view.height * 0.25;
      const px = (mx2: number, my2: number) => (vx1 - vx0 + 2 * mx2) * (vy1 - vy0 + 2 * my2) * dpr * dpr;
      if (px(mx, my) > DETAIL_PIXELS) mx = my = 0;
      const x0 = Math.max(0, (vx0 - mx - r.left) / r.width);
      const x1 = Math.min(1, (vx1 + mx - r.left) / r.width);
      const y0 = Math.max(0, (vy0 - my - r.top) / r.height);
      const y1 = Math.min(1, (vy1 + my - r.top) / r.height);
      wanted.push({ s, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    // The page filling most of the screen first.
    wanted.sort((a, b) => b.w * b.h * b.s.height - a.w * a.h * a.s.height);
    this.sharpening?.task.cancel();
    this.sharpening = null;
    for (const want of wanted) {
      const { s } = want;
      const vp = s.page.getViewport({ scale: scale / s.w });
      const k = Math.min(1, Math.sqrt(DETAIL_PIXELS / (want.w * vp.width * want.h * vp.height)));
      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-detail';
      canvas.width = Math.max(1, Math.round(want.w * vp.width * k));
      canvas.height = Math.max(1, Math.round(want.h * vp.height * k));
      const task = s.page.render({
        canvas,
        viewport: vp,
        transform: [k, 0, 0, k, -want.x * vp.width * k, -want.y * vp.height * k],
      });
      const mine = { task, slot: s };
      this.sharpening = mine;
      try {
        await task.promise;
      } catch {
        // Stopped for a newer one, or out of memory: the page keeps what it had.
        canvas.width = canvas.height = 0;
        if (this.sharpening === mine) this.sharpening = null;
        return;
      }
      if (this.sharpening !== mine || !this.alive) {
        canvas.width = canvas.height = 0;
        return;
      }
      canvas.style.cssText = `left:${want.x * 100}%;top:${want.y * 100}%;width:${want.w * 100}%;height:${want.h * 100}%`;
      this.dropDetail(s);
      s.el.insertBefore(canvas, s.img?.nextSibling ?? s.el.firstChild);
      s.detail = { canvas, scale, ...want };
    }
    this.sharpening = null;
  }

  private dropDetail(s: Slot) {
    if (!s.detail) return;
    s.detail.canvas.remove();
    // Free the canvas memory right away: iPhone has a tight limit for canvases.
    s.detail.canvas.width = s.detail.canvas.height = 0;
    s.detail = null;
  }

  private release(s: Slot, all: boolean) {
    this.dropDetail(s);
    if (s.img) {
      URL.revokeObjectURL(s.img.src);
      s.img.remove();
      s.img = null;
      s.drawn = 0;
    }
    if (s.text && (all || !this.hasSelectionIn(s.text))) {
      s.text.remove();
      s.text = null;
      s.textIndex = null;
      s.textPromise = null;
    }
  }

  private hasSelectionIn(el: HTMLElement) {
    const sel = window.getSelection();
    return !!sel && sel.rangeCount > 0 && !sel.isCollapsed && el.contains(sel.getRangeAt(0).startContainer);
  }

  // ——— Zoom ———

  /** Zooms keeping the point under (clientX, clientY) in place. */
  zoomTo(zoom: number, clientX: number, clientY: number, soon = true) {
    const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
    const r = this.scroller.getBoundingClientRect();
    const fx = clientX - r.left;
    const fy = clientY - r.top;
    const pg = this.pageAt(this.scroller.scrollTop + fy);
    const s = this.slots[pg - 1];
    // Where the point is: on which page, and how far into it.
    const inX = (this.scroller.scrollLeft + fx) / this.pageWidth;
    const inY = s ? (this.scroller.scrollTop + fy - s.top) / s.height : 0;
    this.zoom = z;
    this.layout();
    this.scroller.scrollLeft = inX * this.pageWidth - fx;
    if (s) this.scroller.scrollTop = s.top + inY * s.height - fy;
    this.update();
    // The part on screen is drawn sharp right away; while a trackpad or wheel is still zooming,
    // once it pauses, so each small step doesn't start a drawing of its own.
    this.sharpenSoon(soon ? 0 : 120);
  }

  private stretch(k: number, cx: number, cy: number) {
    const r = this.scroller.getBoundingClientRect();
    const ox = this.scroller.scrollLeft + cx - r.left;
    const oy = this.scroller.scrollTop + cy - r.top;
    this.col.style.transformOrigin = `${ox}px ${oy}px`;
    this.col.style.transform = k === 1 ? '' : `scale(${k})`;
  }

  private bindZoom() {
    const el = this.scroller;
    type GestureEvent = Event & { scale: number; clientX: number; clientY: number };
    const begin = (cx: number, cy: number) => {
      this.pinch = { startZoom: this.zoom, cx, cy };
    };
    const move = (scale: number) => {
      if (!this.pinch) return;
      const z = Math.max(MIN_ZOOM * 0.7, Math.min(MAX_ZOOM * 1.3, this.pinch.startZoom * scale));
      this.stretch(z / this.pinch.startZoom, this.pinch.cx, this.pinch.cy);
    };
    const end = (scale: number) => {
      if (!this.pinch) return;
      const { startZoom, cx, cy } = this.pinch;
      this.pinch = null;
      this.stretch(1, cx, cy);
      this.zoomTo(startZoom * scale, cx, cy);
    };
    if ('ongesturestart' in window) {
      // Safari's pinch events: two fingers, with the scale already worked out.
      let last = 1;
      el.addEventListener('gesturestart', (e) => {
        e.preventDefault();
        const g = e as GestureEvent;
        last = 1;
        begin(g.clientX, g.clientY);
      });
      el.addEventListener('gesturechange', (e) => {
        e.preventDefault();
        last = (e as GestureEvent).scale;
        move(last);
      });
      el.addEventListener('gestureend', (e) => {
        e.preventDefault();
        end((e as GestureEvent).scale || last);
      });
    } else {
      // Other browsers: work the pinch out from two touches.
      let d0 = 0;
      let last = 1;
      const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
      el.addEventListener(
        'touchstart',
        (e) => {
          if (e.touches.length !== 2) return;
          d0 = dist(e.touches);
          last = 1;
          begin((e.touches[0].clientX + e.touches[1].clientX) / 2, (e.touches[0].clientY + e.touches[1].clientY) / 2);
        },
        { passive: true },
      );
      el.addEventListener(
        'touchmove',
        (e) => {
          if (!this.pinch || e.touches.length !== 2) return;
          e.preventDefault();
          last = dist(e.touches) / d0;
          move(last);
        },
        { passive: false },
      );
      el.addEventListener('touchend', () => end(last), { passive: true });
    }
    // Trackpads and Ctrl + wheel on a computer.
    el.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        this.zoomTo(this.zoom * Math.exp(-e.deltaY / 200), e.clientX, e.clientY, false);
      },
      { passive: false },
    );
  }

  // ——— Positions on a page ———

  /** A point on screen as page units on its page. */
  pointOnPage(clientX: number, clientY: number): { pg: number; x: number; y: number } | null {
    for (let i = 0; i < this.slots.length; i++) {
      const r = this.slots[i].el.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) {
        const k = UNITS / r.width;
        return { pg: i + 1, x: (clientX - r.left) * k, y: (clientY - r.top) * k };
      }
    }
    return null;
  }

  /** Line boxes of a range on its page, as fractions of the page size. */
  rectsOf(pg: number, range: Range): [number, number, number, number][] {
    const s = this.slots[pg - 1];
    if (!s) return [];
    const r = s.el.getBoundingClientRect();
    return mergeLines([...range.getClientRects()].filter((b) => b.width > 0.5))
      .map((b) => [(b.left - r.left) / r.width, (b.top - r.top) / r.height, b.width / r.width, b.height / r.height].map((v) => Math.round(v * 10000) / 10000) as [number, number, number, number]);
  }
}

/**
 * One box per run of text on a line. A range's boxes come word by word (each word of the text
 * layer is placed on its own) and twice over for words it covers whole (the word's box and its
 * text's box): drawn as they come, the see-through highlight would be darker where they overlap.
 */
export function mergeLines(boxes: { left: number; top: number; right: number; bottom: number }[]): DOMRectReadOnly[] {
  const out: { left: number; top: number; right: number; bottom: number }[] = [];
  for (const b of [...boxes].sort((p, q) => p.left - q.left)) {
    const h = b.bottom - b.top;
    const line = out.find((o) => {
      const overlap = Math.min(o.bottom, b.bottom) - Math.max(o.top, b.top);
      return overlap > Math.min(h, o.bottom - o.top) * 0.6 && b.left <= o.right + h * 0.05;
    });
    if (!line) out.push({ left: b.left, top: b.top, right: b.right, bottom: b.bottom });
    else {
      line.right = Math.max(line.right, b.right);
      line.top = Math.min(line.top, b.top);
      line.bottom = Math.max(line.bottom, b.bottom);
    }
  }
  return out
    .sort((p, q) => p.top - q.top || p.left - q.left)
    .map((o) => ({ left: o.left, top: o.top, right: o.right, bottom: o.bottom, width: o.right - o.left, height: o.bottom - o.top, x: o.left, y: o.top }) as DOMRectReadOnly);
}

function cap(s: Slot): number {
  return Math.floor(Math.sqrt(MAX_PIXELS * (s.w / s.h)));
}

/** A saved word's place in a PDF magazine: page and character offset, packed into one number. */
export const packAt = (pg: number, offset: number) => pg * 1_000_000 + offset;
export const unpackAt = (at: number) => ({ pg: Math.floor(at / 1_000_000), offset: at % 1_000_000 });
