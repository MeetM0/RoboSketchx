import { polylineLength } from '../lib/geometry/polyline';
import { flattenPath } from '../lib/sources/catalog/svg-path';
import { ChatError, type ChatClient, type ChatMessage, type ChatRequest } from './open-brain';

// The artist: designs a new line drawing when a child asks for something that isn't in the
// gallery. The chat model only names the subject ("a dinosaur"); this asks a model, with an
// illustrator's prompt and worked examples, to plan the parts and then draw them as named shapes
// (circles, ellipses, rounded boxes, lines, curves), which models place far better than raw path
// strings. Then it checks the drawing and asks again once if it's poor. The paths become G-code through the same
// checked code as everything else; the model never writes G-code itself, since models are
// unreliable with long lists of exact coordinates and raw G-code would skip the safety checks.

const SYSTEM = `You are an illustrator for a children's drawing robot that draws with one pen on paper. You design cheerful line drawings like a good children's colouring book: clear outlines, the right proportions, and enough details to be charming.

Reply with JSON only, keys in this order:
{"title": "...", "plan": "...", "shapes": [ ... ]}

"plan": first think like an artist, in 2 to 5 sentences: the parts, their sizes, and where each one sits relative to the others (what is on top, inside, touching, behind). Use the whole box.

"shapes": the parts listed from BACK to FRONT: things behind first, things in front last. A closed shape (circle, ellipse, rect, closed polyline or path) hides the lines of earlier shapes inside it, so overlap parts freely and list the front one later (a head after the body it sits in front of; eyes after the head). Coordinates in a 100 x 100 box, x to the right, y DOWN; decimals are fine. Each shape has a "part" name and a "type":
- {"part": "head", "type": "circle", "cx": 50, "cy": 30, "r": 12}
- {"part": "body", "type": "ellipse", "cx": 50, "cy": 60, "rx": 18, "ry": 22}
- {"part": "door", "type": "rect", "x": 44, "y": 70, "w": 12, "h": 20, "r": 2}   (r = rounded corners, optional)
- {"part": "leg", "type": "line", "x1": 45, "y1": 80, "x2": 42, "y2": 95}
- {"part": "roof", "type": "polyline", "points": [[20,40],[50,15],[80,40]], "closed": false}
- {"part": "tail", "type": "path", "d": "M70 60 Q85 55 82 40"}   (SVG path: M L Q C A Z, for curves)

Rules:
- Pick the view that shows the subject best: most animals and vehicles from the SIDE, where their shape is clearest (a dinosaur's long neck and tail and big back legs, a horse's legs, a car's wheels); people, robots and faces from the front.
- Draw what makes this subject itself, not a generic body: its real silhouette, as one closed path with Q or C curves when it isn't a simple circle (like the whale's body). Don't build every animal from a round head on a round body.
- The whole subject spans about 80 units of the box, centred.
- 12 to 35 shapes: the main outlines, then the details that make it recognisable and fun (faces, windows, patterns, accessories, hands, boots).
- Parts must connect: a head sits on or overlaps the body; ears, horns, hats, hair and antennae overlap the head so they grow out of it; arms and legs start inside the body and overlap it a little; nothing floats with a gap.
- Characters' arms, legs, tails and necks have thickness: draw them as ellipses or rounded rects (or closed curved paths), never as single lines. Single lines are only for things that really are thin: whiskers, sticks, strings, antennae.
- Living things and characters have smooth, rounded shapes (circles, ellipses, Q and C curves), not boxes.
- Outlines only: no shading, hatching, fills or text.`;

