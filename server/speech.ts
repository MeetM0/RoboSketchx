import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { readWav, resample, ROBOT_SAMPLE_RATE, writeWav } from './audio';
import type { ServerConfig } from './config';

/** Speech to text through an OpenAI-compatible transcription endpoint (Groq Whisper by default). */
export async function transcribe(wav: Uint8Array, config: ServerConfig['stt']): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([Uint8Array.from(wav)], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', config.model);
  form.append('response_format', 'json');
  if (config.language) form.append('language', config.language);
  // A few example sentences teach Whisper the robot's name and the kind of thing kids say.
  if (config.prompt) form.append('prompt', config.prompt);
  form.append('temperature', '0');
  const response = await fetch(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.apiKey}` },
    body: form,
  });
  if (!response.ok) {
    throw new Error(`Speech to text failed: ${response.status} ${await response.text()}`);
  }
  const { text } = (await response.json()) as { text?: string };
  return (text ?? '').trim();
}

/** Text to speech, as a 16 kHz mono WAV. */
export async function synthesize(text: string, config: ServerConfig['tts']): Promise<Uint8Array> {
  return config.engine === 'say' ? macSay(text, config.voice) : speechApi(text, config);
}

/** The voice built into macOS (`say`): free and offline. `say -v '?'` lists the voices. */
async function macSay(text: string, voice: string): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), 'robosketch-say-'));
  try {
    const input = join(dir, 'reply.txt');
    const output = join(dir, 'reply.wav');
    // Text from a file, not the command line, so nothing in it is read as an option.
    await writeFile(input, text);
    await promisify(execFile)('say', [
      '-v',
      voice,
      '-f',
      input,
      '-o',
      output,
      '--file-format=WAVE',
      `--data-format=LEI16@${ROBOT_SAMPLE_RATE}`,
    ]);
    return writeWav(resample(readWav(await readFile(output)), ROBOT_SAMPLE_RATE));
  } catch (e) {
    throw new Error(`Text to speech (say) failed: ${e instanceof Error ? e.message : e}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** An OpenAI-compatible speech endpoint. */
async function speechApi(text: string, config: ServerConfig['tts']): Promise<Uint8Array> {
  const response = await fetch(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // A local voice server (such as Kokoro) needs no key.
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.model,
      voice: config.voice,
      input: text,
      response_format: 'wav',
    }),
  });
  if (!response.ok) {
    throw new Error(`Text to speech failed: ${response.status} ${await response.text()}`);
  }
  const wav = new Uint8Array(await response.arrayBuffer());
  return writeWav(resample(readWav(wav), ROBOT_SAMPLE_RATE));
}
