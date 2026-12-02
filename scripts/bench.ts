// Experiment: several ways to make a children's line drawing, side by side, with Gemini.
//
//   NODE_USE_ENV_PROXY=1 node --env-file-if-exists=.env -r sucrase/register scripts/bench.ts "a unicorn"
//
// A: one go (what the server does). B: draw, then show the model a picture of its drawing and
// let it fix it. C: four quick drawings, a model looks at them and picks the best. D: an image
// model paints a colouring page and our tracer turns it into pen lines. Writes OUT/index.html.
// ONLY=A,B picks approaches; FAST, STRONG, IMAGE pick models. The key is GEMINI_API_KEY.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';

import type { Sketch } from '../lib/geometry/types';
import { DEFAULT_PLOTTER_SETTINGS, sketchToSvg } from '../lib/plot';
import { photoToSketch } from '../lib/sources/photo';
import { Artist, checkDrawing } from '../server/artist';
import { decodeImage } from '../server/image-artist';
import { hiddenLineSketch } from '../server/layers';
import { DrawingLibrary } from '../server/library';
import { openAiChat } from '../server/open-brain';
import { svgToLayers } from '../server/svg';

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const KEY = process.env.GEMINI_API_KEY ?? 'proxy-injected';
const OUT = process.env.OUT ?? 'out';
const FAST = process.env.FAST ?? 'gemini-3.5-flash-lite';
const STRONG = process.env.STRONG ?? 'gemini-3.5-flash';
const IMAGE = process.env.IMAGE ?? 'gemini-3.1-flash-image';
const library = DrawingLibrary.load();
const chat = openAiChat({
  url: `${GEMINI}/openai/chat/completions`,
  apiKey: KEY,
  maxWaitSeconds: 60,
});

/** Pen strokes → PNG (what a person or a vision model would see on paper). */
export function rasterize(sketch: Sketch, size = 384): Buffer {
  const png = { width: size, height: size, data: Buffer.alloc(size * size * 4, 255) };
  const pts = sketch.strokes.flat();
  const minX = Math.min(...pts.map((p) => p.x));
  const maxX = Math.max(...pts.map((p) => p.x));
  const minY = Math.min(...pts.map((p) => p.y));
  const maxY = Math.max(...pts.map((p) => p.y));
  const scale = (size - 32) / Math.max(maxX - minX, maxY - minY, 1);
  const ox = (size - (maxX - minX) * scale) / 2;
  const oy = (size - (maxY - minY) * scale) / 2;
  const dot = (x: number, y: number) => {
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const px = Math.round(x + dx);
        const py = Math.round(y + dy);
        if (px < 0 || py < 0 || px >= size || py >= size) continue;
        const i = (py * size + px) * 4;
        png.data[i] = png.data[i + 1] = png.data[i + 2] = 0;
      }
  };
  for (const s of sketch.strokes)
    for (let k = 1; k < s.length; k++) {
      const a = { x: ox + (s[k - 1].x - minX) * scale, y: oy + (s[k - 1].y - minY) * scale };
      const b = { x: ox + (s[k].x - minX) * scale, y: oy + (s[k].y - minY) * scale };
      const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 2) + 1;
      for (let t = 0; t <= n; t++) dot(a.x + ((b.x - a.x) * t) / n, a.y + ((b.y - a.y) * t) / n);
    }
  return PNG.sync.write(png);
}

const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString('base64')}`;

/** A chat call with images, through Gemini's OpenAI-compatible API. */
async function vision(model: string, text: string, images: Buffer[], maxTokens = 16000) {
  const res = await fetch(`${GEMINI}/openai/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model,
      reasoning_effort: 'low',
      max_tokens: maxTokens,
      messages: [
        {
          role: 'user',
          content: [
            ...images.map((png) => ({ type: 'image_url', image_url: { url: dataUrl(png) } })),
            { type: 'text', text },
          ],
        },
      ],
    }),
  });
  const body = (await res.json()) as any;
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  return String(body.choices?.[0]?.message?.content ?? '');
}

