import { readWav, resample, ROBOT_SAMPLE_RATE, writeWav } from './audio';
import type { ServerConfig } from './config';

/** Speech to text through an OpenAI-compatible transcription endpoint (Groq Whisper by default). */
export async function transcribe(wav: Uint8Array, config: ServerConfig['stt']): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([Uint8Array.from(wav)], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', config.model);
  form.append('response_format', 'json');
  if (config.language) form.append('language', config.language);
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

/** Text to speech through an OpenAI-compatible speech endpoint, as a 16 kHz mono WAV. */
export async function synthesize(text: string, config: ServerConfig['tts']): Promise<Uint8Array> {
  const response = await fetch(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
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
