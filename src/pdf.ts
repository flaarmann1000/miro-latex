// Export der Miro-Auswahl als PDF.
// Formeln werden aus ihrem LaTeX-Quelltext als Vektorgrafik eingebettet,
// alle anderen Elemente werden so gut wie möglich nachgezeichnet.

import { jsPDF } from 'jspdf';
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

/** Reihenfolge beim Zeichnen: was weiter vorne steht, liegt weiter hinten. */
const LAYER: Record<string, number> = { frame: 0, shape: 1, sticky_note: 2, card: 2, image: 3, text: 4 };

interface Placed {
  item: any;
  /** linke obere Ecke und Größe in Board-Pixeln */
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PdfResult {
  blob: Blob;
  exported: number;
  skipped: string[];
}

function isColor(c: unknown): c is string {
  return typeof c === 'string' && /^#[0-9a-f]{3,8}$/i.test(c);
}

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
  return { item, left: x - width / 2, top: y - height / 2, width, height };
}

/** Text in einem Rechteck setzen; bei autoFit wird die Schrift verkleinert, bis alles passt. */
function drawTextBox(
  doc: jsPDF,
  text: string,
  box: { left: number; top: number; width: number; height: number },
  o: { fontSize: number; color: string; align: 'left' | 'center' | 'right'; vAlign: 'top' | 'middle'; padding: number; autoFit?: boolean },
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
    o.align === 'center' ? box.left + box.width / 2 : o.align === 'right' ? box.left + box.width - o.padding : box.left + o.padding;

  doc.setTextColor(isColor(o.color) ? o.color : '#1a1a1a');
  doc.text(lines, x, y, { baseline: 'top', align: o.align, lineHeightFactor: LINE_HEIGHT });
}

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

function drawShape(doc: jsPDF, p: Placed) {
  const s = p.item.style ?? {};
  const fill = isColor(s.fillColor) && (s.fillOpacity ?? 1) > 0 ? s.fillColor : null;
  const border = isColor(s.borderColor) && (s.borderWidth ?? 0) > 0 && (s.borderOpacity ?? 1) > 0 ? s.borderColor : null;
  if (fill) doc.setFillColor(fill);
  if (border) {
    doc.setDrawColor(border);
    doc.setLineWidth(s.borderWidth);
  }
  const mode = fill && border ? 'FD' : fill ? 'F' : border ? 'S' : null;
  if (mode) {
    const { left, top, width, height } = p;
    switch (p.item.shape) {
      case 'circle':
        doc.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, mode);
        break;
      case 'round_rectangle':
        doc.roundedRect(left, top, width, height, Math.min(width, height) * 0.15, Math.min(width, height) * 0.15, mode);
        break;
      case 'triangle':
        doc.triangle(left + width / 2, top, left + width, top + height, left, top + height, mode);
        break;
      case 'rhombus':
        doc.lines(
          [[width / 2, height / 2], [-width / 2, height / 2], [-width / 2, -height / 2], [width / 2, -height / 2]],
          left + width / 2,
          top,
          [1, 1],
          mode,
          true,
        );
        break;
      default:
        doc.rect(left, top, width, height, mode);
    }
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
  if (isColor(s.fillColor) && s.fillColor !== '#ffffff' && (s.fillOpacity ?? 1) > 0) {
    doc.setFillColor(s.fillColor);
    doc.rect(p.left, p.top, p.width, p.height, 'F');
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
  const fill = p.item.style?.fillColor;
  doc.setFillColor(isColor(fill) ? fill : '#ffffff');
  doc.setDrawColor('#d0d0d8');
  doc.setLineWidth(1);
  doc.rect(p.left, p.top, p.width, p.height, 'FD');
  if (p.item.title) {
    doc.setFontSize(12);
    doc.setTextColor('#555555');
    doc.text(String(p.item.title), p.left, p.top - 4, { baseline: 'bottom' });
  }
}

function drawCard(doc: jsPDF, p: Placed) {
  doc.setFillColor('#ffffff');
  doc.setDrawColor('#d0d0d8');
  doc.setLineWidth(1);
  doc.roundedRect(p.left, p.top, p.width, p.height, 6, 6, 'FD');
  const text = [p.item.title, p.item.description].filter(Boolean).map(htmlToText).join('\n');
  drawTextBox(doc, text, p, { fontSize: 14, color: '#1a1a1a', align: 'left', vAlign: 'top', padding: 12, autoFit: true });
}

/** Baut aus den markierten Elementen ein PDF – Layout wie auf dem Board. */
export async function selectionToPdf(selection: any[]): Promise<PdfResult> {
  const items = await expandSelection(selection);
  const skipped: string[] = [];

  const placed: Placed[] = [];
  for (const item of items) {
    if (!(item.type in LAYER)) {
      skipped.push(item.type);
      continue;
    }
    placed.push(await place(item));
  }
  if (placed.length === 0) throw new Error('Keine exportierbaren Elemente markiert.');

  // Begrenzungsrahmen aller Elemente -> Seitengröße (1 Board-Pixel = 1 pt).
  const minX = Math.min(...placed.map((p) => p.left));
  const minY = Math.min(...placed.map((p) => p.top - (p.item.type === 'frame' ? 20 : 0)));
  const maxX = Math.max(...placed.map((p) => p.left + p.width));
  const maxY = Math.max(...placed.map((p) => p.top + p.height));
  const pageW = maxX - minX + 2 * MARGIN;
  const pageH = maxY - minY + 2 * MARGIN;

  const doc = new jsPDF({ unit: 'pt', format: [pageW, pageH], orientation: pageW > pageH ? 'landscape' : 'portrait' });
  doc.setFont(FONT, 'normal');

  // In Seitenkoordinaten verschieben
  for (const p of placed) {
    p.left = p.left - minX + MARGIN;
    p.top = p.top - minY + MARGIN;
  }
  placed.sort((a, b) => LAYER[a.item.type] - LAYER[b.item.type]);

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
