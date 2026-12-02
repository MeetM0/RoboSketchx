import type { Point, Polyline } from '../lib/geometry/types';
import { flattenPath } from '../lib/sources/catalog/svg-path';
import type { Layer } from './layers';

// Reads the SVG a model draws: any mix of path, circle, ellipse, rect, line, polyline and
// polygon, in groups with transforms, so the model can draw however it likes. Each shape
// becomes pen strokes in a 100 x 100 box. Shapes with a fill (anything but fill="none") cover
// what's behind them, as on screen; the robot draws every shape's outline with its one pen.
// Text, images, gradients, masks and the like can't be drawn with a pen and are skipped.

type Matrix = [number, number, number, number, number, number]; // a b c d e f
type Style = { fill: string; stroke: string };

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Matrix, p: Point): Point => ({
  x: m[0] * p.x + m[2] * p.y + m[4],
  y: m[1] * p.x + m[3] * p.y + m[5],
});

/** An SVG transform list: matrix, translate, scale, rotate, skewX, skewY. */
export function parseTransform(text: string): Matrix {
  let m = IDENTITY;
  for (const [, name, args] of text.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const v = (args.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
    const rad = ((v[0] ?? 0) * Math.PI) / 180;
    let t: Matrix = IDENTITY;
    if (name === 'matrix' && v.length === 6) t = v as Matrix;
    else if (name === 'translate') t = [1, 0, 0, 1, v[0] ?? 0, v[1] ?? 0];
    else if (name === 'scale') t = [v[0] ?? 1, 0, 0, v[1] ?? v[0] ?? 1, 0, 0];
    else if (name === 'rotate') {
      const r: Matrix = [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), 0, 0];
      const [cx, cy] = [v[1] ?? 0, v[2] ?? 0];
      t = multiply(multiply([1, 0, 0, 1, cx, cy], r), [1, 0, 0, 1, -cx, -cy]);
    } else if (name === 'skewX') t = [1, 0, Math.tan(rad), 1, 0, 0];
    else if (name === 'skewY') t = [1, Math.tan(rad), 0, 1, 0, 0];
    m = multiply(m, t);
  }
  return m;
}

function attributes(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, , a, b] of text.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g))
    out[name] = a ?? b ?? '';
  // style="fill: none; stroke: black" counts like attributes.
  for (const rule of (out.style ?? '').split(';')) {
    const [key, value] = rule.split(':').map((x) => x?.trim());
    if (key && value) out[key] = value;
  }
  return out;
}

const num = (v: string | undefined, fallback = 0) => {
  const n = parseFloat(v ?? '');
  return Number.isFinite(n) ? n : fallback;
};
const f = (v: number) => String(Math.round(v * 1000) / 1000);

