/**
 * The robot records and plays 16 kHz, 16-bit, mono PCM. These helpers read and write that as
 * WAV and convert speech from the TTS service (any WAV) to it.
 */

export const ROBOT_SAMPLE_RATE = 16000;

export type Pcm = { sampleRate: number; samples: Int16Array };

/** Reads a PCM WAV file (8/16/24/32-bit integer, any channel count; channels are averaged). */
export function readWav(buffer: Uint8Array): Pcm {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const tag = (at: number) => String.fromCharCode(...buffer.subarray(at, at + 4));
  if (buffer.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE')
    throw new Error('Not a WAV file.');
  let format: { channels: number; sampleRate: number; bits: number } | null = null;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = tag(offset);
    // Streamed WAVs may put 0 or 0xFFFFFFFF as the data size: read to the end then.
    let size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'data' && (size === 0 || body + size > buffer.length)) size = buffer.length - body;
    if (id === 'fmt ') {
      const audioFormat = view.getUint16(body, true);
      if (audioFormat !== 1 && audioFormat !== 0xfffe)
        throw new Error('Only PCM WAV is supported.');
      format = {
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      if (!format) throw new Error('WAV data before its format.');
      const bytes = format.bits / 8;
      const frames = Math.floor(size / (bytes * format.channels));
      const samples = new Int16Array(frames);
      for (let f = 0; f < frames; f++) {
        let sum = 0;
        for (let c = 0; c < format.channels; c++) {
          const at = body + (f * format.channels + c) * bytes;
          let v: number;
          if (bytes === 1) v = (view.getUint8(at) - 128) / 128;
          else if (bytes === 2) v = view.getInt16(at, true) / 32768;
          else if (bytes === 3)
            v =
              (view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16)) /
              8388608;
          else v = view.getInt32(at, true) / 2147483648;
          sum += v;
        }
        samples[f] = Math.max(-32768, Math.min(32767, Math.round((sum / format.channels) * 32767)));
      }
      return { sampleRate: format.sampleRate, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV has no audio data.');
}

/** A 16-bit mono WAV file. */
export function writeWav({ sampleRate, samples }: Pcm): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  return out;
}

/** Linear-interpolation resampling, with a box filter first when shrinking (no aliasing hiss). */
export function resample({ sampleRate, samples }: Pcm, rate: number): Pcm {
  if (sampleRate === rate) return { sampleRate, samples };
  let source = samples;
  const ratio = sampleRate / rate;
  if (ratio > 1) {
    const r = Math.floor(ratio / 2);
    const smoothed = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      let sum = 0;
      let n = 0;
      for (let k = Math.max(0, i - r); k <= Math.min(samples.length - 1, i + r); k++) {
        sum += samples[k];
        n++;
      }
      smoothed[i] = Math.round(sum / n);
    }
    source = smoothed;
  }
  const length = Math.floor(samples.length / ratio);
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const at = i * ratio;
    const i0 = Math.floor(at);
    const i1 = Math.min(source.length - 1, i0 + 1);
    out[i] = Math.round(source[i0] + (source[i1] - source[i0]) * (at - i0));
  }
  return { sampleRate: rate, samples: out };
}

/** Root-mean-square level, 0..1: how loud a recording is. */
export function level(samples: Int16Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / samples.length) / 32768;
}
