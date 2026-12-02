import { polylineLength } from '../lib/geometry/polyline';
import type { Sketch } from '../lib/geometry/types';
import { hiddenLineSketch, type Layer } from './layers';
import { entrySvg, type DrawingLibrary, type LibraryEntry } from './library';
import { ChatError, type ChatClient, type ChatMessage, type ChatRequest } from './open-brain';
import { svgToLayers } from './svg';

// The artist: designs a new line drawing when a child asks for something that isn't in the
// gallery, as an ordinary SVG. With the drawing library (library.ts), it's first shown good
// drawings of related things to build on. Strong models get what a one-pen robot can't do and
// one tip: trace the outer shape first. Smaller open models get guidance and worked examples
// instead, because left free they draw blobs (artist style "guided"). Our code reads the SVG
// (svg.ts), hides lines behind filled shapes in front (layers.ts), checks the result, and asks
// once more if it's poor. The G-code is made from the strokes by the same checked code as
// everything else.

const BASE = `You draw pictures for a children's drawing robot that holds one pen over paper.

Reply with one SVG and nothing else, starting from this template:

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="white" stroke="black" stroke-width="1">
  <title>what it shows</title>
  <!-- the drawing -->
</svg>

What the robot can draw:
- Only lines: every shape is drawn as its outline with one black pen. No text, colours, shading or images.
- Later elements are in front: a filled shape (the template fills white) hides the lines behind it. Use fill="none" for lines that shouldn't cover anything.
- Just the subject, no frame or background, filling most of the box.

Draw it the way picture books for young children do, because that's what children love:
- Friendly characters: animals and things get a face that looks out at the child, with big eyes and a smile.
- Big round heads, soft chunky shapes, short stubby legs. Nothing sharp or scary.
- Exaggerate what makes it itself: a giraffe's long neck, an elephant's big ears and trunk, a dinosaur's spikes.
- Big, simple areas that are easy to colour in, not tiny fiddly bits.`;

/**
 * For strong models. Left to stack separate filled parts, they often fit them badly (a neck
 * poking through the body); tracing the outer shape first gives cleaner, recognisable drawings.
 */
const FREE = `${BASE}

How to draw it: first trace each main object's whole outer shape as one closed outline, like tracing its shadow (for an animal: body, head, legs, tail, spikes and ears all in one path). Then add the details inside it (eyes, smile, spots, folds) with fill="none". Use separate filled shapes only for objects that really sit in front of others.`;

/**
 * For smaller open models, which draw poorly when left to themselves (blobs and loose parts):
 * the same template plus how to draw well, and two worked examples.
 */
const GUIDED = `${BASE}

How to draw well:
- First, in an SVG comment, plan like an artist in 2 to 5 sentences: the parts, their sizes, and where each sits relative to the others (on top, inside, touching, behind).
- List elements from BACK to FRONT: things behind first, things in front last (a head after the body it sits in front of; eyes after the head). Filled shapes then hide what's behind them, so overlap parts freely.
- Pick the view that shows the subject best: most animals and vehicles from the SIDE (a dinosaur's long neck, tail and big back legs; a car's wheels); people, robots and faces from the front.
- Draw what makes this subject itself: its real silhouette, as one closed path with Q or C curves when it isn't a simple circle (like the whale's body). Don't build every animal from a round head on a round body.
- The subject spans about 80 units of the box, centred, in 12 to 35 elements: the main outlines, then the details that make it recognisable and fun.
- Parts connect: a head sits on or overlaps the body; ears, horns and hats overlap the head; arms and legs start inside the body. Nothing floats with a gap.
- Characters' arms, legs, tails and necks have thickness (ellipses, rounded rects or closed curved paths), not single lines. Single lines only for thin things: whiskers, sticks, strings.
- Living things have smooth, rounded shapes, not boxes.`;

