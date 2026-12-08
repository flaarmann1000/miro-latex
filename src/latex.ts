// LaTeX -> SVG (MathJax) -> PNG (Canvas)

declare global {
  interface Window {
    MathJax: any;
  }
}

export interface RenderOptions {
  display: boolean;
  color: string;
  /** Schriftgröße in px, an der sich die Formelgröße orientiert. */
  fontSize: number;
}

export interface RenderedFormula {
  dataUrl: string;
  /** Anzeigegröße auf dem Board in px */
  width: number;
  height: number;
}

/** Auflösungsfaktor der PNG, damit die Formel beim Reinzoomen scharf bleibt. */
const PIXEL_RATIO = 4;
const PADDING_EX = 0.3;

async function mathJaxReady(): Promise<any> {
  // MathJax wird per <script defer> geladen; warten, bis es da ist.
  for (let i = 0; i < 200 && !window.MathJax?.startup?.promise; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!window.MathJax?.startup?.promise) throw new Error('MathJax konnte nicht geladen werden.');
  await window.MathJax.startup.promise;
  return window.MathJax;
}

/** Rendert LaTeX zu einem eigenständigen SVG-Element (für Vorschau und Export). */
export async function latexToSvg(latex: string, opts: RenderOptions): Promise<SVGSVGElement> {
  const MathJax = await mathJaxReady();
  const container: HTMLElement = MathJax.tex2svg(latex, { display: opts.display });
  const svg = container.querySelector('svg');
  if (!svg) throw new Error('Kein SVG erzeugt.');

  const err = svg.querySelector('[data-mjx-error]');
  if (err) throw new Error(err.getAttribute('data-mjx-error') ?? 'LaTeX-Fehler');

  // MathJax liefert Breite/Höhe in "ex" – in Pixel umrechnen.
  const pxPerEx = opts.fontSize * 0.442; // MathJax: 1ex ≈ 0.442em
  const wEx0 = parseFloat(svg.getAttribute('width') ?? '0');
  const wEx = wEx0 + 2 * PADDING_EX;
  const hEx = parseFloat(svg.getAttribute('height') ?? '0') + 2 * PADDING_EX;

  // viewBox um etwas Rand erweitern, damit nichts abgeschnitten wird.
  const vb = (svg.getAttribute('viewBox') ?? '0 0 0 0').split(/\s+/).map(Number);
  const unitsPerEx = wEx0 > 0 ? vb[2] / wEx0 : 442;
  const padUnits = PADDING_EX * unitsPerEx;
  svg.setAttribute(
    'viewBox',
    [vb[0] - padUnits, vb[1] - padUnits, vb[2] + 2 * padUnits, vb[3] + 2 * padUnits].join(' '),
  );

  svg.setAttribute('width', `${wEx * pxPerEx}px`);
  svg.setAttribute('height', `${hEx * pxPerEx}px`);
  svg.removeAttribute('style'); // enthält vertical-align, stört als Bild
  svg.setAttribute('color', opts.color);
  svg.style.color = opts.color;
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  return svg;
}

/** Rendert LaTeX zu einer PNG-Data-URL, die Miro als Bild einfügen kann. */
export async function latexToPng(latex: string, opts: RenderOptions): Promise<RenderedFormula> {
  const svg = await latexToSvg(latex, opts);
  const width = Math.ceil(parseFloat(svg.getAttribute('width')!));
  const height = Math.ceil(parseFloat(svg.getAttribute('height')!));

  const xml = new XMLSerializer().serializeToString(svg);
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
  await img.decode();

  const canvas = document.createElement('canvas');
  canvas.width = width * PIXEL_RATIO;
  canvas.height = height * PIXEL_RATIO;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  return { dataUrl: canvas.toDataURL('image/png'), width, height };
}

/**
 * Interpretiert den Text eines Miro-Elements als LaTeX.
 *  - "$$...$$" oder "\[...\]"  -> Display-Formel
 *  - "$...$"                   -> Inline-Formel
 *  - Text mit $...$ darin      -> gemischter Text + Formeln
 *  - sonst                     -> alles als LaTeX (Display)
 * Gibt null zurück, wenn der Text leer ist.
 */
export function parseSource(raw: string): { latex: string; display: boolean } | null {
  const text = raw.trim();
  if (!text) return null;

  let m = text.match(/^\$\$([\s\S]+)\$\$$/) ?? text.match(/^\\\[([\s\S]+)\\\]$/);
  if (m) return { latex: m[1].trim(), display: true };

  m = text.match(/^\$([^$]+)\$$/) ?? text.match(/^\\\(([\s\S]+)\\\)$/);
  if (m) return { latex: m[1].trim(), display: false };

  if (/\$[^$]+\$/.test(text)) {
    // Gemischter Text: Textteile in \text{...}, Formelteile direkt.
    const parts = text.split(/(\$\$[\s\S]+?\$\$|\$[^$]+?\$)/);
    const latex = parts
      .map((p) => {
        if (p.startsWith('$$')) return p.slice(2, -2);
        if (p.startsWith('$')) return p.slice(1, -1);
        const plain = p.replace(/[\\{}]/g, '').replace(/\s+/g, ' ');
        return plain ? `\\text{${plain}}` : '';
      })
      .join('');
    return { latex, display: false };
  }

  return { latex: text, display: true };
}

/** Miro liefert den Inhalt von Textfeldern als HTML – in reinen Text umwandeln. */
export function htmlToText(html: string): string {
  const normalized = html.replace(/<\/p>\s*<p[^>]*>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
  const doc = new DOMParser().parseFromString(normalized, 'text/html');
  return (doc.body.textContent ?? '').replace(/ /g, ' ');
}
