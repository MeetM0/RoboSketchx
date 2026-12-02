// Words in, G-code out, from the command line:
//
//   npm run draw -- "an astronaut"
//
// Writes drawings/an-astronaut--<model>.gcode (ready for any plotting script) and an .svg preview.
// Uses the same settings as the voice server (.env): the text model in ARTIST_MODEL (or
// LLM_MODEL), plus the image artist if IMAGE_API_KEY is set. A4 paper, 10 mm margin.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_PLOTTER_SETTINGS, sketchToSvg } from '../lib/plot';
import { loadConfig } from '../server/config';
import { drawerFromConfig } from '../server/index';

async function main() {
  const subject = process.argv.slice(2).join(' ').trim();
  if (!subject) {
    console.error('What should I draw? npm run draw -- "an astronaut"');
    process.exit(1);
  }
  const config = loadConfig({ needsToken: false });
  const drawer = drawerFromConfig(config, DEFAULT_PLOTTER_SETTINGS, 75);
  console.log(
    `Designing ${subject} with ${config.image ? config.image.model : config.artist.model}…`
  );
  const started = Date.now();
  const result = await drawer.gcode(subject);
  if (!result.action || result.action.type !== 'draw' || !result.sketch) {
    console.error(`Couldn't draw it: ${result.summary}`);
    process.exit(1);
  }
  const slug = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  // The model's name too, so drawings from different models can be compared side by side.
  const model = config.image ? config.image.model : config.artist.model;
  const name = `${slug(subject) || 'drawing'}--${slug(model.split('/').pop() ?? model)}`;
  mkdirSync('drawings', { recursive: true });
  const gcodePath = join('drawings', `${name}.gcode`);
  const svgPath = join('drawings', `${name}.svg`);
  writeFileSync(gcodePath, result.action.gcode);
  writeFileSync(svgPath, sketchToSvg(result.sketch));
  const lines = result.action.gcode.split('\n').length;
  console.log(
    `${gcodePath}: ${result.action.strokes} strokes, ${lines} lines (${((Date.now() - started) / 1000).toFixed(1)} s)`
  );
  console.log(`Preview: ${svgPath}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
