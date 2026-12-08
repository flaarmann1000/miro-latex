import { boardPosition, META_KEY, type FormulaMeta } from './board';
import { htmlToText, latexToPng, latexToSvg, parseSource, type RenderOptions } from './latex';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const srcEl = $<HTMLTextAreaElement>('src');
const displayEl = $<HTMLInputElement>('display');
const colorEl = $<HTMLInputElement>('color');
const sizeEl = $<HTMLInputElement>('size');
const previewEl = $<HTMLDivElement>('preview');
const errorEl = $<HTMLParagraphElement>('error');
const insertBtn = $<HTMLButtonElement>('insert');
const updateBtn = $<HTMLButtonElement>('update');
const convertBtn = $<HTMLButtonElement>('convert');
const replaceEl = $<HTMLInputElement>('replace');
const statusEl = $<HTMLParagraphElement>('status');

/** ID des aktuell ausgewählten Formel-Bilds (für "aktualisieren"). */
let editingId: string | null = null;

function currentOptions(): RenderOptions {
  return {
    display: displayEl.checked,
    color: colorEl.value,
    fontSize: Math.max(8, Number(sizeEl.value) || 24),
  };
}

function setStatus(msg: string) {
  statusEl.textContent = msg;
}

function showError(msg: string | null) {
  errorEl.hidden = !msg;
  errorEl.textContent = msg ?? '';
}

// ---------- Live-Vorschau ----------

let previewTimer: number | undefined;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = window.setTimeout(renderPreview, 200);
}

async function renderPreview() {
  const latex = srcEl.value.trim();
  previewEl.replaceChildren();
  if (!latex) {
    showError(null);
    return;
  }
  try {
    const svg = await latexToSvg(latex, currentOptions());
    previewEl.append(svg);
    showError(null);
  } catch (e) {
    showError((e as Error).message);
  }
}

[srcEl, displayEl, colorEl, sizeEl].forEach((el) => el.addEventListener('input', schedulePreview));

// ---------- Hilfsfunktionen für das Board ----------

async function createFormulaImage(meta: FormulaMeta, x: number, y: number) {
  const { dataUrl, width } = await latexToPng(meta.latex, meta);
  const image = await miro.board.createImage({ url: dataUrl, x, y, width });
  await image.setMetadata(META_KEY, meta as any);
  return image;
}

/** Bild an der Stelle eines bestehenden Elements erzeugen (auch in Frames). */
async function createFormulaImageAt(meta: FormulaMeta, item: any) {
  const { x, y, parent } = await boardPosition(item);
  const image = await createFormulaImage(meta, x, y);
  if (parent && typeof parent.add === 'function') {
    try {
      await parent.add(image);
    } catch (e) {
      console.warn('[LaTeX] Konnte Bild nicht in den Frame hängen:', e);
    }
  }
  return image;
}

function reportError(context: string, e: unknown) {
  console.error(`[LaTeX] ${context}:`, e);
  const msg = e instanceof Error ? e.message : String(e);
  showError(`${context}: ${msg}`);
}

async function viewportCenter() {
  const vp = await miro.board.viewport.get();
  return { x: vp.x + vp.width / 2, y: vp.y + vp.height / 2 };
}

// ---------- 1) Formel aus dem Panel einfügen ----------

insertBtn.addEventListener('click', async () => {
  const latex = srcEl.value.trim();
  if (!latex) return;
  insertBtn.disabled = true;
  try {
    const { x, y } = await viewportCenter();
    const image = await createFormulaImage({ latex, ...currentOptions() }, x, y);
    await miro.board.select({ id: image.id });
    setStatus('Formel eingefügt.');
  } catch (e) {
    showError((e as Error).message);
  } finally {
    insertBtn.disabled = false;
  }
});

// ---------- 2) Bestehende Formel bearbeiten ----------

async function onSelectionChanged(items: any[]) {
  editingId = null;
  updateBtn.hidden = true;
  if (items.length !== 1 || items[0].type !== 'image') return;

  const meta = (await items[0].getMetadata(META_KEY)) as FormulaMeta | undefined;
  if (!meta?.latex) return;

  editingId = items[0].id;
  srcEl.value = meta.latex;
  displayEl.checked = meta.display;
  colorEl.value = meta.color;
  sizeEl.value = String(meta.fontSize);
  updateBtn.hidden = false;
  setStatus('Formel geladen – ändern und „aktualisieren“ klicken.');
  renderPreview();
}

miro.board.ui.on('selection:update', ({ items }) => onSelectionChanged(items));

