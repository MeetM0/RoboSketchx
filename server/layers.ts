import { orderStrokes } from '../lib/geometry/polyline';
import type { Point, Polyline, Sketch } from '../lib/geometry/types';
import { flattenPath } from '../lib/sources/catalog/svg-path';

// Hidden lines: in a drawing, parts in front hide what's behind them. Drawings come back to
// front (as SVG does), so each filled closed shape erases the earlier lines that fall inside it
// (the body's outline doesn't show through the helmet). Done here, exactly, instead of trusting
// the model to draw only the visible parts.

/** Segments are split this finely (box units) so a cut lands close to the edge. */
const STEP = 0.25;
/**
 * A closed shape that would hide more than this share of everything behind it is a frame or
 * background listed last by mistake, not a part in front: it hides nothing.
 */
const MAX_HIDDEN_SHARE = 0.85;
/** Pieces shorter than this after cutting are crumbs and are dropped. */
const MIN_PIECE = 0.6;

/** One shape of a drawing: its pen strokes, and whether it covers what's behind it. */
export type Layer = { strokes: Polyline[]; hides: boolean };

function isClosed(stroke: Polyline): boolean {
  if (stroke.length < 4) return false;
  const a = stroke[0];
  const b = stroke[stroke.length - 1];
  return Math.hypot(a.x - b.x, a.y - b.y) < 0.5;
}

function inside(p: Point, polygon: Polyline): boolean {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)
      hit = !hit;
  }
  return hit;
}

function densify(stroke: Polyline): Polyline {
  const out: Polyline = [stroke[0]];
  for (let i = 1; i < stroke.length; i++) {
    const a = stroke[i - 1];
    const b = stroke[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / STEP));
    for (let k = 1; k <= n; k++)
      out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}

function length(stroke: Polyline): number {
  let sum = 0;
  for (let i = 1; i < stroke.length; i++)
    sum += Math.hypot(stroke[i].x - stroke[i - 1].x, stroke[i].y - stroke[i - 1].y);
  return sum;
}

/** Keeps the parts of `stroke` outside `polygon`, as separate pieces. */
function cut(stroke: Polyline, polygon: Polyline): Polyline[] {
  const pieces: Polyline[] = [];
  let piece: Polyline = [];
  for (const p of stroke) {
    if (inside(p, polygon)) {
      if (piece.length > 1) pieces.push(piece);
      piece = [];
    } else piece.push(p);
  }
  if (piece.length > 1) pieces.push(piece);
  return pieces.filter((s) => length(s) >= MIN_PIECE);
}

/** SVG paths listed back to front; a path that is one closed outline hides what's behind it. */
export function layeredSketch(paths: string[]): Sketch | null {
  return hiddenLineSketch(
    paths.map((d) => {
      const strokes = flattenPath(d, 0.08).filter((s) => s.length > 1);
      return { strokes, hides: strokes.length === 1 && isClosed(strokes[0]) };
    })
  );
}

/** Shapes listed back to front → the visible pen strokes, cropped to the drawing. */
export function hiddenLineSketch(shapes: Layer[]): Sketch | null {
  const layers = shapes.map((l) => {
    const strokes = l.strokes.filter((s) => s.length > 1).map(densify);
    // Only closed outlines cover anything (a head, a door, a cloud); an open line can't.
    return { strokes, outlines: l.hides ? strokes.filter(isClosed) : [] };
  });
  const ink = (strokes: Polyline[]) => strokes.reduce((sum, s) => sum + length(s), 0);

  for (let front = 1; front < layers.length; front++) {
    const outlines = layers[front].outlines;
    if (!outlines.length) continue;
    const behind = layers.slice(0, front);
    const before = behind.map((l) =>
      l.strokes.flatMap((s) =>
        outlines.reduce((pieces, o) => pieces.flatMap((p) => cut(p, o)), [s])
      )
    );
    const inkBehind = behind.reduce((sum, l) => sum + ink(l.strokes), 0);
    const hidden = inkBehind - before.reduce((sum, strokes) => sum + ink(strokes), 0);
    // A big filled shape late in the list (a frame, a background) would erase the drawing.
    if (hidden > MAX_HIDDEN_SHARE * inkBehind) continue;
    before.forEach((strokes, i) => (layers[i].strokes = strokes));
  }

  const strokes = orderStrokes(
    layers.flatMap((l) => l.strokes),
    { x: 0, y: 100 }
  );
  if (!strokes.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of strokes) {
    for (const p of s) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  const pad = 1;
  return {
    width: Math.max(1, maxX - minX) + 2 * pad,
    height: Math.max(1, maxY - minY) + 2 * pad,
    strokes: strokes.map((s) => s.map((p) => ({ x: p.x - minX + pad, y: p.y - minY + pad }))),
  };
}
