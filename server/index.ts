import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';

import { DEFAULT_PLOTTER_SETTINGS, penUpLine, type PlotterSettings } from '../lib/plot';
import { Drawer } from './drawer';
import { readWav, level } from './audio';
import { Brain, type Thinker, type TurnResult } from './brain';
import { loadConfig, type ServerConfig } from './config';
import { Artist } from './artist';
import { claudeChat } from './claude-chat';
import { ImageArtist } from './image-artist';
import { DrawingLibrary } from './library';
import { ChatError, checkModel, OpenBrain, openAiChat } from './open-brain';
import { synthesize, transcribe } from './speech';
import * as store from './store';
import { afterWakeWord } from './wake';

// RoboSketch voice server. The robot records what it hears, POSTs it here, and gets back what
// to say (a WAV to play) and what to draw (G-code to stream). See server/README.md.

/** Longest recording accepted: 60 s of 16 kHz 16-bit mono. */
const MAX_AUDIO_BYTES = 2 * 1024 * 1024 + 44;
/** Quieter than this (RMS, 0..1) is silence or noise: nothing is sent for transcription. */
const SILENCE_LEVEL = 0.004;
/** Said alone, these stop the robot at once, without waiting for the model. */
const STOP_WORDS = /^(stop|halt|freeze|cancel|stop drawing|stop it)[.!]*$/i;

export type TurnResponse = {
  heard: string;
  reply: string;
  /** URL of the reply as a 16 kHz mono WAV, or null if there is nothing to say or TTS failed. */
  speech: string | null;
  /** A drawing to start, or null. */
  draw: { title: string; gcode: string; lines: number } | null;
  /** Stop the drawing in progress and lift the pen. */
  stop: boolean;
  /** The G-code line that lifts the pen, for stopping (the plotter settings decide it). */
  penUp: string;
  /** Not addressed to the robot (no wake word): nothing to do, keep listening. */
  ignored: boolean;
};

/** Said alone after the wake word ("RoboSketch?"): the robot answers and listens. */
const WAKE_REPLY = 'Yes?';

/** The drawing designer the settings describe (line artist, plus the image artist if set up). */
export function drawerFromConfig(
  config: ServerConfig,
  settings: PlotterSettings,
  /** Scripts can wait out a rate limit; a child talking to the robot can't. */
  maxWaitSeconds = 8
) {
  const library = config.library === 'off' ? undefined : DrawingLibrary.load();
  return new Drawer({
    artist: new Artist(
      // A Claude model draws through Anthropic's API; anything else through the open-model API.
      config.artist.model.startsWith('claude-')
        ? claudeChat(new Anthropic())
        : openAiChat({ ...config.artist, maxWaitSeconds }),
      config.artist.model,
      config.artist.style,
      library
    ),
    imageArtist: config.image ? new ImageArtist(config.image) : undefined,
    settings,
    library,
    direct: config.library === 'all' ? 'all' : config.library === 'own' ? 'own' : 'none',
  });
}