function sketchOf(svg: string): Sketch | null {
  const layers = svgToLayers(svg);
  if (!layers || checkDrawing(layers)) return null;
  return hiddenLineSketch(layers);
}

type Result = { sketch?: Sketch; note: string; seconds: number };

async function timed(fn: () => Promise<{ sketch?: Sketch | null; note: string }>): Promise<Result> {
  const t = Date.now();
  try {
    const r = await fn();
    return { sketch: r.sketch ?? undefined, note: r.note, seconds: (Date.now() - t) / 1000 };
  } catch (e) {
    return {
      note: String(e instanceof Error ? e.message : e).slice(0, 200),
      seconds: (Date.now() - t) / 1000,
    };
  }
}

/** A: one go, with library references (what the server does today). */
async function oneGo(model: string, subject: string) {
  const r = await new Artist(chat, model, undefined, library).draw(subject);
  return 'error' in r
    ? { note: r.error }
    : { sketch: r.sketch, note: `refs: ${r.references.join(', ')}` };
}

const CRITIC = (
  subject: string,
  svg: string
) => `This picture is a line drawing of "${subject}" for a children's drawing robot (one black pen, outlines only, to colour in), made from the SVG below.

Look at the picture like a children's book illustrator and check:
- Would a 5-year-old instantly recognise ${subject}? Is every part they'd expect there?
- Is everything where it belongs (a hat ON the head, wheels UNDER a car, a rider ON the board), with parts touching, not floating?
- Is it cute and friendly (a face with big eyes and a smile on characters), with big simple shapes?
- Are there stray, broken or overlapping lines?

Then reply with the improved SVG only (same template: viewBox 0 0 100 100, fill white, black stroke; a filled shape hides what's behind it, fill="none" for lines that shouldn't). Fix the problems; keep what's good.

${svg}`;

/** B: draw, then look at the picture and fix it (visual self-refinement). */
async function lookAndFix(model: string, subject: string) {
  const first = await new Artist(chat, model, undefined, library).draw(subject);
  if ('error' in first) return { note: first.error };
  const svg = sketchToSvg(first.sketch);
  const reply = await vision(model, CRITIC(subject, svg), [rasterize(first.sketch)]);
  const fixed = sketchOf(reply);
  return fixed
    ? { sketch: fixed, note: 'fixed after looking' }
    : { sketch: first.sketch, note: 'fix failed; first try' };
}

/** C: several quick drawings, a model looks at them and picks the best. */
async function bestOf(n: number, drawModel: string, judgeModel: string, subject: string) {
  const tries = await Promise.all(
    Array.from({ length: n }, () =>
      new Artist(chat, drawModel, undefined, library)
        .draw(subject)
        .catch((e) => ({ error: String(e) }))
    )
  );
  const good = tries.filter((t): t is Extract<typeof t, { sketch: Sketch }> => 'sketch' in t);
  if (!good.length) return { note: 'all failed' };
  if (good.length === 1) return { sketch: good[0].sketch, note: 'only one worked' };
  const reply = await vision(
    judgeModel,
    `These ${good.length} pictures are line drawings of "${subject}" for young children to colour in. Which one would a 5-year-old like best and recognise instantly, with every part in the right place (e.g. a hat on the head) and nothing broken or floating? Reply with just its number, 1 to ${good.length}.`,
    good.map((g) => rasterize(g.sketch)),
    4000
  );
  const pick = Math.min(good.length, Math.max(1, parseInt(/\d+/.exec(reply)?.[0] ?? '1', 10)));
  return { sketch: good[pick - 1].sketch, note: `picked ${pick} of ${good.length}` };
}