/** A worked example: a character with parts that connect, details, and curves. */
const SNOWMAN = {
  title: 'a snowman with a hat and scarf',
  plan:
    'Three snowballs stacked and just touching: a big base at the bottom, a middle body, a small ' +
    'head on top. A top hat sits on the head: a brim across the top of the head and a tall crown. ' +
    'A scarf wraps the neck where head meets body, with one end hanging down. Stick arms come out ' +
    'of the sides of the body. Face: two eyes, a carrot nose, a smile. Three buttons down the body.',
  shapes: [
    { part: 'base', type: 'circle', cx: 50, cy: 80, r: 16 },
    { part: 'body', type: 'circle', cx: 50, cy: 52, r: 12 },
    { part: 'head', type: 'circle', cx: 50, cy: 31, r: 9 },
    { part: 'hat brim', type: 'rect', x: 39, y: 20, w: 22, h: 3, r: 1 },
    {
      part: 'hat crown',
      type: 'polyline',
      points: [
        [43, 20],
        [43, 6],
        [57, 6],
        [57, 20],
      ],
      closed: false,
    },
    { part: 'hat band', type: 'line', x1: 43, y1: 16, x2: 57, y2: 16 },
    { part: 'left eye', type: 'circle', cx: 46.5, cy: 29, r: 1.2 },
    { part: 'right eye', type: 'circle', cx: 53.5, cy: 29, r: 1.2 },
    {
      part: 'carrot nose',
      type: 'polyline',
      points: [
        [50, 31],
        [57, 32.5],
        [50, 33.5],
      ],
      closed: true,
    },
    { part: 'smile', type: 'path', d: 'M45.5 35 Q50 38.5 54.5 35' },
    { part: 'scarf top', type: 'path', d: 'M41.5 38.5 Q50 43 58.5 38.5' },
    { part: 'scarf bottom', type: 'path', d: 'M41 41.5 Q50 46 59 41.5' },
    {
      part: 'scarf end',
      type: 'polyline',
      points: [
        [53, 44],
        [55.5, 55],
        [59.5, 54],
        [57, 43],
      ],
      closed: false,
    },
    { part: 'button', type: 'circle', cx: 50, cy: 49, r: 1.3 },
    { part: 'button', type: 'circle', cx: 50, cy: 55, r: 1.3 },
    { part: 'button', type: 'circle', cx: 50, cy: 61, r: 1.3 },
    {
      part: 'left arm',
      type: 'polyline',
      points: [
        [38.5, 50],
        [24, 40],
      ],
    },
    { part: 'left twig', type: 'line', x1: 28, y1: 42.7, x2: 26, y2: 36 },
    {
      part: 'right arm',
      type: 'polyline',
      points: [
        [61.5, 50],
        [76, 40],
      ],
    },
    { part: 'right twig', type: 'line', x1: 72, y1: 42.7, x2: 74, y2: 36 },
    { part: 'ground', type: 'line', x1: 24, y1: 96, x2: 76, y2: 96 },
  ],
};

/** A second example: an animal from the side, its real silhouette drawn as one curved outline. */
const WHALE = {
  title: 'a whale',
  plan: "Side view, facing left. The whale's long rounded body is one big curved outline from the nose on the left to the tail on the right, where the flukes rise up. A flipper sits in front of the belly. An eye and a smile near the front, a groove along the belly, a water spout from the blowhole on top, and waves below.",
  shapes: [
    {
      part: 'body and tail',
      type: 'path',
      d: 'M6 54 C6 34 28 24 50 26 C66 27 76 34 82 42 L88 38 Q92 30 98 26 Q97 38 92 45 Q97 50 99 58 Q92 56 87 51 L82 52 C78 64 60 72 40 72 C20 72 6 66 6 54 Z',
    },
    { part: 'belly groove', type: 'path', d: 'M14 62 Q38 71 66 62' },
    { part: 'flipper', type: 'path', d: 'M38 60 Q42 75 53 74 Q51 65 45 58 Z' },
    { part: 'eye', type: 'circle', cx: 22, cy: 46, r: 2 },
    { part: 'eye shine', type: 'circle', cx: 22.7, cy: 45.3, r: 0.6 },
    { part: 'smile', type: 'path', d: 'M8 55 Q16 60 27 56' },
    { part: 'blowhole', type: 'line', x1: 30, y1: 28.5, x2: 34, y2: 28 },
    { part: 'spout left', type: 'path', d: 'M31 26 Q28 17 21 13' },
    { part: 'spout middle', type: 'path', d: 'M32 26 Q32 15 31 8' },
    { part: 'spout right', type: 'path', d: 'M33 26 Q36 16 43 12' },
    { part: 'drop', type: 'circle', cx: 19, cy: 10, r: 1.2 },
    { part: 'drop', type: 'circle', cx: 45, cy: 9, r: 1.2 },
    {
      part: 'waves',
      type: 'path',
      d: 'M2 84 Q10 79 18 84 Q26 89 34 84 Q42 79 50 84 Q58 89 66 84 Q74 79 82 84 Q90 89 98 84',
    },
    { part: 'small wave', type: 'path', d: 'M20 92 Q28 88 36 92 Q44 96 52 92' },
  ],
};

