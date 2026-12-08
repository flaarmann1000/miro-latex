// Export der Miro-Auswahl als PDF.
// Formeln werden aus ihrem LaTeX-Quelltext als Vektorgrafik eingebettet,
// alle anderen Elemente (Formen, Verbinder, Text, …) werden als Vektoren nachgezeichnet.

import { GState, jsPDF } from 'jspdf';
import 'svg2pdf.js'; // erweitert jsPDF um doc.svg()
import { boardPosition, META_KEY, type FormulaMeta } from './board';
import { htmlToText, latexToSvg } from './latex';

const MARGIN = 24;
const FONT = 'helvetica';
const LINE_HEIGHT = 1.2;

/** Miro-Farbnamen für Sticky Notes -> Hex */
const STICKY_COLORS: Record<string, string> = {
  gray: '#f5f6f8',
  light_yellow: '#fff9b1',
  yellow: '#f5d128',
  orange: '#ff9d48',
  light_green: '#d5f692',
  green: '#c9df56',
  dark_green: '#93d275',
  cyan: '#67c6c0',
  light_pink: '#ffcee0',
  pink: '#ea94bb',
  violet: '#c6a2d2',
  red: '#f0939d',
  light_blue: '#a6ccf5',
  blue: '#6cd8fa',
  dark_blue: '#9ea9ff',
  black: '#1a1a1a',
};

/** Ersatz-Reihenfolge, falls Miro keine Ebenen-Indizes liefert (kleiner = weiter hinten). */
const FALLBACK_LAYER: Record<string, number> = {
  frame: 0,
  shape: 1,
  connector: 2,
  sticky_note: 3,
  card: 3,
  image: 4,
  text: 5,
};

// ---------- kleine Vektor-Hilfen ----------

interface Pt {
  x: number;
  y: number;
}
const add = (a: Pt, b: Pt): Pt => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const mul = (a: Pt, k: number): Pt => ({ x: a.x * k, y: a.y * k });
const len = (a: Pt) => Math.hypot(a.x, a.y);
const norm = (a: Pt): Pt => {
  const l = len(a);
  return l > 1e-9 ? { x: a.x / l, y: a.y / l } : { x: 1, y: 0 };
};
/** Senkrechte (im Bildschirm-Koordinatensystem: rechts von der Laufrichtung). */
const perp = (a: Pt): Pt => ({ x: -a.y, y: a.x });

/** Dreht p um den Ursprung; Miro-Rotation ist in Grad im Uhrzeigersinn. */
function rotate(p: Pt, deg: number): Pt {
  if (!deg) return p;
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}

// ---------- Datenstrukturen ----------

interface ConnectorPath {
  kind: 'line' | 'curve';
  /** line: Polylinie; curve: [Start, Kontrollpunkt 1, Kontrollpunkt 2, Ende] */
  pts: Pt[];
  /** Richtung, in die eine Pfeilspitze am Start / Ende zeigt */
  startDir: Pt;
  endDir: Pt;
}

interface Placed {
  item: any;
  /** linke obere Ecke und Größe in Board-Pixeln (ungedreht) */
  left: number;
  top: number;
  width: number;
  height: number;
  rotation: number;
  layer: number;
  path?: ConnectorPath;
}

export interface PdfResult {
  blob: Blob;
  exported: number;
  skipped: string[];
}

function isColor(c: unknown): c is string {
  return typeof c === 'string' && /^#[0-9a-f]{3,8}$/i.test(c);
}

// ---------- Auswahl einsammeln und platzieren ----------

/** Frames und Gruppen durch ihren Inhalt ergänzen, Duplikate entfernen. */
async function expandSelection(items: any[]): Promise<any[]> {
  const result = new Map<string, any>();
  const queue = [...items];
  while (queue.length) {
    const it = queue.shift();
    if (!it || result.has(it.id)) continue;
    if (it.type === 'group' && typeof it.getItems === 'function') {
      queue.push(...(await it.getItems()));
      continue;
    }
    result.set(it.id, it);
    if (it.type === 'frame' && typeof it.getChildren === 'function') {
      queue.push(...(await it.getChildren()));
    }
  }
  return [...result.values()];
}

async function place(item: any): Promise<Placed> {
  const { x, y } = await boardPosition(item);
  const width = item.width ?? 0;
  const height = item.height ?? 0;
  return { item, left: x - width / 2, top: y - height / 2, width, height, rotation: item.rotation ?? 0, layer: 0 };
}

