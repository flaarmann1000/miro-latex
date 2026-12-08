/** Unter diesem Schlüssel speichern wir den LaTeX-Quelltext an jedem Formel-Bild. */
export const META_KEY = 'latex';

export interface FormulaMeta {
  latex: string;
  display: boolean;
  color: string;
  fontSize: number;
}

/**
 * Liegt ein Element in einem Frame, sind x/y relativ zum Frame.
 * Diese Funktion liefert immer die Mitte des Elements in Board-Koordinaten.
 */
export async function boardPosition(item: any): Promise<{ x: number; y: number; parent: any | null }> {
  if (!item.parentId || item.relativeTo === 'canvas_center') {
    return { x: item.x, y: item.y, parent: null };
  }
  const parent = (await miro.board.getById(item.parentId)) as any;
  if (item.relativeTo === 'parent_center') {
    return { x: parent.x + item.x, y: parent.y + item.y, parent };
  }
  // parent_top_left (Standard für Elemente in Frames)
  return {
    x: parent.x - parent.width / 2 + item.x,
    y: parent.y - parent.height / 2 + item.y,
    parent,
  };
}