export type ArtistResult = { title: string; paths: string[] } | { error: string };

export class Artist {
  constructor(
    private chat: ChatClient,
    private model: string
  ) {}

  async draw(subject: string): Promise<ArtistResult> {
    const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM }];
    messages.push({ role: 'user', content: `Draw: ${SNOWMAN.title}` });
    messages.push({ role: 'assistant', content: JSON.stringify(SNOWMAN) });
    messages.push({ role: 'user', content: `Draw: ${WHALE.title}` });
    messages.push({ role: 'assistant', content: JSON.stringify(WHALE) });
    messages.push({ role: 'user', content: `Draw: ${subject}` });

    let problem = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const request: ChatRequest = {
        model: this.model,
        messages,
        temperature: attempt === 0 ? 0.6 : 0.4,
        max_tokens: 3000,
        response_format: { type: 'json_object' },
        // Reasoning models plan better with more thought (Groq's gpt-oss takes this setting).
        ...(/gpt-oss/i.test(this.model) ? { reasoning_effort: 'medium' as const } : {}),
      };
      let response;
      try {
        response = await this.chat(request);
      } catch (e) {
        // Some providers or models don't take JSON mode or a reasoning setting; ask plainly.
        if (!(e instanceof ChatError) || e.status !== 400) throw e;
        const { response_format, reasoning_effort, ...plain } = request;
        void response_format;
        void reasoning_effort;
        response = await this.chat(plain);
      }
      const content = response.choices[0]?.message.content ?? '';
      const drawing = parseDrawing(content);
      problem = drawing ? checkDrawing(drawing.paths) : 'The reply was not the JSON asked for.';
      if (drawing && !problem) return { title: drawing.title || subject, paths: drawing.paths };
      // Show the model its attempt and what's wrong with it, and ask once more.
      messages.push({ role: 'assistant', content: content.slice(0, 8000) || '(empty)' });
      messages.push({ role: 'user', content: `${problem} Draw ${subject} again, fixing that.` });
    }
    return { error: `Couldn't design a good drawing of ${subject}: ${problem}` };
  }
}

type Shape = Record<string, unknown>;

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const f = (v: number) => String(Math.round(v * 100) / 100);

