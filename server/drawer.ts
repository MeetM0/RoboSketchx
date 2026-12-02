import type { Sketch } from '../lib/geometry/types';
import type { PlotterSettings } from '../lib/plot';
import { draw, type ActionResult } from './actions';
import type { Artist } from './artist';
import type { ImageArtist } from './image-artist';

// Designs a new drawing from words ("an astronaut") and makes its G-code. Used by the kids'
// brain (draw_new), by POST /v1/draw, and by `npm run draw`. A model draws it as SVG
// (artist.ts); an image model can paint and trace instead when set up (image-artist.ts). Our
// code always writes the G-code itself, so it is sized to the paper and safety-checked.

export type Design = { title: string; sketch: Sketch } | { error: string };

export class Drawer {
  constructor(
    private options: { artist: Artist; imageArtist?: ImageArtist; settings: PlotterSettings }
  ) {}

  /** The drawing as pen strokes, or why it couldn't be made. */
  async design(subject: string): Promise<Design> {
    const { artist, imageArtist, settings } = this.options;
    if (imageArtist) {
      const painted = await imageArtist.draw(subject, settings);
      if ('sketch' in painted) return { title: subject, sketch: painted.sketch };
      console.warn(`Image artist: ${painted.error} Using the line artist instead.`);
    }
    try {
      const drawing = await artist.draw(subject);
      return 'error' in drawing
        ? drawing
        : { title: drawing.title || subject, sketch: drawing.sketch };
    } catch (e) {
      return { error: `The drawing failed: ${e instanceof Error ? e.message : e}` };
    }
  }

  /** The drawing as checked G-code for the robot (or a plotting script). */
  async gcode(subject: string): Promise<ActionResult & { sketch?: Sketch }> {
    const design = await this.design(subject);
    if ('error' in design) return { summary: design.error, isError: true };
    return { ...draw(design.title, design.sketch, this.options.settings), sketch: design.sketch };
  }
}
