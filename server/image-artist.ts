import { decode as decodeJpeg } from 'jpeg-js';
import { PNG } from 'pngjs';

import type { RgbaImage, Sketch } from '../lib/geometry/types';
import type { PlotterSettings } from '../lib/plot';
import { photoToSketch } from '../lib/sources/photo';

// The image artist: the best drawings. An image model paints a children's colouring page of
// the subject, and the app's own line-art tracer (lib/sources/photo, the same one that traces
// photos and cartoons in the app) turns its black outlines into pen strokes. Image models draw
// far better than language models writing coordinates. Optional: without an image key, the
// SVG artist (artist.ts) designs the drawing instead.

export type ImageArtistConfig = {
  /** An OpenAI-compatible image endpoint (…/v1/images/generations). */
  url: string;
  apiKey: string;
  model: string;
  size: string;
  /** The request to the image model; {subject} is replaced with what to draw. */
  prompt: string;
};

export const DEFAULT_IMAGE_PROMPT =
  'A simple black and white colouring page for young children: {subject}. Cute cartoon style, ' +
  'thick clean black outlines on a plain white background, one subject centred and filling ' +
  'the page, large simple shapes, no shading, no grey, no hatching, no text, no border.';

/** Traced drawings with fewer strokes than this didn't come out as a line drawing. */
const MIN_STROKES = 4;
/** …and more than this would take too long to draw (or the image was shaded, not outlined). */
const MAX_STROKES = 900;

export class ImageArtist {
  constructor(private config: ImageArtistConfig) {}

  async draw(
    subject: string,
    settings: PlotterSettings
  ): Promise<{ sketch: Sketch } | { error: string }> {
    let image: RgbaImage;
    try {
      image = await this.paint(subject);
    } catch (e) {
      return { error: `The picture couldn't be made: ${e instanceof Error ? e.message : e}` };
    }
    const { sketch } = photoToSketch(image, {
      detail: 'medium',
      removeBackground: false,
      settings,
      trace: 'lines',
    });
    if (sketch.strokes.length < MIN_STROKES) return { error: 'The picture came out almost empty.' };
    if (sketch.strokes.length > MAX_STROKES) return { error: 'The picture came out too detailed.' };
    return { sketch };
  }

  private async paint(subject: string): Promise<RgbaImage> {
    const { url, apiKey, model, size, prompt } = this.config;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(imageRequest(this.config, prompt.replace('{subject}', subject))),
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { data?: { b64_json?: string; url?: string }[] };
    const first = body.data?.[0];
    let bytes: Uint8Array;
    if (first?.b64_json) bytes = Uint8Array.from(Buffer.from(first.b64_json, 'base64'));
    else if (first?.url) {
      const img = await fetch(first.url);
      if (!img.ok) throw new Error(`image download ${img.status}`);
      bytes = new Uint8Array(await img.arrayBuffer());
    } else throw new Error('no image in the reply');
    return decodeImage(bytes);
  }
}

/**
 * The request body. OpenAI takes `size` and `quality` ("low" is plenty for outlines, and the
 * cheapest); other OpenAI-style hosts (e.g. Together AI's FLUX) take `width` and `height`.
 */
export function imageRequest(config: ImageArtistConfig, prompt: string) {
  const [width, height] = config.size.split('x').map(Number);
  const base = { model: config.model, prompt, n: 1 };
  return new URL(config.url).hostname === 'api.openai.com'
    ? { ...base, size: config.size, quality: 'low' }
    : { ...base, width, height, response_format: 'b64_json' };
}

/** PNG or JPEG → RGBA pixels. */
export function decodeImage(bytes: Uint8Array): RgbaImage {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    const png = PNG.sync.read(Buffer.from(bytes));
    return { data: new Uint8Array(png.data), width: png.width, height: png.height };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const jpeg = decodeJpeg(bytes, { useTArray: true, formatAsRGBA: true });
    return { data: new Uint8Array(jpeg.data), width: jpeg.width, height: jpeg.height };
  }
  throw new Error('the image is not PNG or JPEG (ask the provider for PNG)');
}
