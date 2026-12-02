import { polylineLength } from '../lib/geometry/polyline';
import type { Sketch } from '../lib/geometry/types';
import { hiddenLineSketch, type Layer } from './layers';
import { ChatError, type ChatClient, type ChatMessage, type ChatRequest } from './open-brain';
import { svgToLayers } from './svg';

// The artist: designs a new line drawing when a child asks for something that isn't in the
// gallery. The model draws it however it likes, as an ordinary SVG; we only tell it what a
// one-pen robot can't do. Our code reads the SVG (svg.ts), hides lines behind filled shapes in
// front (layers.ts), checks the result, and asks once more if it's poor. The G-code is made
// from the strokes by the same checked code as everything else.

const SYSTEM = `You draw pictures for a children's drawing robot that holds one pen over paper.

Reply with one SVG and nothing else, starting from this template:

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="white" stroke="black" stroke-width="1">
  <title>what it shows</title>
  <!-- the drawing -->
</svg>

What the robot can draw:
- Only lines: every shape is drawn as its outline with one black pen. No text, colours, shading or images.
- Later elements are in front: a filled shape (the template fills white) hides the lines behind it. Use fill="none" for lines that shouldn't cover anything.
- Just the subject, no frame or background, filling most of the box.

Make it a cheerful drawing a child would love to colour in.`;

export type ArtistResult = { title: string; sketch: Sketch } | { error: string };

export class Artist {
  constructor(
    private chat: ChatClient,
    private model: string
  ) {}

  async draw(subject: string): Promise<ArtistResult> {
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `Draw: ${subject}` },
    ];
    let problem = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const request: ChatRequest = {
        model: this.model,
        messages,
        temperature: 0.6,
        max_tokens: 4000,
        // Reasoning models draw better with more thought (Groq's gpt-oss takes this setting).
        ...(/gpt-oss/i.test(this.model) ? { reasoning_effort: 'medium' as const } : {}),
      };
      let response;
      try {
        response = await this.chat(request);
      } catch (e) {
        // A provider or model that doesn't take the reasoning setting: ask plainly.
        if (!(e instanceof ChatError) || e.status !== 400 || !request.reasoning_effort) throw e;
        const { reasoning_effort, ...plain } = request;
        void reasoning_effort;
        response = await this.chat(plain);
      }
      const content = response.choices[0]?.message.content ?? '';
      const layers = svgToLayers(content);
      problem = layers ? checkDrawing(layers) : 'The reply had no SVG.';
      const sketch = layers && !problem ? hiddenLineSketch(layers) : null;
      if (sketch) return { title: titleOf(content) || subject, sketch };
      if (!problem) problem = 'The SVG draws nothing.';
      // Show the model its attempt and what's wrong with it, and ask once more.
      messages.push({ role: 'assistant', content: content.slice(0, 12000) || '(empty)' });
      messages.push({ role: 'user', content: `${problem} Draw ${subject} again.` });
    }
    return { error: `Couldn't draw ${subject}: ${problem}` };
  }
}

function titleOf(svg: string): string {
  const match = /<title>([^<]{1,80})<\/title>/i.exec(svg);
  return match ? match[1].trim() : '';
}

/** What's wrong with a drawing, in words the model can act on, or '' if it's fine. */
export function checkDrawing(layers: Layer[]): string {
  const strokes = layers.flatMap((l) => l.strokes).filter((s) => s.length > 1);
  if (strokes.length < 3)
    return 'The drawing is too simple: draw the parts that make it recognisable.';
  if (strokes.length > 600)
    return 'The drawing has too many lines for a pen: leave out shading and texture.';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let length = 0;
  for (const s of strokes) {
    length += polylineLength(s);
    for (const p of s) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return 'A shape has an invalid number.';
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  if (minX < -20 || minY < -20 || maxX > 120 || maxY > 120)
    return 'Parts of the drawing are far outside the 100 x 100 box.';
  if (Math.max(maxX - minX, maxY - minY) < 40)
    return 'The drawing is too small: make it fill most of the 100 x 100 box.';
  if (length < 150) return 'The drawing is too sparse: add the details that make it recognisable.';
  return '';
}
