// Builds the drawing library (server/library/openmoji.json) from OpenMoji's black outline
// emoji: about a thousand clean line drawings of animals, food, vehicles, places, toys and faces.
//
//   npm pack openmoji@17.0.0 && tar xzf openmoji-17.0.0.tgz
//   npm run build-library -- package
//
// OpenMoji (https://openmoji.org) is CC BY-SA 4.0: credit it wherever the drawings are used, and
// the library file is shared under the same licence (see server/library/README.md).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { entrySketch, type LibraryEntry } from '../server/library';

type OpenMoji = {
  hexcode: string;
  group: string;
  annotation: string;
  tags: string;
  openmoji_tags: string;
  skintone: string;
};

/** Groups a child might ask the robot to draw (not people, flags, symbols or logos). */
const GROUPS = new Set([
  'animals-nature',
  'food-drink',
  'travel-places',
  'activities',
  'objects',
  'smileys-emotion',
]);

/** Not for a children's drawing robot (weapons, alcohol, smoking, medicine, death, sick). */
const NOT_FOR_KIDS =
  /knife|dagger|sword|pistol|gun|bomb|axe|coffin|funeral|urn|headstone|skull|cigarette|syringe|pill|blood|beer|wine|cocktail|sake|whisky|tumbler|champagne|popping cork|clinking|bottle|vomit|nauseated|sneezing|injury|thermometer|mask|razor|handcuff|chains|prohibited|no one|dice|slot|money|dollar|euro|yen|pound|coin|credit card|chart|pinching hand/;

/** Line art only: the pen's own style (stroke, width, caps) comes from the robot. */
function compact(svg: string): string {
  const line = /<g id="line">([\s\S]*?)<\/g>\s*<\/svg>/.exec(svg)?.[1] ?? '';
  return (
    line
      .replace(
        /\s(?:stroke|stroke-width|stroke-linecap|stroke-linejoin|stroke-miterlimit|id)="[^"]*"/g,
        ''
      )
      // One decimal place is a tenth of a unit in a 72-unit box: far finer than a pen.
      .replace(/-?\d*\.\d+/g, (n) => Number(n).toFixed(1))
      .replace(/\s+/g, ' ')
      .replace(/> </g, '><')
      .trim()
  );
}

const words = (text: string) =>
  text
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => /^[a-z][a-z -]*$/.test(t));

function main() {
  const dir = process.argv[2];
  if (!dir || !existsSync(join(dir, 'data', 'openmoji.json'))) {
    console.error('Usage: npm run build-library -- <unpacked openmoji package folder>');
    process.exit(1);
  }
  const all = JSON.parse(readFileSync(join(dir, 'data', 'openmoji.json'), 'utf8')) as OpenMoji[];
  const entries: LibraryEntry[] = [];
  for (const e of all) {
    if (!GROUPS.has(e.group) || e.skintone || NOT_FOR_KIDS.test(e.annotation.toLowerCase()))
      continue;
    const file = join(dir, 'black', 'svg', `${e.hexcode}.svg`);
    if (!existsSync(file)) continue;
    const svg = compact(readFileSync(file, 'utf8'));
    if (!svg) continue;
    const tags = [...new Set([...words(e.tags), ...words(e.openmoji_tags)])];
    const entry = {
      id: `openmoji-${e.hexcode}`,
      name: e.annotation.toLowerCase(),
      tags,
      box: 72,
      svg,
    };
    // Only drawings the robot can actually draw (a few are all fill and no line).
    if (entrySketch(entry)?.strokes.length) entries.push(entry);
  }
  const out = join('server', 'library', 'openmoji.json');
  writeFileSync(out, JSON.stringify(entries) + '\n');
  console.log(`${out}: ${entries.length} drawings`);
}

main();
