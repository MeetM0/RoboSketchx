import { polylineLength } from '../lib/geometry/polyline';
import { CATALOG } from '../lib/sources/catalog';
import { flattenPath } from '../lib/sources/catalog/svg-path';
import { ChatError, type ChatClient, type ChatMessage, type ChatRequest } from './open-brain';

// The artist: designs a new line drawing when a child asks for something that isn't in the
// gallery. The chat model only names the subject ("a dinosaur"); this asks a model, with an
// illustrator's prompt and the gallery's own pictures as examples, for SVG paths, then checks
// the drawing and asks again once if it's poor. The paths become G-code through the same
// checked code as everything else; the model never writes G-code itself, since models are
// unreliable with long lists of exact coordinates and raw G-code would skip the safety checks.

const SYSTEM = `You are an illustrator for a children's drawing robot that draws with one pen on paper. You design simple, cheerful line drawings, like a children's colouring book.

Reply with JSON only: {"title": "...", "paths": ["...", "..."]}
- Each path is SVG path data (commands M L H V Q C A Z, absolute coordinates) in a 100 x 100 box: x to the right, y DOWN.
- Draw the main outline first, big: it should span about 70 to 90 units of the box, centred. Then 4 to 15 inner details (eyes, windows, petals, spots).
- Outlines only: no shading, hatching, fills or text. Every line is drawn with the pen.
- Simple and instantly recognisable: the shape a 6-year-old would draw, done neatly. Prefer smooth curves (Q, C, A) for living things.
- Use 5 to 30 paths in total, each under 400 characters. Close shapes with Z.`;

/** Gallery pictures shown to the model as examples of the style and format. */
const EXAMPLES = ['owl', 'rocket', 'house'];

export type ArtistResult = { title: string; paths: string[] } | { error: string };

export class Artist {
  constructor(
    private chat: ChatClient,
    private model: string
  ) {}

  async draw(subject: string): Promise<ArtistResult> {
    const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM }];
    for (const id of EXAMPLES) {
      const picture = CATALOG.find((p) => p.id === id);
      if (!picture) continue;
      messages.push({ role: 'user', content: `Draw: ${picture.name.toLowerCase()}` });
      messages.push({
        role: 'assistant',
        content: JSON.stringify({ title: picture.name.toLowerCase(), paths: picture.paths }),
      });
    }
    messages.push({ role: 'user', content: `Draw: ${subject}` });

    let problem = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const request: ChatRequest = {
        model: this.model,
        messages,
        temperature: attempt === 0 ? 0.5 : 0.3,
        max_tokens: 6000,
        response_format: { type: 'json_object' },
      };
      let response;
      try {
        response = await this.chat(request);
      } catch (e) {
        // Some providers or models don't take a JSON mode; the prompt asks for JSON anyway.
        if (!(e instanceof ChatError) || e.status !== 400) throw e;
        const { response_format, ...plain } = request;
        void response_format;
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

/** The drawing in a reply: JSON, possibly wrapped in a code block or other words. */
export function parseDrawing(content: string): { title: string; paths: string[] } | null {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(content.slice(start, end + 1)) as { title?: unknown; paths?: unknown };
    if (!Array.isArray(value.paths)) return null;
    const paths = value.paths.filter((p): p is string => typeof p === 'string' && !!p.trim());
    return { title: typeof value.title === 'string' ? value.title : '', paths };
  } catch {
    return null;
  }
}

/** What's wrong with a drawing, in words the model can act on, or '' if it's fine. */
export function checkDrawing(paths: string[]): string {
  if (paths.length < 3) return 'The drawing has too few lines: use at least 5 paths.';
  if (paths.length > 40) return 'The drawing has too many paths: use at most 30.';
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