/** D: an image model paints a colouring page; our tracer turns it into pen lines. */
async function paintAndTrace(model: string, subject: string) {
  const prompt = `A simple black and white colouring page for young children: ${subject}. Cute picture-book cartoon style, friendly face with big eyes and a smile, thick clean black outlines on a plain white background, one subject centred and filling the page, large simple shapes, no shading, no grey, no hatching, no text, no border.`;
  const res = await fetch(`${GEMINI}/models/${model}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': KEY,
      Authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ['IMAGE'] },
    }),
  });
  const body = (await res.json()) as any;
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  const part = body.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData);
  if (!part) throw new Error(`no image: ${JSON.stringify(body).slice(0, 200)}`);
  const bytes = Buffer.from(part.inlineData.data, 'base64');
  writeFileSync(join(OUT, `painted-${slug(subject)}.png`), bytes);
  const { sketch } = photoToSketch(decodeImage(new Uint8Array(bytes)), {
    detail: 'medium',
    removeBackground: false,
    settings: DEFAULT_PLOTTER_SETTINGS,
    trace: 'lines',
  });
  return { sketch, note: `${sketch.strokes.length} strokes traced` };
}

const slug = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const APPROACHES: [
  string,
  (subject: string) => Promise<{ sketch?: Sketch | null; note: string }>,
][] = [
  [`A one go (${FAST})`, (s) => oneGo(FAST, s)],
  [`A one go (${STRONG})`, (s) => oneGo(STRONG, s)],
  [`B look & fix (${FAST})`, (s) => lookAndFix(FAST, s)],
  [`C best of 4 (${FAST}, judged)`, (s) => bestOf(4, FAST, FAST, s)],
  [`D paint & trace (${IMAGE})`, (s) => paintAndTrace(IMAGE, s)],
];

async function main() {
  const subjects = process.argv.slice(2);
  const only = process.env.ONLY?.split(',');
  const approaches = only
    ? APPROACHES.filter(([n]) => only.some((o: string) => n.startsWith(o)))
    : APPROACHES;
  mkdirSync(OUT, { recursive: true });
  const rows: string[] = [];
  const results: Record<
    string,
    Record<string, { note: string; seconds: number; strokes?: number }>
  > = {};
  for (const subject of subjects) {
    const cells = await Promise.all(
      approaches.map(async ([name, fn]) => {
        const r = await timed(() => fn(subject));
        console.log(
          `${subject} | ${name}: ${r.sketch ? r.sketch.strokes.length + ' strokes' : 'FAILED'} ${r.seconds.toFixed(1)}s ${r.note}`
        );
        (results[subject] ??= {})[name] = {
          note: r.note,
          seconds: r.seconds,
          strokes: r.sketch?.strokes.length,
        };
        if (r.sketch)
          writeFileSync(join(OUT, `${slug(subject)}--${slug(name)}.png`), rasterize(r.sketch, 300));
        const art = r.sketch
          ? `<img src="${slug(subject)}--${slug(name)}.png">`
          : `<p class="e">${r.note.replace(/</g, '&lt;')}</p>`;
        return `<figure><div class="a">${art}</div><b>${name}</b><span>${r.seconds.toFixed(0)} s · ${r.sketch?.strokes.length ?? '-'} strokes</span></figure>`;
      })
    );
    rows.push(`<h2>${subject}</h2><div class="g">${cells.join('')}</div>`);
  }
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  writeFileSync(
    join(OUT, 'index.html'),
    `<!doctype html><meta charset="utf-8"><style>body{font-family:system-ui;margin:16px;background:#f6f5f1;width:1500px}h2{font-size:18px;margin:14px 0 6px}.g{display:grid;grid-template-columns:repeat(${approaches.length},1fr);gap:10px}figure{margin:0;background:#fff;border-radius:8px;padding:8px}.a{aspect-ratio:1;display:flex;align-items:center;justify-content:center}.a img{width:100%}b{display:block;font-size:12px}span{font-size:11px;color:#777}.e{color:#b3372f;font-size:11px}</style>${rows.join('')}`
  );
}

main();