/** One drawable element → SVG path data, or null if it draws nothing. */
function elementPath(tag: string, a: Record<string, string>): string | null {
  switch (tag) {
    case 'path':
      return a.d?.trim() || null;
    case 'circle':
    case 'ellipse': {
      const cx = num(a.cx);
      const cy = num(a.cy);
      const rx = tag === 'circle' ? num(a.r) : num(a.rx);
      const ry = tag === 'circle' ? num(a.r) : num(a.ry, rx);
      if (rx <= 0 || ry <= 0) return null;
      return `M${f(cx - rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)} Z`;
    }
    case 'rect': {
      const [x, y, w, h] = [num(a.x), num(a.y), num(a.width), num(a.height)];
      if (w <= 0 || h <= 0) return null;
      const rx = Math.min(num(a.rx, num(a.ry)), w / 2);
      const ry = Math.min(num(a.ry, rx), h / 2);
      if (rx <= 0 || ry <= 0) return `M${f(x)} ${f(y)} H${f(x + w)} V${f(y + h)} H${f(x)} Z`;
      return (
        `M${f(x + rx)} ${f(y)} H${f(x + w - rx)} A${f(rx)} ${f(ry)} 0 0 1 ${f(x + w)} ${f(y + ry)} ` +
        `V${f(y + h - ry)} A${f(rx)} ${f(ry)} 0 0 1 ${f(x + w - rx)} ${f(y + h)} H${f(x + rx)} ` +
        `A${f(rx)} ${f(ry)} 0 0 1 ${f(x)} ${f(y + h - ry)} V${f(y + ry)} A${f(rx)} ${f(ry)} 0 0 1 ${f(x + rx)} ${f(y)} Z`
      );
    }
    case 'line':
      return `M${f(num(a.x1))} ${f(num(a.y1))} L${f(num(a.x2))} ${f(num(a.y2))}`;
    case 'polyline':
    case 'polygon': {
      const v = (a.points?.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
      if (v.length < 4) return null;
      const pts: string[] = [];
      for (let i = 0; i + 1 < v.length; i += 2) pts.push(`${f(v[i])} ${f(v[i + 1])}`);
      return `M${pts.join(' L')}${tag === 'polygon' ? ' Z' : ''}`;
    }
    default:
      return null;
  }
}

/** Containers whose contents are never drawn directly. */
const SKIPPED = new Set([
  'defs',
  'clippath',
  'mask',
  'pattern',
  'symbol',
  'marker',
  'lineargradient',
  'radialgradient',
  'filter',
  'text',
  'style',
  'title',
  'desc',
  'metadata',
  'foreignobject',
]);

/**
 * The SVG in a model's reply → shapes back to front, in a 100 x 100 box (the viewBox is scaled
 * to it). Null if there is no SVG.
 */
export function svgToLayers(content: string): Layer[] | null {
  const start = content.search(/<svg[\s>]/i);
  if (start < 0) return null;
  const end = content.lastIndexOf('</svg>');
  const svg = content.slice(start, end < 0 ? undefined : end + 6);

  const layers: Layer[] = [];
  const stack: { m: Matrix; style: Style; skip: boolean; tag: string }[] = [
    { m: IDENTITY, style: { fill: 'black', stroke: 'none' }, skip: false, tag: '' },
  ];
  for (const [, close, rawTag, rest, selfClose] of svg.matchAll(
    /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g
  )) {
    const tag = rawTag.toLowerCase();
    if (close) {
      if (stack.length > 1 && stack[stack.length - 1].tag === tag) stack.pop();
      continue;
    }
    const parent = stack[stack.length - 1];
    const a = attributes(rest);
    let m = a.transform ? multiply(parent.m, parseTransform(a.transform)) : parent.m;
    if (tag === 'svg') {
      // Scale the viewBox to 100 x 100 so sizes mean the same whatever box the model used.
      const vb = (a.viewBox ?? a.viewbox ?? '').split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
        const k = 100 / Math.max(vb[2], vb[3]);
        m = multiply(m, [k, 0, 0, k, -vb[0] * k, -vb[1] * k]);
      }
    }
    const style: Style = {
      fill: (a.fill ?? parent.style.fill).toLowerCase(),
      stroke: (a.stroke ?? parent.style.stroke).toLowerCase(),
    };
    const skip =
      parent.skip || SKIPPED.has(tag) || a.display === 'none' || a.visibility === 'hidden';
    if (!selfClose) stack.push({ m, style, skip, tag });
    if (skip) continue;
    const d = elementPath(tag, a);
    if (!d) continue;
    const filled = style.fill !== 'none' && style.fill !== 'transparent';
    // A shape with neither fill nor stroke is invisible on screen, so it isn't drawn.
    if (!filled && (style.stroke === 'none' || style.stroke === 'transparent')) continue;
    let strokes: Polyline[];
    try {
      strokes = flattenPath(d, 0.08).map((s) => s.map((p) => apply(m, p)));
    } catch {
      continue;
    }
    layers.push({ strokes, hides: filled && tag !== 'line' && tag !== 'polyline' });
  }
  return layers;
}