/** `drawer` serves POST /v1/draw (words in, G-code out); without it that route is off. */
export function createApp(config: ServerConfig, brain: Thinker, drawer?: Drawer) {
  /** Until when each robot is in a conversation and needs no wake word (follow-up mode). */
  const awakeUntil = new Map<string, number>();

  /** `needsWakeWord`: spoken turns do; typed test turns don't. */
  async function answer(
    robotId: string,
    heard: string,
    needsWakeWord: boolean
  ): Promise<TurnResponse> {
    let result: TurnResult | undefined;
    let request = heard.trim();
    // "Stop" always works, with or without the wake word: stopping is never the wrong thing.
    const awake = (awakeUntil.get(robotId) ?? 0) > Date.now();
    if (request && needsWakeWord && config.wakeWord && !awake && !STOP_WORDS.test(request)) {
      const rest = afterWakeWord(request, config.wakeWord);
      if (rest === null) return ignored(heard);
      request = rest;
      if (!request) result = { reply: WAKE_REPLY, actions: [] };
    }
    if (!result) {
      if (!request) result = { reply: '', actions: [] };
      else if (STOP_WORDS.test(request))
        result = { reply: 'Stopping.', actions: [{ type: 'stop' }] };
      else result = await brain.turn(robotId, request);
    }
    if (result.reply) awakeUntil.set(robotId, Date.now() + config.followUpMs);

    const draw = [...result.actions].reverse().find((a) => a.type === 'draw');
    let speech: string | null = null;
    if (result.reply) {
      try {
        speech = `/v1/files/${store.put(await synthesize(result.reply, config.tts), 'audio/wav')}`;
      } catch (e) {
        console.error(e instanceof Error ? e.message : e);
      }
    }
    return {
      heard,
      reply: result.reply,
      speech,
      draw:
        draw && draw.type === 'draw'
          ? {
              title: draw.title,
              gcode: `/v1/files/${store.put(draw.gcode, 'text/plain')}`,
              lines: draw.gcode.split('\n').length,
            }
          : null,
      stop: result.actions.some((a) => a.type === 'stop'),
      penUp: penUpLine(DEFAULT_PLOTTER_SETTINGS),
      ignored: false,
    };
  }

  function ignored(heard: string): TurnResponse {
    return {
      heard,
      reply: '',
      speech: null,
      draw: null,
      stop: false,
      penUp: penUpLine(DEFAULT_PLOTTER_SETTINGS),
      ignored: true,
    };
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://robot');
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
    // The virtual robot: a page that is the robot, with this computer's mic and speakers. It
    // holds no secrets (it asks for the token), so it is served without one.
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/robot')) {
      const page = readFileSync(join(__dirname, 'simulator.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page);
    }
    if (req.headers.authorization !== `Bearer ${config.robotToken}`) {
      return send(res, 401, { error: 'Wrong or missing robot token.' });
    }
    const robotId = String(req.headers['x-robot-id'] ?? 'robot');

    if (req.method === 'GET' && url.pathname.startsWith('/v1/files/')) {
      const file = store.get(url.pathname.slice('/v1/files/'.length));
      if (!file) return send(res, 404, { error: 'Expired or unknown file.' });
      res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length });
      return res.end(file.body);
    }
    if (req.method === 'POST' && url.pathname === '/v1/turn') {
      const wav = await readBody(req, MAX_AUDIO_BYTES);
      if (!wav) return send(res, 413, { error: 'Recording too long.' });
      let heard = '';
      try {
        if (level(readWav(wav).samples) >= SILENCE_LEVEL) heard = await transcribe(wav, config.stt);
      } catch (e) {
        return send(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return send(res, 200, await answer(robotId, heard, true));
    }
    if (req.method === 'POST' && url.pathname === '/v1/text') {
      // The same as a spoken turn, typed: for testing without a microphone.
      const body = await readBody(req, 64 * 1024);
      const text = body ? String(JSON.parse(new TextDecoder().decode(body)).text ?? '') : '';
      return send(res, 200, await answer(robotId, text.trim(), false));
    }
    if (req.method === 'POST' && url.pathname === '/v1/draw') {
      // Words in, G-code out: for plotting scripts. {"subject": "an astronaut"}
      if (!drawer) return send(res, 501, { error: 'Drawing is not set up on this server.' });
      const body = await readBody(req, 16 * 1024);
      const subject = body
        ? String(JSON.parse(new TextDecoder().decode(body)).subject ?? '').trim()
        : '';
      if (!subject || subject.length > 200) {
        return send(res, 400, {
          error: 'Send {"subject": "what to draw"} (under 200 characters).',
        });
      }
      const result = await drawer.gcode(subject);
      if (!result.action || result.action.type !== 'draw') {
        return send(res, 422, { error: result.summary });
      }
      const gcode = Buffer.from(result.action.gcode);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': gcode.length,
        'X-Drawing-Title': encodeURIComponent(result.action.title),
        'X-Strokes': String(result.action.strokes),
      });
      return res.end(gcode);
    }
    send(res, 404, { error: 'Not found.' });
  }

  return createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) send(res, 502, { error: describeError(e) });
    });
  });
}

function describeError(e: unknown) {
  if (e instanceof Anthropic.RateLimitError) return 'The AI is busy, try again in a moment.';
  if (e instanceof Anthropic.APIConnectionError) return 'Could not reach the AI.';
  if (e instanceof Anthropic.APIError) return `AI error ${e.status}.`;
  if (e instanceof ChatError)
    return e.status === 429 ? 'The AI is busy, try again in a moment.' : e.message;
  return e instanceof Error ? e.message : String(e);
}

function send(res: ServerResponse, status: number, body: unknown) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

/** The request body, or null if it is bigger than `limit`. */
function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) tooBig = true;
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(tooBig ? null : new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

if (require.main === module) {
  const config = loadConfig();
  const settings = DEFAULT_PLOTTER_SETTINGS;
  const drawer = drawerFromConfig(config, settings);
  const brain =
    config.brain === 'claude'
      ? new Brain(new Anthropic(), {
          model: config.claudeModel,
          effort: config.claudeEffort,
          settings,
        })
      : new OpenBrain(openAiChat(config.llm), {
          model: config.llm.model,
          settings,
          drawer,
        });
  const model =
    config.brain === 'claude'
      ? config.claudeModel
      : config.artist.model === config.llm.model
        ? config.llm.model
        : `${config.llm.model}, artist ${config.artist.model}`;
  createApp(config, brain, drawer).listen(config.port, () => {
    const voice = config.tts.engine === 'say' ? `Mac voice ${config.tts.voice}` : config.tts.model;
    console.log(`RoboSketch voice server on port ${config.port} (${model}, ${voice})`);
    console.log(
      config.image
        ? `New drawings: painted by ${config.image.model}, then traced`
        : 'New drawings: designed by the line artist (set IMAGE_API_KEY for better ones)'
    );
    console.log(`Virtual robot: http://localhost:${config.port}/robot`);
    if (config.brain === 'open')
      for (const [what, llm] of [
        ['LLM_MODEL', config.llm],
        ['ARTIST_MODEL', config.artist],
      ] as const) {
        if (what === 'ARTIST_MODEL' && llm.model === config.llm.model) continue;
        if (llm.model.startsWith('claude-')) continue;
        void checkModel(llm).then((warning) => warning && console.warn(`\n${what}: ${warning}\n`));
      }
  });
}
