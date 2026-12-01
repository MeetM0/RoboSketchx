import type Anthropic from '@anthropic-ai/sdk';

import { orderStrokes } from '../lib/geometry/polyline';
import type { Polyline, Sketch } from '../lib/geometry/types';
import { rulesFor, sketchToGcode, validateGcode, type PlotterSettings } from '../lib/plot';
import { CATALOG, pictureToSketch } from '../lib/sources/catalog';
import { flattenPath } from '../lib/sources/catalog/svg-path';
import { FONTS, layoutText, type FontId } from '../lib/sources/text/layout';
import { calculate, formatNumber } from './calculate';

// What the robot can do when asked by voice. Each action becomes G-code the robot fetches and
// draws; the same code paths as the app's Gallery and Write tabs make it.

/** The longest drawing the model may invent, so a reply can't run away. */
const MAX_SKETCH_PATHS = 40;
const MAX_PATH_LENGTH = 2000;
const MAX_TEXT_LENGTH = 200;

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'draw_picture',
    description:
      'Draw one of the built-in pictures with the pen. Prefer this whenever the request matches ' +
      'one of these pictures; they are drawn by hand and look best.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        picture: { type: 'string', enum: CATALOG.map((p) => p.id), description: 'Which picture.' },
      },
      required: ['picture'],
      additionalProperties: false,
    },
  },
  {
    name: 'draw_sketch',
    description:
      'Draw a simple line drawing you design yourself, for anything not among the built-in ' +
      'pictures. Give SVG path data (M, L, H, V, C, Q, A, Z commands) in a 100 x 100 box, y ' +
      'pointing down, as single pen lines: outlines only, no fills, at most 40 paths. Keep it ' +
      "simple and recognisable, like a children's colouring-book drawing.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'What the drawing shows, e.g. "a rocket".' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'SVG path data, one entry per pen line or shape, in drawing order.',
        },
      },
      required: ['title', 'paths'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_text',
    description: 'Write words with the pen, sized to fit the paper.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to write. Use \\n for a new line.' },
        font: { type: 'string', enum: FONTS.map((f) => f.id), description: 'Lettering style.' },
      },
      required: ['text', 'font'],
      additionalProperties: false,
    },
  },
  {
    name: 'stop_drawing',
    description: 'Stop the drawing in progress right away and lift the pen.',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
];

/**
 * Exact arithmetic. Given to the small open models, which often get sums wrong; its answer goes
 * straight back to the model in the same turn so it can say it.
 */
export const CALCULATE_TOOL: Anthropic.Beta.BetaTool = {
  name: 'calculate',
  description:
    'Work out a sum exactly. Use it for every calculation, even easy ones, then say the answer. ' +
    'Numbers with + - * / ^ (power), brackets, sqrt(), round(), abs() and pi, e.g. "12 * (3 + 4)".',
  input_schema: {
    type: 'object',
    properties: { expression: { type: 'string', description: 'The sum, e.g. "7 * 8".' } },
    required: ['expression'],
    additionalProperties: false,
  },
};

export type RobotAction =
  | { type: 'draw'; title: string; gcode: string; strokes: number }
  | { type: 'stop' };

/** The result handed back to the model as the tool result, plus the action for the robot. */
export type ActionResult = { action?: RobotAction; summary: string; isError: boolean };

/** Runs one tool call. Never throws: a bad request becomes an error result the model sees. */
export function runAction(name: string, input: unknown, settings: PlotterSettings): ActionResult {
  try {
    const args = (input ?? {}) as Record<string, unknown>;
    switch (name) {
      case 'draw_picture': {
        const picture = CATALOG.find((p) => p.id === args.picture);
        if (!picture) return error(`No built-in picture "${String(args.picture)}".`);
        return draw(picture.name, pictureToSketch(picture), settings);
      }
      case 'draw_sketch': {
        const paths = Array.isArray(args.paths)
          ? args.paths.filter((p) => typeof p === 'string')
          : [];
        if (!paths.length) return error('The drawing has no paths.');
        if (paths.length > MAX_SKETCH_PATHS) return error(`Use at most ${MAX_SKETCH_PATHS} paths.`);
        if (paths.some((p) => p.length > MAX_PATH_LENGTH)) return error('A path is too long.');
        const sketch = sketchFromPaths(paths);
        if (!sketch) return error('The paths draw nothing.');
        return draw(String(args.title ?? 'drawing'), sketch, settings);
      }
      case 'write_text': {
        const text = String(args.text ?? '').trim();
        if (!text) return error('Nothing to write.');
        if (text.length > MAX_TEXT_LENGTH)
          return error(`Keep it under ${MAX_TEXT_LENGTH} characters.`);
        const font = (FONTS.some((f) => f.id === args.font) ? args.font : 'print') as FontId;
        const layout = layoutText(
          text,
          {
            widthMm: settings.paperWidthMm - 2 * settings.marginMm,
            heightMm: settings.paperHeightMm - 2 * settings.marginMm,
          },
          { font, letterHeightMm: 'fit', lineSpacing: 1.15, align: 'center', natural: false }
        );
        if (!layout.sketch.strokes.length) return error('None of those characters can be written.');
        const result = draw(`"${text}"`, layout.sketch, settings);
        if (layout.overflowLines) result.summary += ` ${layout.overflowLines} line(s) did not fit.`;
        return result;
      }
      case 'calculate': {
        const expression = String(args.expression ?? '');
        return {
          summary: `${expression} = ${formatNumber(calculate(expression))}`,
          isError: false,
        };
      }
      case 'stop_drawing':
        return {
          action: { type: 'stop' },
          summary: 'Stopping and lifting the pen.',
          isError: false,
        };
      default:
        return error(`Unknown action ${name}.`);
    }
  } catch (e) {
    return error(e instanceof Error ? e.message : String(e));
  }
}

function error(summary: string): ActionResult {
  return { summary, isError: true };
}

/** A finished sketch → checked G-code for the robot (also used for traced images). */
export function draw(title: string, sketch: Sketch, settings: PlotterSettings): ActionResult {
  const gcode = sketchToGcode(sketch, settings);
  // Only what keeps the machine safe blocks a drawing: feeds, no rapid moves with the pen down,
  // the header, the footer, staying on the paper, and finite numbers. Sampling and duplicate
  // points (invariants 6 and 8) are drawing quality, which the app doesn't block on either.
  const issues = validateGcode(gcode, rulesFor(settings)).filter(
    (i) => i.invariant <= 5 || /not a finite number/.test(i.message)
  );
  if (issues.length) return error(`The drawing failed the safety check: ${issues[0].message}`);
  return {
    action: { type: 'draw', title, gcode, strokes: sketch.strokes.length },
    summary: `Drawing ${title} (${sketch.strokes.length} pen strokes) is queued on the robot.`,
    isError: false,
  };
}

/** SVG paths in a 100 x 100 box -> pen strokes cropped to the drawing. */
export function sketchFromPaths(paths: string[]): Sketch | null {
  const strokes: Polyline[] = orderStrokes(
    paths.flatMap((d) => flattenPath(d, 0.08)).filter((s) => s.length > 1),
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
