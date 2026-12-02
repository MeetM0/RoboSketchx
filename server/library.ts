import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Sketch } from '../lib/geometry/types';
import { hiddenLineSketch } from './layers';
import { svgToLayers } from './svg';

// The drawing library: good line drawings we already have, looked up by what a child asks for
// (retrieval for the artist). Two uses:
//  - Exact match ("a dinosaur"): draw the stored picture. No AI, so it's instant, free and
//    always good.
//  - Partial match ("a dinosaur wearing a party hat"): show the artist the closest drawings as
//    examples, so it builds on a good dinosaur instead of inventing one.
// Our own hand-picked drawings (own.json) come first; OpenMoji's outline emoji fill the rest.

export type LibraryEntry = {
  id: string;
  /** What it shows, e.g. "t-rex". */
  name: string;
  /** Other words for it, e.g. ["dinosaur", "tyrannosaurus"]. */
  tags: string[];
  /** The size of the square box the drawing is in. */
  box: number;
  /** The SVG elements of the drawing, without the <svg> around them. */
  svg: string;
};

export type LibraryMatch = { exact: LibraryEntry[]; related: LibraryEntry[] };

/** Words that say nothing about what to draw. */
const FILLER = new Set(
  (
    'a an the of with and in on at to for some please draw me my picture drawing ' +
    'cute little happy big small tiny cheerful funny nice lovely silly cool ' +
    'one two three four five six seven eight nine ten lots many'
  ).split(' ')
);

/** "cats" → "cat", "puppies" → "puppy", "boxes" → "box"; good enough for matching. */
export function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Children's words for things the library names differently. */
const SYNONYMS: Record<string, string> = {
  car: 'automobile',
  kitty: 'cat',
  kitten: 'cat',
  puppy: 'dog',
  doggy: 'dog',
  bunny: 'rabbit',
  plane: 'airplane',
  aeroplane: 'airplane',
  aircraft: 'airplane',
  firetruck: 'fire engine',
  lorry: 'truck',
  dino: 'dinosaur',
  trex: 't-rex',
  sweet: 'candy',
  lolly: 'lollipop',
  ladybird: 'lady beetle',
  ladybug: 'lady beetle',
  icecream: 'ice cream',
};

/** The words of a name or request, stemmed, without filler or single letters ("t-rex": rex). */
const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/fire truck/g, 'fire engine')
    .split(/[^a-z]+/)
    .filter((w) => w.length > 1 && !FILLER.has(w))
    .map(stem)
    .flatMap((w) => (SYNONYMS[w] ? wordsOf(SYNONYMS[w]) : [w]));

/** A tag as one phrase ("puppy eyes" stays together, so it doesn't make a face a puppy). */
const phraseOf = (text: string) => wordsOf(text).join(' ');

type Indexed = {
  entry: LibraryEntry;
  name: Set<string>;
  tags: Set<string>;
  phrases: Set<string>;
  own: boolean;
};

/** Which exact matches the robot draws as they are, without asking the artist. */
export type DirectUse = 'own' | 'all' | 'none';

export class DrawingLibrary {
  private index: Indexed[];

  constructor(own: LibraryEntry[], shared: LibraryEntry[] = []) {
    const indexed = (entry: LibraryEntry, isOwn: boolean): Indexed => ({
      entry,
      name: new Set(wordsOf(entry.name)),
      tags: new Set(entry.tags.flatMap(wordsOf)),
      phrases: new Set(entry.tags.map(phraseOf)),
      own: isOwn,
    });
    this.index = [...own.map((e) => indexed(e, true)), ...shared.map((e) => indexed(e, false))];
  }

  /** The library in server/library: our own drawings, then OpenMoji's. */
  static load(dir = join(__dirname, 'library')): DrawingLibrary {
    const read = (file: string) =>
      JSON.parse(readFileSync(join(dir, file), 'utf8')) as LibraryEntry[];
    return new DrawingLibrary(read('own.json'), read('openmoji.json'));
  }

  get size() {
    return this.index.length;
  }

  /** Drawings of exactly this subject, and the closest ones for anything more. */
  match(subject: string, limit = 3): LibraryMatch {
    const words = wordsOf(subject);
    if (!words.length) return { exact: [], related: [] };
    const asked = new Set(words);
    // The subject is the drawing's name ("t-rex", "cat face")…
    let exact = this.index.filter(
      (i) => i.name.size === asked.size && [...i.name].every((w) => asked.has(w))
    );
    // …or names a kind of thing ("dinosaur": a t-rex or a sauropod).
    if (!exact.length) {
      const phrase = words.join(' ');
      const kind = this.index.filter((i) => i.phrases.has(phrase));
      if (kind.length <= 6) exact = kind;
    }
    // Our own drawings are the cutest: when there are some, use only those.
    if (exact.some((i) => i.own)) exact = exact.filter((i) => i.own);

    const scored = this.index
      .map((i) => {
        let score = 0;
        for (const w of asked) score += i.name.has(w) ? 3 : i.tags.has(w) ? 1 : 0;
        // A bit extra for our own, and for short names (a "dog" over a "dog face"
        // or a "hot dog" when asked for a dog wearing a hat).
        return { i, score: score ? score + (i.own ? 0.5 : 0) - i.name.size * 0.1 : 0 };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score);
    // Cover as many of the asked-for things as possible: a dinosaur AND a hat, not two dinosaurs.
    const related: Indexed[] = [];
    const covered = new Set<string>();
    for (const { i } of scored) {
      const adds = [...asked].some((w) => !covered.has(w) && (i.name.has(w) || i.tags.has(w)));
      if (!adds) continue;
      related.push(i);
      for (const w of asked) if (i.name.has(w) || i.tags.has(w)) covered.add(w);
      if (related.length >= limit) break;
    }
    // Fill up with the next best if there's room.
    for (const { i } of scored) {
      if (related.length >= limit) break;
      if (!related.includes(i)) related.push(i);
    }
    return { exact: exact.map((i) => i.entry), related: related.map((i) => i.entry) };
  }
}

/** An entry as a complete SVG in the artist's template (100 x 100 box, white fill). */
export function entrySvg(entry: LibraryEntry): string {
  const inner =
    entry.box === 100
      ? entry.svg
      : `<g transform="scale(${+(100 / entry.box).toFixed(4)})" fill="none">${entry.svg}</g>`;
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="white" stroke="black" stroke-width="1">' +
    `<title>${entry.name}</title>${inner}</svg>`
  );
}

/** An entry as the robot's pen strokes. */
export function entrySketch(entry: LibraryEntry): Sketch | null {
  const layers = svgToLayers(entrySvg(entry));
  return layers ? hiddenLineSketch(layers) : null;
}