/** Worked examples for the guided style. */
const EXAMPLES: [string, string][] = [
  [
    'a snowman with a hat and scarf',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="white" stroke="black" stroke-width="1">
  <title>a snowman with a hat and scarf</title>
  <!-- Three snowballs stacked and just touching: a big base at the bottom, a middle body, a small head on top. A top hat sits on the head: a brim across the top of the head and a tall crown. A scarf wraps the neck where head meets body, with one end hanging down. Stick arms come out of the sides of the body. Face: two eyes, a carrot nose, a smile. Three buttons down the body. -->
  <circle cx="50" cy="80" r="16"/> <!-- base -->
  <circle cx="50" cy="52" r="12"/> <!-- body -->
  <circle cx="50" cy="31" r="9"/> <!-- head -->
  <rect x="39" y="20" width="22" height="3" rx="1"/> <!-- hat brim -->
  <polyline points="43,20 43,6 57,6 57,20" fill="none"/> <!-- hat crown -->
  <line x1="43" y1="16" x2="57" y2="16"/> <!-- hat band -->
  <circle cx="46.5" cy="29" r="1.2"/> <!-- left eye -->
  <circle cx="53.5" cy="29" r="1.2"/> <!-- right eye -->
  <polygon points="50,31 57,32.5 50,33.5"/> <!-- carrot nose -->
  <path d="M45.5 35 Q50 38.5 54.5 35" fill="none"/> <!-- smile -->
  <path d="M41.5 38.5 Q50 43 58.5 38.5" fill="none"/> <!-- scarf top -->
  <path d="M41 41.5 Q50 46 59 41.5" fill="none"/> <!-- scarf bottom -->
  <polyline points="53,44 55.5,55 59.5,54 57,43" fill="none"/> <!-- scarf end -->
  <circle cx="50" cy="49" r="1.3"/> <!-- button -->
  <circle cx="50" cy="55" r="1.3"/> <!-- button -->
  <circle cx="50" cy="61" r="1.3"/> <!-- button -->
  <polyline points="38.5,50 24,40" fill="none"/> <!-- left arm -->
  <line x1="28" y1="42.7" x2="26" y2="36"/> <!-- left twig -->
  <polyline points="61.5,50 76,40" fill="none"/> <!-- right arm -->
  <line x1="72" y1="42.7" x2="74" y2="36"/> <!-- right twig -->
  <line x1="24" y1="96" x2="76" y2="96"/> <!-- ground -->
</svg>`,
  ],
  [
    'a whale',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="white" stroke="black" stroke-width="1">
  <title>a whale</title>
  <!-- Side view, facing left. The whale's long rounded body is one big curved outline from the nose on the left to the tail on the right, where the flukes rise up. A flipper sits in front of the belly. An eye and a smile near the front, a groove along the belly, a water spout from the blowhole on top, and waves below. -->
  <path d="M6 54 C6 34 28 24 50 26 C66 27 76 34 82 42 L88 38 Q92 30 98 26 Q97 38 92 45 Q97 50 99 58 Q92 56 87 51 L82 52 C78 64 60 72 40 72 C20 72 6 66 6 54 Z"/> <!-- body and tail -->
  <path d="M14 62 Q38 71 66 62" fill="none"/> <!-- belly groove -->
  <path d="M38 60 Q42 75 53 74 Q51 65 45 58 Z"/> <!-- flipper -->
  <circle cx="22" cy="46" r="2"/> <!-- eye -->
  <circle cx="22.7" cy="45.3" r="0.6"/> <!-- eye shine -->
  <path d="M8 55 Q16 60 27 56" fill="none"/> <!-- smile -->
  <line x1="30" y1="28.5" x2="34" y2="28"/> <!-- blowhole -->
  <path d="M31 26 Q28 17 21 13" fill="none"/> <!-- spout left -->
  <path d="M32 26 Q32 15 31 8" fill="none"/> <!-- spout middle -->
  <path d="M33 26 Q36 16 43 12" fill="none"/> <!-- spout right -->
  <circle cx="19" cy="10" r="1.2"/> <!-- drop -->
  <circle cx="45" cy="9" r="1.2"/> <!-- drop -->
  <path d="M2 84 Q10 79 18 84 Q26 89 34 84 Q42 79 50 84 Q58 89 66 84 Q74 79 82 84 Q90 89 98 84" fill="none"/> <!-- waves -->
  <path d="M20 92 Q28 88 36 92 Q44 96 52 92" fill="none"/> <!-- small wave -->
</svg>`,
  ],
];

/** "free": the model draws however it likes. "guided": rules and examples, for weaker models. */
export type ArtistStyle = 'free' | 'guided';

/** Strong models (Claude, Gemini, OpenAI's GPT) draw best left free; open models need guidance. */
export function defaultStyle(model: string): ArtistStyle {
  // OpenAI's own GPT models count as strong; its open gpt-oss models don't.
  return /^(claude-|gemini|gpt-(?!oss)|o\d)/i.test(model) ? 'free' : 'guided';
}

export type ArtistResult =
  | {
      title: string;
      sketch: Sketch;
      /** The library drawings it was shown for reference. */
      references: string[];
    }
  | { error: string };

/** The request, with related drawings from the library to build on. */
export function withReferences(subject: string, references: LibraryEntry[]): string {
  if (!references.length) return `Draw: ${subject}`;
  return (
    'Line drawings of related things, for reference. Use their shapes and proportions where ' +
    'they help, but draw your own picture of the whole subject, as cute and cheerful as you can.\n\n' +
    references.map(entrySvg).join('\n\n') +
    `\n\nDraw: ${subject}`
  );
}

export class Artist {
  constructor(
    private chat: ChatClient,
    private model: string,
    private style: ArtistStyle = defaultStyle(model),
    /** Related drawings to show the model (retrieval); none without it. */
    private library?: DrawingLibrary
  ) {}

  async draw(subject: string): Promise<ArtistResult> {
    const messages: ChatMessage[] = [
      { role: 'system', content: this.style === 'free' ? FREE : GUIDED },
    ];
    if (this.style === 'guided') {
      for (const [example, svg] of EXAMPLES) {
        messages.push({ role: 'user', content: `Draw: ${example}` });
        messages.push({ role: 'assistant', content: svg });
      }
    }
    const references = this.library?.match(subject).related ?? [];
    messages.push({ role: 'user', content: withReferences(subject, references) });
    let problem = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const request: ChatRequest = {
        model: this.model,
        messages,
        temperature: 0.6,
        // Thinking models (Gemini Flash, Claude, GPT) spend part of this on thinking. Groq's
        // rate limit counts it in full, so gpt-oss there keeps a smaller one.
        max_tokens: /gpt-oss/i.test(this.model) ? 4000 : 16000,
        // gpt-oss on Groq draws better with more thought. Gemini Flash thinks for minutes
        // unless told not to, too long for a child waiting.
        ...(/gpt-oss/i.test(this.model)
          ? { reasoning_effort: 'medium' as const }
          : /^gemini/i.test(this.model)
            ? { reasoning_effort: 'low' as const }
            : {}),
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
      // A reply cut off mid-SVG reads as a tiny drawing: say what really happened.
      if (problem && response.choices[0]?.finish_reason === 'length')
        problem =
          'Your reply was cut off before the SVG was finished: draw it with fewer, simpler shapes.';
      const sketch = layers && !problem ? hiddenLineSketch(layers) : null;
      if (sketch)
        return {
          title: titleOf(content) || subject,
          sketch,
          references: references.map((r) => r.name),
        };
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