const SIDE_DIR: Record<string, Pt> = {
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

/** Endpunkt eines Verbinders in Board-Koordinaten (+ Austrittsrichtung, falls bekannt). */
async function resolveEndpoint(
  ep: any,
  conn: any,
  getItem: (id: string) => Promise<any>,
): Promise<{ p: Pt; dir: Pt | null }> {
  if (!ep) throw new Error('Verbinder ohne Endpunkt');

  if (ep.item) {
    const t = await place(await getItem(ep.item));
    const side = ep.snapTo && ep.snapTo !== 'auto' ? (ep.snapTo as string) : null;
    let local: Pt; // relativ zur Mitte, ungedreht
    if (ep.position) {
      local = { x: (ep.position.x - 0.5) * t.width, y: (ep.position.y - 0.5) * t.height };
    } else if (side) {
      local = { x: (SIDE_DIR[side].x * t.width) / 2, y: (SIDE_DIR[side].y * t.height) / 2 };
    } else {
      local = { x: 0, y: 0 };
    }
    const center = { x: t.left + t.width / 2, y: t.top + t.height / 2 };
    const p = add(center, rotate(local, t.rotation));

    let dir: Pt | null = side ? SIDE_DIR[side] : null;
    if (!dir && ep.position) {
      const { x, y } = ep.position;
      if (x <= 0.01) dir = SIDE_DIR.left;
      else if (x >= 0.99) dir = SIDE_DIR.right;
      else if (y <= 0.01) dir = SIDE_DIR.top;
      else if (y >= 0.99) dir = SIDE_DIR.bottom;
    }
    return { p, dir: dir ? rotate(dir, t.rotation) : null };
  }

  if (ep.position) {
    // Freies Ende: Position wie bei anderen Elementen ggf. relativ zum Frame.
    const { x, y } = await boardPosition({
      x: ep.position.x,
      y: ep.position.y,
      parentId: conn.parentId,
      relativeTo: conn.relativeTo,
    });
    return { p: { x, y }, dir: null };
  }

  throw new Error('Verbinder-Endpunkt ohne Position');
}

function buildPath(shape: string, a: { p: Pt; dir: Pt | null }, b: { p: Pt; dir: Pt | null }): ConnectorPath {
  const ab = sub(b.p, a.p);
  const l = len(ab);

  if (shape === 'curved') {
    let c1: Pt;
    let c2: Pt;
    if (a.dir && b.dir) {
      c1 = add(a.p, mul(a.dir, l * 0.4));
      c2 = add(b.p, mul(b.dir, l * 0.4));
    } else {
      // Ohne Andockrichtung: sanfter Bogen nach rechts der Laufrichtung.
      const bulge = mul(perp(norm(ab)), l * 0.13);
      c1 = a.dir ? add(a.p, mul(a.dir, l * 0.4)) : add(add(a.p, mul(ab, 1 / 3)), bulge);
      c2 = b.dir ? add(b.p, mul(b.dir, l * 0.4)) : add(add(a.p, mul(ab, 2 / 3)), bulge);
    }
    return { kind: 'curve', pts: [a.p, c1, c2, b.p], startDir: norm(sub(a.p, c1)), endDir: norm(sub(b.p, c2)) };
  }

  if (shape === 'elbowed') {
    const verticalFirst = a.dir ? Math.abs(a.dir.y) > Math.abs(a.dir.x) : Math.abs(ab.y) > Math.abs(ab.x);
    const pts = verticalFirst
      ? [a.p, { x: a.p.x, y: (a.p.y + b.p.y) / 2 }, { x: b.p.x, y: (a.p.y + b.p.y) / 2 }, b.p]
      : [a.p, { x: (a.p.x + b.p.x) / 2, y: a.p.y }, { x: (a.p.x + b.p.x) / 2, y: b.p.y }, b.p];
    const clean = pts.filter((p, i) => i === 0 || len(sub(p, pts[i - 1])) > 0.5);
    const n = clean.length;
    return {
      kind: 'line',
      pts: clean,
      startDir: norm(sub(clean[0], clean[Math.min(1, n - 1)])),
      endDir: norm(sub(clean[n - 1], clean[Math.max(0, n - 2)])),
    };
  }

  return { kind: 'line', pts: [a.p, b.p], startDir: norm(sub(a.p, b.p)), endDir: norm(ab) };
}

async function placeConnector(conn: any, getItem: (id: string) => Promise<any>): Promise<Placed> {
  const a = await resolveEndpoint(conn.start, conn, getItem);
  const b = await resolveEndpoint(conn.end, conn, getItem);
  const path = buildPath(conn.shape ?? 'straight', a, b);
  const xs = path.pts.map((p) => p.x);
  const ys = path.pts.map((p) => p.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return {
    item: conn,
    left,
    top,
    width: Math.max(...xs) - left,
    height: Math.max(...ys) - top,
    rotation: 0,
    layer: 0,
    path,
  };
}

/** Eckpunkte des (ggf. gedrehten) Elements – für den Begrenzungsrahmen. */
function cornerPoints(p: Placed): Pt[] {
  if (p.path) return p.path.pts;
  const c = { x: p.left + p.width / 2, y: p.top + p.height / 2 };
  return [
    { x: -p.width / 2, y: -p.height / 2 },
    { x: p.width / 2, y: -p.height / 2 },
    { x: p.width / 2, y: p.height / 2 },
    { x: -p.width / 2, y: p.height / 2 },
  ].map((q) => add(c, rotate(q, p.rotation)));
}

function shift(p: Placed, dx: number, dy: number) {
  p.left += dx;
  p.top += dy;
  if (p.path) p.path.pts = p.path.pts.map((q) => ({ x: q.x + dx, y: q.y + dy }));
}

async function layerIndex(item: any): Promise<number> {
  try {
    const board = miro.board as any;
    if (typeof board.getLayerIndex === 'function') return await board.getLayerIndex(item);
    if (typeof item.getLayerIndex === 'function') return await item.getLayerIndex();
  } catch {
    /* nicht verfügbar */
  }
  return NaN;
}

// ---------- Zeichnen: Grundbausteine ----------

/** Geschlossenes oder offenes Polygon zeichnen. */
function poly(doc: jsPDF, pts: Pt[], style: 'F' | 'S' | 'FD', closed = true) {
  doc.moveTo(pts[0].x, pts[0].y);
  for (const p of pts.slice(1)) doc.lineTo(p.x, p.y);
  if (closed) doc.close();
  if (style === 'F') doc.fill();
  else if (style === 'S') doc.stroke();
  else doc.fillStroke();
}

/** Zeichnet fn mit Transparenz (0..1) für Füllung und Linie. */
function withOpacity(doc: jsPDF, fill: number, stroke: number, fn: () => void) {
  if (fill >= 1 && stroke >= 1) return fn();
  doc.saveGraphicsState();
  doc.setGState(new GState({ opacity: fill, 'stroke-opacity': stroke }));
  try {
    fn();
  } finally {
    doc.restoreGraphicsState();
  }
}

/** Text in einem Rechteck setzen; bei autoFit wird die Schrift verkleinert, bis alles passt. */
function drawTextBox(
  doc: jsPDF,
  text: string,
  box: { left: number; top: number; width: number; height: number },
  o: {
    fontSize: number;
    color: string;
    align: 'left' | 'center' | 'right';
    vAlign: 'top' | 'middle';
    padding: number;
    autoFit?: boolean;
  },
) {
  if (!text.trim()) return;
  const innerW = Math.max(1, box.width - 2 * o.padding);
  const innerH = Math.max(1, box.height - 2 * o.padding);

  let size = o.fontSize;
  let lines: string[];
  for (;;) {
    doc.setFontSize(size);
    lines = text.split('\n').flatMap((p) => doc.splitTextToSize(p, innerW) as string[]);
    if (!o.autoFit || size <= 6 || lines.length * size * LINE_HEIGHT <= innerH) break;
    size *= 0.9;
  }

  const blockH = lines.length * size * LINE_HEIGHT;
  const y = o.vAlign === 'middle' ? box.top + o.padding + Math.max(0, (innerH - blockH) / 2) : box.top + o.padding;
  const x =
    o.align === 'center'
      ? box.left + box.width / 2
      : o.align === 'right'
        ? box.left + box.width - o.padding
        : box.left + o.padding;

  doc.setTextColor(isColor(o.color) ? o.color : '#1a1a1a');
  doc.text(lines, x, y, { baseline: 'top', align: o.align, lineHeightFactor: LINE_HEIGHT });
}

// ---------- Zeichnen: Formen ----------

/** Umriss einer Miro-Form, zentriert um (0,0), ungedreht. */
function shapeOutline(shape: string, w: number, h: number): Pt[] {
  const hw = w / 2;
  const hh = h / 2;
  const regular = (n: number, offset: number) =>
    Array.from({ length: n }, (_, i) => {
      const a = offset + (i * 2 * Math.PI) / n;
      return { x: hw * Math.cos(a), y: hh * Math.sin(a) };
    });

  switch (shape) {
    case 'circle':
      return regular(72, 0);
    case 'triangle':
      return [
        { x: 0, y: -hh },
        { x: hw, y: hh },
        { x: -hw, y: hh },
      ];
    case 'rhombus':
      return [
        { x: 0, y: -hh },
        { x: hw, y: 0 },
        { x: 0, y: hh },
        { x: -hw, y: 0 },
      ];
    case 'parallelogram': {
      const o = w * 0.25;
      return [
        { x: -hw + o, y: -hh },
        { x: hw, y: -hh },
        { x: hw - o, y: hh },
        { x: -hw, y: hh },
      ];
    }
    case 'trapezoid': {
      const o = w * 0.2;
      return [
        { x: -hw + o, y: -hh },
        { x: hw - o, y: -hh },
        { x: hw, y: hh },
        { x: -hw, y: hh },
      ];
    }
    case 'pentagon':
      return regular(5, -Math.PI / 2);
    case 'hexagon':
      return regular(6, 0);
    case 'octagon':
      return regular(8, Math.PI / 8);
    case 'star':
      return Array.from({ length: 10 }, (_, i) => {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const r = i % 2 === 0 ? 1 : 0.45;
        return { x: hw * r * Math.cos(a), y: hh * r * Math.sin(a) };
      });
    case 'round_rectangle': {
      const r = Math.min(w, h) * 0.15;
      const corners = [
        { cx: hw - r, cy: -hh + r, start: -Math.PI / 2 },
        { cx: hw - r, cy: hh - r, start: 0 },
        { cx: -hw + r, cy: hh - r, start: Math.PI / 2 },
        { cx: -hw + r, cy: -hh + r, start: Math.PI },
      ];
      return corners.flatMap(({ cx, cy, start }) =>
        Array.from({ length: 7 }, (_, i) => {
          const a = start + (i * Math.PI) / 2 / 6;
          return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
        }),
      );
    }
    default:
      return [
        { x: -hw, y: -hh },
        { x: hw, y: -hh },
        { x: hw, y: hh },
        { x: -hw, y: hh },
      ];
  }
}

function drawShape(doc: jsPDF, p: Placed) {
  const s = p.item.style ?? {};
  const fillOpacity = s.fillOpacity ?? 1;
  const borderOpacity = s.borderOpacity ?? 1;
  const hasFill = isColor(s.fillColor) && fillOpacity > 0;
  const hasBorder = isColor(s.borderColor) && (s.borderWidth ?? 0) > 0 && borderOpacity > 0;

  if (hasFill || hasBorder) {
    const center = { x: p.left + p.width / 2, y: p.top + p.height / 2 };
    const pts = shapeOutline(p.item.shape, p.width, p.height).map((q) => add(center, rotate(q, p.rotation)));
    if (hasFill) doc.setFillColor(s.fillColor);
    if (hasBorder) {
      doc.setDrawColor(s.borderColor);
      doc.setLineWidth(s.borderWidth);
      doc.setLineJoin('round');
      if (s.borderStyle === 'dashed') doc.setLineDashPattern([s.borderWidth * 4, s.borderWidth * 3], 0);
      else if (s.borderStyle === 'dotted') doc.setLineDashPattern([s.borderWidth, s.borderWidth * 2], 0);
    }
    withOpacity(doc, hasFill ? fillOpacity : 1, hasBorder ? borderOpacity : 1, () =>
      poly(doc, pts, hasFill && hasBorder ? 'FD' : hasFill ? 'F' : 'S'),
    );
    doc.setLineDashPattern([], 0);
  }

  drawTextBox(doc, htmlToText(p.item.content ?? ''), p, {
    fontSize: s.fontSize ?? 14,
    color: s.color,
    align: s.textAlign ?? 'center',
    vAlign: 'middle',
    padding: 8,
    autoFit: true,
  });
}

// ---------- Zeichnen: Verbinder ----------

function headLength(w: number) {
  return Math.max(10, 4 * w + 4);
}

/** Pfeilspitze / Endmarkierung an tip zeichnen; dir zeigt in Richtung der Spitze. */
function drawCap(doc: jsPDF, tip: Pt, dir: Pt, cap: string, w: number, color: string) {
  if (!cap || cap === 'none' || cap.startsWith('erd')) return;
  const L = headLength(w);
  const H = L * 0.45;
  const n = perp(dir);
  const back = sub(tip, mul(dir, L));
  const left = add(back, mul(n, H));
  const right = sub(back, mul(n, H));

  doc.setLineDashPattern([], 0);
  doc.setDrawColor(color);
  doc.setFillColor(color);
  doc.setLineWidth(w);
  doc.setLineJoin('round');

  switch (cap) {
    case 'arrow':
      doc.setLineCap('round');
      poly(doc, [left, tip, right], 'S', false);
      break;
    case 'stealth':
    case 'rounded_stealth':
      poly(doc, [tip, left, sub(tip, mul(dir, L * 0.7)), right], 'F');
      break;
    case 'filled_triangle':
      poly(doc, [tip, left, right], 'F');
      break;
    case 'triangle':
      doc.setFillColor('#ffffff');
      poly(doc, [tip, left, right], 'FD');
      break;
    case 'filled_oval':
    case 'oval': {
      const r = L * 0.35;
      const c = sub(tip, mul(dir, r));
      if (cap === 'oval') doc.setFillColor('#ffffff');
      doc.circle(c.x, c.y, r, cap === 'oval' ? 'FD' : 'F');
      break;
    }
    case 'filled_diamond':
    case 'diamond': {
      const mid = sub(tip, mul(dir, L / 2));
      if (cap === 'diamond') doc.setFillColor('#ffffff');
      poly(doc, [tip, add(mid, mul(n, H * 0.8)), back, sub(mid, mul(n, H * 0.8))], cap === 'diamond' ? 'FD' : 'F');
      break;
    }
  }
}

/** Punkt auf dem Pfad bei t ∈ [0,1] (für Beschriftungen). */
function pointOnPath(path: ConnectorPath, t: number): Pt {
  if (path.kind === 'curve') {
    const [p0, p1, p2, p3] = path.pts;
    const u = 1 - t;
    return add(
      add(mul(p0, u * u * u), mul(p1, 3 * u * u * t)),
      add(mul(p2, 3 * u * t * t), mul(p3, t * t * t)),
    );
  }
  const segs = path.pts.slice(1).map((p, i) => ({ a: path.pts[i], b: p, l: len(sub(p, path.pts[i])) }));
  let rest = t * segs.reduce((s, g) => s + g.l, 0);
  for (const g of segs) {
    if (rest <= g.l) return add(g.a, mul(sub(g.b, g.a), g.l ? rest / g.l : 0));
    rest -= g.l;
  }
  return path.pts[path.pts.length - 1];
}

function drawConnector(doc: jsPDF, p: Placed) {
  const path = p.path!;
  const s = p.item.style ?? {};
  const color = isColor(s.strokeColor) ? s.strokeColor : '#1a1a1a';
  const w = s.strokeWidth ?? 2;
  const startCap: string = s.startStrokeCap ?? 'none';
  const endCap: string = s.endStrokeCap ?? 'none';

  // Linie unter gefüllten Spitzen etwas kürzen, damit sie nicht hervorsteht.
  const trim = (cap: string) => (cap === 'none' || cap === 'arrow' || cap.startsWith('erd') ? 0 : headLength(w) * 0.5);
  const pts = path.pts.map((q) => ({ ...q }));
  pts[0] = sub(pts[0], mul(path.startDir, trim(startCap)));
  pts[pts.length - 1] = sub(pts[pts.length - 1], mul(path.endDir, trim(endCap)));

  doc.setDrawColor(color);
  doc.setLineWidth(w);
  doc.setLineJoin('round');
  if (s.strokeStyle === 'dashed') {
    doc.setLineCap('butt');
    doc.setLineDashPattern([w * 4, w * 3], 0);
  } else if (s.strokeStyle === 'dotted') {
    doc.setLineCap('round');
    doc.setLineDashPattern([0.01, w * 2.5], 0);
  } else {
    doc.setLineCap('round');
  }

  doc.moveTo(pts[0].x, pts[0].y);
  if (path.kind === 'curve') {
    doc.curveTo(pts[1].x, pts[1].y, pts[2].x, pts[2].y, pts[3].x, pts[3].y);
  } else {
    for (const q of pts.slice(1)) doc.lineTo(q.x, q.y);
  }
  doc.stroke();
  doc.setLineDashPattern([], 0);

  drawCap(doc, path.pts[0], path.startDir, startCap, w, color);
  drawCap(doc, path.pts[path.pts.length - 1], path.endDir, endCap, w, color);

  // Beschriftungen auf der Linie
  for (const cap of p.item.captions ?? []) {
    const text = htmlToText(cap.content ?? '').trim();
    if (!text) continue;
    const size = s.fontSize ?? 14;
    const at = pointOnPath(path, cap.position ?? 0.5);
    doc.setFontSize(size);
    const tw = doc.getTextWidth(text);
    doc.setFillColor('#ffffff');
    doc.rect(at.x - tw / 2 - 3, at.y - size * 0.6, tw + 6, size * 1.2, 'F');
    doc.setTextColor(isColor(s.color) ? s.color : '#1a1a1a');
    doc.text(text, at.x, at.y, { align: 'center', baseline: 'middle' });
  }
}

// ---------- Zeichnen: übrige Elemente ----------

/** Formel als Vektor-SVG ins PDF. */
async function drawFormula(doc: jsPDF, meta: FormulaMeta, p: Placed) {
  const svg = await latexToSvg(meta.latex, meta);
  // svg2pdf kennt "currentColor" nicht zuverlässig – Farbe explizit setzen.
  svg.querySelectorAll('[fill="currentColor"]').forEach((el) => el.setAttribute('fill', meta.color));
  svg.querySelectorAll('[stroke="currentColor"]').forEach((el) => el.setAttribute('stroke', meta.color));
  svg.setAttribute('fill', meta.color);

  // svg2pdf braucht das SVG im DOM, um Stile auszuwerten.
  const holder = document.createElement('div');
  holder.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden';
  holder.append(svg);
  document.body.append(holder);
  try {
    await doc.svg(svg, { x: p.left, y: p.top, width: p.width, height: p.height });
  } finally {
    holder.remove();
  }
}

/** Normales Bild: als PNG/JPEG einbetten (andere Formate über Canvas umwandeln). */
async function drawImage(doc: jsPDF, p: Placed) {
  let dataUrl: string = await p.item.getDataUrl('original');
  let format = /^data:image\/jpe?g/i.test(dataUrl) ? 'JPEG' : 'PNG';
  if (!/^data:image\/(png|jpe?g)/i.test(dataUrl)) {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || Math.ceil(p.width);
    canvas.height = img.naturalHeight || Math.ceil(p.height);
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    dataUrl = canvas.toDataURL('image/png');
    format = 'PNG';
  }
  doc.addImage(dataUrl, format, p.left, p.top, p.width, p.height, undefined, 'FAST');
}

function drawSticky(doc: jsPDF, p: Placed) {
  const s = p.item.style ?? {};
  doc.setFillColor(STICKY_COLORS[s.fillColor] ?? '#fff9b1');
  doc.rect(p.left, p.top, p.width, p.height, 'F');
  drawTextBox(doc, htmlToText(p.item.content ?? ''), p, {
    fontSize: Math.min(48, p.height * 0.2),
    color: s.fillColor === 'black' ? '#ffffff' : '#1a1a1a',
    align: s.textAlign ?? 'center',
    vAlign: 'middle',
    padding: p.width * 0.08,
    autoFit: true,
  });
}

function drawText(doc: jsPDF, p: Placed) {
  const s = p.item.style ?? {};
  if (isColor(s.fillColor) && (s.fillOpacity ?? 1) > 0) {
    doc.setFillColor(s.fillColor);
    withOpacity(doc, s.fillOpacity ?? 1, 1, () => doc.rect(p.left, p.top, p.width, p.height, 'F'));
  }
  drawTextBox(doc, htmlToText(p.item.content ?? ''), p, {
    fontSize: s.fontSize ?? 14,
    color: s.color,
    align: s.textAlign ?? 'left',
    vAlign: 'top',
    padding: 0,
  });
}

function drawFrame(doc: jsPDF, p: Placed) {
  // Wie Miros eigener Export: nur die Hintergrundfarbe, kein Rahmen, kein Titel.
  const fill = p.item.style?.fillColor;
  doc.setFillColor(isColor(fill) ? fill : '#ffffff');
  doc.rect(p.left, p.top, p.width, p.height, 'F');
}

function drawCard(doc: jsPDF, p: Placed) {
  doc.setFillColor('#ffffff');
  doc.setDrawColor('#d0d0d8');
  doc.setLineWidth(1);
  doc.roundedRect(p.left, p.top, p.width, p.height, 6, 6, 'FD');
  const text = [p.item.title, p.item.description].filter(Boolean).map(htmlToText).join('\n');
  drawTextBox(doc, text, p, { fontSize: 14, color: '#1a1a1a', align: 'left', vAlign: 'top', padding: 12, autoFit: true });
}

// ---------- Hauptfunktion ----------

/** Baut aus den markierten Elementen ein PDF – Layout wie auf dem Board. */
export async function selectionToPdf(selection: any[]): Promise<PdfResult> {
  const items = await expandSelection(selection);
  const skipped: string[] = [];

  const cache = new Map<string, any>(items.map((it) => [it.id, it]));
  const getItem = async (id: string) => {
    if (!cache.has(id)) cache.set(id, await miro.board.getById(id));
    return cache.get(id);
  };

  const placed: Placed[] = [];
  for (const item of items) {
    if (!(item.type in FALLBACK_LAYER)) {
      skipped.push(item.type);
      continue;
    }
    try {
      const p = item.type === 'connector' ? await placeConnector(item, getItem) : await place(item);
      p.layer = await layerIndex(item);
      placed.push(p);
    } catch (e) {
      console.error('[LaTeX] PDF-Export: Element nicht platzierbar', item, e);
      skipped.push(`${item.type} (Fehler)`);
    }
  }
  if (placed.length === 0) throw new Error('Keine exportierbaren Elemente markiert.');

  // Begrenzungsrahmen aller Elemente -> Seitengröße (1 Board-Pixel = 1 pt).
  const corners = placed.flatMap(cornerPoints);
  const minX = Math.min(...corners.map((c) => c.x));
  const minY = Math.min(...corners.map((c) => c.y));
  const maxX = Math.max(...corners.map((c) => c.x));
  const maxY = Math.max(...corners.map((c) => c.y));
  const pageW = maxX - minX + 2 * MARGIN;
  const pageH = maxY - minY + 2 * MARGIN;

  const doc = new jsPDF({ unit: 'pt', format: [pageW, pageH], orientation: pageW > pageH ? 'landscape' : 'portrait' });
  doc.setFont(FONT, 'normal');

  for (const p of placed) shift(p, MARGIN - minX, MARGIN - minY);

  // Zeichenreihenfolge: Frames zuerst, dann echte Ebenen-Reihenfolge des Boards.
  const haveLayers = placed.every((p) => Number.isFinite(p.layer));
  const order = (p: Placed) =>
    p.item.type === 'frame' ? -Infinity : haveLayers ? p.layer : FALLBACK_LAYER[p.item.type];
  placed.sort((a, b) => order(a) - order(b));

  let exported = 0;
  for (const p of placed) {
    try {
      switch (p.item.type) {
        case 'frame':
          drawFrame(doc, p);
          break;
        case 'shape':
          drawShape(doc, p);
          break;
        case 'connector':
          drawConnector(doc, p);
          break;
        case 'sticky_note':
          drawSticky(doc, p);
          break;
        case 'card':
          drawCard(doc, p);
          break;
        case 'text':
          drawText(doc, p);
          break;
        case 'image': {
          const meta = (await p.item.getMetadata(META_KEY)) as FormulaMeta | undefined;
          if (meta?.latex) await drawFormula(doc, meta, p);
          else await drawImage(doc, p);
          break;
        }
      }
      exported++;
    } catch (e) {
      console.error('[LaTeX] PDF-Export fehlgeschlagen für', p.item, e);
      skipped.push(`${p.item.type} (Fehler)`);
    }
  }

  return { blob: doc.output('blob'), exported, skipped };
}