/** One shape from the model → SVG path data, or null if it isn't a shape we know. */
export function shapeToPath(shape: Shape): string | null {
  switch (shape.type) {
    case 'circle':
    case 'ellipse': {
      const cx = n(shape.cx);
      const cy = n(shape.cy);
      const rx = shape.type === 'circle' ? n(shape.r) : n(shape.rx);
      const ry = shape.type === 'circle' ? n(shape.r) : n(shape.ry);
      if ([cx, cy, rx, ry].some(Number.isNaN) || rx <= 0 || ry <= 0) return null;
      return `M${f(cx - rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)} Z`;
    }
    case 'rect': {
      const x = n(shape.x);
      const y = n(shape.y);
      const w = n(shape.w ?? shape.width);
      const h = n(shape.h ?? shape.height);
      if ([x, y, w, h].some(Number.isNaN) || w <= 0 || h <= 0) return null;
      const r = Math.min(Number.isNaN(n(shape.r)) ? 0 : Math.max(0, n(shape.r)), w / 2, h / 2);
      if (!r) return `M${f(x)} ${f(y)} H${f(x + w)} V${f(y + h)} H${f(x)} Z`;
      return (
        `M${f(x + r)} ${f(y)} H${f(x + w - r)} A${f(r)} ${f(r)} 0 0 1 ${f(x + w)} ${f(y + r)} ` +
        `V${f(y + h - r)} A${f(r)} ${f(r)} 0 0 1 ${f(x + w - r)} ${f(y + h)} H${f(x + r)} ` +
        `A${f(r)} ${f(r)} 0 0 1 ${f(x)} ${f(y + h - r)} V${f(y + r)} A${f(r)} ${f(r)} 0 0 1 ${f(x + r)} ${f(y)} Z`
      );
    }
    case 'line': {
      const c = [n(shape.x1), n(shape.y1), n(shape.x2), n(shape.y2)];
      if (c.some(Number.isNaN)) return null;
      return `M${f(c[0])} ${f(c[1])} L${f(c[2])} ${f(c[3])}`;
    }
    case 'polyline':
    case 'polygon': {
      if (!Array.isArray(shape.points)) return null;
      const points = shape.points
        .filter((p): p is unknown[] => Array.isArray(p) && p.length >= 2)
        .map((p) => [n(p[0]), n(p[1])]);
      if (points.length < 2 || points.some((p) => p.some(Number.isNaN))) return null;
      const closed = shape.type === 'polygon' || shape.closed === true;
      return `M${points.map((p) => `${f(p[0])} ${f(p[1])}`).join(' L')}${closed ? ' Z' : ''}`;
    }
    case 'path':
      return typeof shape.d === 'string' && shape.d.trim() ? shape.d : null;
    default:
      return null;
  }
}

/** The drawing in a reply: JSON (shapes, or plain SVG paths), maybe wrapped in other words. */
export function parseDrawing(content: string): { title: string; paths: string[] } | null {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(content.slice(start, end + 1)) as {
      title?: unknown;
      shapes?: unknown;
      paths?: unknown;
    };
    let paths: string[];
    if (Array.isArray(value.shapes)) {
      paths = value.shapes
        .filter((s): s is Shape => !!s && typeof s === 'object')
        .map(shapeToPath)
        .filter((p): p is string => !!p);
    } else if (Array.isArray(value.paths)) {
      paths = value.paths.filter((p): p is string => typeof p === 'string' && !!p.trim());
    } else return null;
    return { title: typeof value.title === 'string' ? value.title : '', paths };
  } catch {
    return null;
  }
}

/** What's wrong with a drawing, in words the model can act on, or '' if it's fine. */
export function checkDrawing(paths: string[]): string {
  if (paths.length < 6)
    return 'The drawing has too few parts: use 10 to 35 shapes, with the details that make it recognisable.';
  if (paths.length > 60) return 'The drawing has too many shapes: use at most 35.';
  if (paths.some((p) => p.length > 2000))
    return 'A path is too long: keep each under 400 characters.';
  let strokes;
  try {
    strokes = paths.flatMap((d) => flattenPath(d, 0.08)).filter((s) => s.length > 1);
  } catch {
    return 'A path is not valid SVG path data.';
  }
  if (strokes.length < 3) return 'Most paths draw nothing: check the SVG path data.';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let length = 0;
  for (const s of strokes) {
    length += polylineLength(s);
    for (const p of s) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return 'A path has an invalid number.';
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  if (minX < -20 || minY < -20 || maxX > 120 || maxY > 120)
    return 'Parts of the drawing are far outside the 100 x 100 box.';
  if (Math.max(maxX - minX, maxY - minY) < 40)
    return 'The drawing is too small: make the main outline span 70 to 90 units of the box.';
  if (length < 150) return 'The drawing is too sparse: add the details that make it recognisable.';
  return '';
}
