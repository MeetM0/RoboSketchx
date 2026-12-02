import type { Sketch } from '../lib/geometry/types';
import type { PlotterSettings } from '../lib/plot';
import { draw, type ActionResult } from './actions';
import type { Artist } from './artist';
import type { ImageArtist } from './image-artist';
import { entrySketch, type DirectUse, type DrawingLibrary } from './library';

// Designs a new drawing from words ("an astronaut") and makes its G-code. Used by the kids'
// brain (draw_new), by POST /v1/draw, and by `npm run draw`. A drawing the library already has
// is used as it is (library.ts); otherwise a model draws it as SVG (artist.ts), or an image
// model paints and traces it when set up (image-artist.ts). Our code always writes the G-code
// itself, so it is sized to the paper and safety-checked.

export type Design =
  | {
      title: string;
      sketch: Sketch;
      /** Where it came from: the library, the line artist or the image artist. */
      source: string;
    }
  | { error: string };

export class Drawer {
  constructor(
    private options: {
      artist: Artist;
      imageArtist?: ImageArtist;
      settings: PlotterSettings;
      library?: DrawingLibrary;
      /** Which exact library matches to draw as they are (default: only our own). */
      direct?: DirectUse;
    }
  ) {}

  /** A drawing of exactly this subject from the library, picked at random when there are several. */
  fromLibrary(subject: string): Design | null {
    const { library, direct = 'own' } = this.options;
    if (!library || direct === 'none') return null;
    const matches = library
      .match(subject)
      .exact.filter((e) => direct === 'all' || e.id.startsWith('own-'));
    const entry = matches[Math.floor(Math.random() * matches.length)];
    const sketch = entry && entrySketch(entry);
    return sketch?.strokes.length
      ? { title: entry.name, sketch, source: `library (${entry.id})` }
      : null;
  }

  /** The drawing as pen strokes, or why it couldn't be made. */
  async design(subject: string): Promise<Design> {
    const { artist, imageArtist, settings } = this.options;
    const stored = this.fromLibrary(subject);
    if (stored) return stored;
    if (imageArtist) {
      const painted = await imageArtist.draw(subject, settings);
      if ('sketch' in painted)
        return { title: subject, sketch: painted.sketch, source: 'image artist' };
      console.warn(`Image artist: ${painted.error} Using the line artist instead.`);
    }
    try {
      const drawing = await artist.draw(subject);
      if ('error' in drawing) return drawing;
      const refs = drawing.references.length ? `, shown ${drawing.references.join(', ')}` : '';
      return { title: drawing.title || subject, sketch: drawing.sketch, source: `artist${refs}` };
    } catch (e) {
      return { error: `The drawing failed: ${e instanceof Error ? e.message : e}` };
    }
  }

  /** The drawing as checked G-code for the robot (or a plotting script). */
  async gcode(subject: string): Promise<ActionResult & { sketch?: Sketch }> {
    const design = await this.design(subject);
    if ('error' in design) return { summary: design.error, isError: true };
    console.log(`Drawing "${design.title}" from the ${design.source}.`);
    return { ...draw(design.title, design.sketch, this.options.settings), sketch: design.sketch };
  }
}