updateBtn.addEventListener('click', async () => {
  if (!editingId) return;
  const latex = srcEl.value.trim();
  if (!latex) return;
  updateBtn.disabled = true;
  showError(null);
  const meta: FormulaMeta = { latex, ...currentOptions() };
  try {
    const image = (await miro.board.getById(editingId)) as any;
    const { dataUrl, width } = await latexToPng(latex, meta);
    try {
      // Bild direkt austauschen: bleibt an Ort, in Frame/Gruppe, gleiche Ebene.
      image.url = dataUrl;
      image.width = width;
      await image.sync();
      await image.setMetadata(META_KEY, meta as any);
    } catch (e) {
      // Fallback: neues Bild an derselben Stelle, altes löschen.
      console.warn('[LaTeX] In-place-Update fehlgeschlagen, ersetze Bild:', e);
      const fresh = await createFormulaImageAt(meta, image);
      await miro.board.remove(image);
      editingId = fresh.id;
      await miro.board.select({ id: fresh.id });
    }
    setStatus('Formel aktualisiert.');
  } catch (e) {
    reportError('Aktualisieren fehlgeschlagen', e);
  } finally {
    updateBtn.disabled = false;
  }
});

// ---------- 3) Markierte Textfelder / Sticky Notes / Formen rendern ----------

convertBtn.addEventListener('click', async () => {
  convertBtn.disabled = true;
  showError(null);
  let converted = 0;
  const failed: string[] = [];
  const created: string[] = [];
  try {
    const selection = await miro.board.getSelection();
    const candidates = selection.filter(
      (it: any) => typeof it.content === 'string' && ['text', 'sticky_note', 'shape'].includes(it.type),
    ) as any[];

    if (candidates.length === 0) {
      setStatus('Keine Textfelder, Sticky Notes oder Formen markiert.');
      return;
    }

    for (const item of candidates) {
      const parsed = parseSource(htmlToText(item.content));
      if (!parsed) continue;

      const meta: FormulaMeta = {
        latex: parsed.latex,
        display: parsed.display,
        color: item.style?.color ?? '#1a1a1a',
        fontSize: item.style?.fontSize ?? 24,
      };

      try {
        const image = await createFormulaImageAt(meta, item);
        created.push(image.id);

        if (replaceEl.checked) {
          if (item.type === 'text') {
            await miro.board.remove(item);
          } else {
            // Sticky Note / Form bleibt als Hintergrund, Formel liegt darauf.
            if (image.width > item.width * 0.9) {
              image.width = item.width * 0.9;
              await image.sync();
            }
            item.content = '';
            await item.sync();
            try {
              await miro.board.group({ items: [item, image] });
            } catch {
              /* Gruppieren ist optional */
            }
          }
        }
        converted++;
      } catch (e) {
        console.error('[LaTeX] Rendern fehlgeschlagen für', item, e);
        failed.push(`${parsed.latex.slice(0, 30)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (created.length) await miro.board.select({ id: created });
    setStatus(`${converted} Element(e) gerendert.` + (failed.length ? ` Fehler: ${failed.join('; ')}` : ''));
  } finally {
    convertBtn.disabled = false;
  }
});

// ---------- 4) Auswahl als PDF herunterladen ----------

const pdfBtn = $<HTMLButtonElement>('pdf');
const pdfLink = $<HTMLAnchorElement>('pdf-link');
let lastPdfUrl: string | null = null;

pdfBtn.addEventListener('click', async () => {
  pdfBtn.disabled = true;
  showError(null);
  setStatus('PDF wird erstellt …');
  try {
    const selection = await miro.board.getSelection();
    if (selection.length === 0) {
      setStatus('Nichts markiert.');
      return;
    }
    // PDF-Bibliotheken erst bei Bedarf laden – hält das Panel schlank.
    const { selectionToPdf } = await import('./pdf');
    const { blob, exported, skipped } = await selectionToPdf(selection);

    if (lastPdfUrl) URL.revokeObjectURL(lastPdfUrl);
    lastPdfUrl = URL.createObjectURL(blob);
    const filename = `miro-auswahl-${new Date().toISOString().slice(0, 10)}.pdf`;

    // Ersatz-Link, falls der automatische Download im Miro-iframe blockiert wird.
    pdfLink.href = lastPdfUrl;
    pdfLink.download = filename;
    pdfLink.hidden = false;
    pdfLink.click();

    const skippedInfo = skipped.length ? ` Übersprungen: ${[...new Set(skipped)].join(', ')}.` : '';
    setStatus(`PDF mit ${exported} Element(en) erstellt.${skippedInfo}`);
  } catch (e) {
    reportError('PDF-Export fehlgeschlagen', e);
    setStatus('');
  } finally {
    pdfBtn.disabled = false;
  }
});

// Beim Öffnen: falls schon eine Formel markiert ist, gleich laden.
miro.board.getSelection().then(onSelectionChanged);
