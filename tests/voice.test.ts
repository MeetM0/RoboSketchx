import type Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { DEFAULT_PLOTTER_SETTINGS } from '../lib/plot';
import { runAction } from '../server/actions';
import { level, readWav, resample, writeWav } from '../server/audio';
import { Brain, type MessagesClient } from '../server/brain';
import { calculate, formatNumber } from '../server/calculate';
import { afterWakeWord } from '../server/wake';
import { Artist, checkDrawing, parseDrawing } from '../server/artist';
import { Drawer } from '../server/drawer';
import { claudeChat } from '../server/claude-chat';
import { layeredSketch } from '../server/layers';
import { sketchFromPaths } from '../server/actions';
import { decodeImage, ImageArtist } from '../server/image-artist';
import { heardText } from '../server/speech';
import { PNG } from 'pngjs';
import {
  ChatError,
  forSpeech,
  OpenBrain,
  openAiChat,
  retryAfterFromMessage,
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
} from '../server/open-brain';
import type { ServerConfig } from '../server/config';
import { createApp, type TurnResponse } from '../server/index';

const settings = DEFAULT_PLOTTER_SETTINGS;

function tone(rate: number, seconds: number, amplitude = 0.3) {
  const samples = new Int16Array(Math.round(rate * seconds));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * 440 * i) / rate));
  }
  return { sampleRate: rate, samples };
}

/** A fake Claude that replays scripted responses and records the requests it got. */
function fakeClient(responses: Partial<Anthropic.Beta.BetaMessage>[]) {
  const requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    beta: {
      messages: {
        create: async (body) => {
          requests.push(structuredClone(body));
          const next = responses.shift();
          if (!next) throw new Error('No more scripted responses.');
          return { stop_reason: 'end_turn', content: [], ...next } as Anthropic.Beta.BetaMessage;
        },
      },
    },
  };
  return { client, requests };
}

const text = (t: string) =>
  ({ type: 'text', text: t, citations: null }) as Anthropic.Beta.BetaTextBlock;
const toolUse = (id: string, name: string, input: unknown) =>
  ({ type: 'tool_use', id, name, input }) as Anthropic.Beta.BetaToolUseBlock;

test('voice: WAV round-trips, resamples to 16 kHz and measures loudness', () => {
  const pcm = resample(readWav(writeWav(tone(24000, 0.5))), 16000);
  assert.equal(pcm.sampleRate, 16000);
  assert.equal(pcm.samples.length, 8000);
  assert.ok(Math.abs(level(pcm.samples) - 0.3 / Math.SQRT2) < 0.02, 'loudness kept');
  assert.equal(level(new Int16Array(100)), 0);
});

test('voice: drawing actions make G-code that passes the safety check', () => {
  const picture = runAction('draw_picture', { picture: 'cat' }, settings);
  assert.equal(picture.isError, false);
  assert.ok(picture.action?.type === 'draw' && picture.action.gcode.includes('G1'));

  const sketch = runAction(
    'draw_sketch',
    { title: 'a kite', paths: ['M50 5 L80 40 L50 90 L20 40 Z', 'M50 90 Q60 95 55 99'] },
    settings
  );
  assert.equal(sketch.isError, false, sketch.summary);

  const words = runAction('write_text', { text: 'Hello!', font: 'cursive' }, settings);
  assert.equal(words.isError, false, words.summary);

  assert.deepEqual(runAction('stop_drawing', {}, settings).action, { type: 'stop' });
  assert.equal(
    runAction('draw_sketch', { title: 'x', paths: ['nonsense'] }, settings).isError,
    true
  );
  assert.equal(runAction('draw_picture', { picture: 'unicorn' }, settings).isError, true);
});

test('voice: a turn speaks the reply, queues the drawing, and sends its result next turn', async () => {
  const { client, requests } = fakeClient([
    {
      stop_reason: 'tool_use',
      content: [text('Sure, drawing a cat!'), toolUse('t1', 'draw_picture', { picture: 'cat' })],
    },
    { content: [text('It is a happy cat.')] },
  ]);
  const brain = new Brain(client, { model: 'claude-opus-5-5', effort: 'low', settings });
  const first = await brain.turn('r1', 'draw a cat');
  assert.equal(first.reply, 'Sure, drawing a cat!');
  assert.equal(first.actions[0]?.type, 'draw');
  assert.equal(requests.length, 1, 'one model call');

  await brain.turn('r1', 'is it happy?');
  const lastUser = requests[1].messages.at(-1)!;
  assert.ok(Array.isArray(lastUser.content));
  assert.equal(lastUser.content[0].type, 'tool_result', 'the action result comes first');
  assert.equal(lastUser.content[1].type, 'text');
  assert.equal(requests[1].fallbacks, 'default');
});

test('voice: a failed action is retried once; a refusal gets a polite fallback', async () => {
  const { client, requests } = fakeClient([
    {
      stop_reason: 'tool_use',
      content: [toolUse('t1', 'draw_sketch', { title: 'x', paths: ['bad'] })],
    },
    {
      stop_reason: 'tool_use',
      content: [
        text('Here is a star.'),
        toolUse('t2', 'draw_sketch', {
          title: 'a star',
          paths: ['M50 5 L61 39 L97 39 L68 61 L79 95 L50 74 L21 95 L32 61 L3 39 L39 39 Z'],
        }),
      ],
    },
    { stop_reason: 'refusal', content: [] },
    { content: [text('Hello again.')] },
  ]);
  const brain = new Brain(client, { model: 'claude-haiku-5-5', effort: 'low', settings });
  const retried = await brain.turn('r2', 'draw a star');
  assert.equal(requests.length, 2);
  assert.equal(retried.actions.length, 1);
  assert.equal(retried.reply, 'Here is a star.');
  assert.equal(requests[0].fallbacks, undefined, 'no fallbacks on models without them');

  const refused = await brain.turn('r2', 'something not allowed');
  assert.match(refused.reply, /Sorry/);
  assert.deepEqual(refused.actions, []);

  // The refused turn is undone: the next request still answers the star drawing first.
  await brain.turn('r2', 'hello');
  const last = requests[3].messages;
  assert.equal(last.length, 5, 'user, assistant, user (retry), assistant, user');
  const lastUser = last.at(-1)!;
  assert.ok(Array.isArray(lastUser.content));
  assert.equal(lastUser.content[0].type, 'tool_result');
});

test('voice: the server answers typed and spoken turns and serves the files', async () => {
  const { client } = fakeClient([
    {
      stop_reason: 'tool_use',
      content: [text('Writing hi.'), toolUse('t1', 'write_text', { text: 'Hi', font: 'print' })],
    },
  ]);
  const config: ServerConfig = {
    port: 0,
    robotToken: 'secret',
    wakeWord: 'RoboSketch',
    followUpMs: 20000,
    brain: 'claude',
    llm: { url: 'https://llm.test/chat', apiKey: '', model: 'small' },
    artist: { url: 'https://llm.test/chat', apiKey: '', model: 'small' },
    image: null,
    claudeModel: 'claude-opus-5-5',
    claudeEffort: 'low',
    stt: { url: 'https://stt.test/transcribe', apiKey: 'k', model: 'm' },
    tts: { engine: 'api', url: 'https://tts.test/speech', apiKey: 'k', model: 'm', voice: 'v' },
  };
  let heardNext = 'stop';
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://stt.test')) return Response.json({ text: heardNext });
    if (url.startsWith('https://tts.test'))
      return new Response(Uint8Array.from(writeWav(tone(24000, 0.2))));
    return realFetch(input, init);
  }) as typeof fetch;
  const server = createApp(
    config,
    new Brain(client, { model: 'claude-opus-5-5', effort: 'low', settings })
  );
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { Authorization: 'Bearer secret', 'X-Robot-Id': 'r3' };
  try {
    assert.equal((await realFetch(`${base}/v1/text`, { method: 'POST', body: '{}' })).status, 401);
    const page = await realFetch(`${base}/robot`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Virtual RoboSketch/);

    const typed = (await (
      await realFetch(`${base}/v1/text`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ text: 'write hi' }),
      })
    ).json()) as TurnResponse;
    assert.equal(typed.reply, 'Writing hi.');
    assert.ok(typed.draw && typed.speech);
    const gcode = await (await realFetch(base + typed.draw.gcode, { headers: auth })).text();
    assert.match(gcode, /^; RoboSketch/);
    const speech = new Uint8Array(
      await (await realFetch(base + typed.speech, { headers: auth })).arrayBuffer()
    );
    assert.equal(readWav(speech).sampleRate, 16000);

    const spoken = (await (
      await realFetch(`${base}/v1/turn`, {
        method: 'POST',
        headers: auth,
        body: Uint8Array.from(writeWav(tone(16000, 0.5))),
      })
    ).json()) as TurnResponse;
    assert.equal(spoken.heard, 'stop');
    assert.equal(spoken.stop, true, '"stop" stops without asking the model');

    const say = async (words: string) => {
      heardNext = words;
      const res = await realFetch(`${base}/v1/turn`, {
        method: 'POST',
        headers: { ...auth, 'X-Robot-Id': 'r4' },
        body: Uint8Array.from(writeWav(tone(16000, 0.5))),
      });
      return (await res.json()) as TurnResponse;
    };
    assert.equal((await say('what a nice day')).ignored, true, 'not addressed to the robot');
    const woken = await say('Hey Robo Sketch!');
    assert.equal(woken.reply, 'Yes?');
    assert.equal(woken.ignored, false);
    const followUp = await say('stop it');
    assert.equal(followUp.stop, true);

    const silent = (await (
      await realFetch(`${base}/v1/turn`, {
        method: 'POST',
        headers: auth,
        body: Uint8Array.from(writeWav({ sampleRate: 16000, samples: new Int16Array(8000) })),
      })
    ).json()) as TurnResponse;
    assert.equal(silent.heard, '');
    assert.equal(silent.speech, null);
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
});

test('voice: the wake word is found however speech-to-text spells it', () => {
  assert.equal(afterWakeWord('RoboSketch, draw a cat', 'RoboSketch'), 'draw a cat');
  assert.equal(
    afterWakeWord('Hey robot sketch what is 7 times 8?', 'RoboSketch'),
    'what is 7 times 8?'
  );
  assert.equal(afterWakeWord('Roboscetch!', 'RoboSketch'), '');
  assert.equal(afterWakeWord('what is 7 times 8', 'RoboSketch'), null);
  assert.equal(afterWakeWord('the robot is sketching', 'RoboSketch'), null);
});

test("voice: the calculator does kids' sums exactly and runs nothing else", () => {
  const say = (e: string) => formatNumber(calculate(e));
  assert.equal(say('7 × 8'), '56');
  assert.equal(say('20 ÷ 4'), '5');
  assert.equal(say('12 * (3 + 4)'), '84');
  assert.equal(say('0.1 + 0.2'), '0.3');
  assert.equal(say('2^10'), '1024');
  assert.equal(say('-3^2'), '-9');
  assert.equal(say('sqrt(81) + 1,000'), '1009');
  assert.throws(() => calculate('1 / 0'), /divide by zero/);
  assert.throws(() => calculate('process.exit()'), /can't read/);
  assert.throws(() => calculate('2 +'), /can't read/);
});

test('voice: speech text loses markdown and emoji', () => {
  assert.equal(forSpeech('**Great job!** 🎉 7 x 8 is 56.'), 'Great job! 7 x 8 is 56.');
  assert.equal(forSpeech('<think>7 times 8...</think>It is 56!'), 'It is 56!');
});

/** A fake OpenAI-compatible chat API that replays scripted replies. */
function fakeChat(replies: (ChatResponse['choices'][number]['message'] | Error)[]) {
  const requests: ChatRequest[] = [];
  const chat: ChatClient = async (request) => {
    requests.push(structuredClone(request));
    const next = replies.shift();
    if (!next) throw new Error('No more scripted replies.');
    if (next instanceof Error) throw next;
    return { choices: [{ message: next }] };
  };
  return { chat, requests };
}
const call = (id: string, name: string, args: unknown) => ({
  id,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) },
});

test('voice: the open model asks the calculator and says the answer in the same turn', async () => {
  const { chat, requests } = fakeChat([
    { content: null, tool_calls: [call('c1', 'calculate', { expression: '7 * 8' })] },
    { content: 'Seven times eight is 56. Great question!' },
  ]);
  const brain = new OpenBrain(chat, { model: 'small', settings });
  const result = await brain.turn('k1', 'what is seven times eight');
  assert.equal(result.reply, 'Seven times eight is 56. Great question!');
  assert.equal(requests.length, 2);
  const toolMessage = requests[1].messages.at(-1)!;
  assert.deepEqual(toolMessage, { role: 'tool', tool_call_id: 'c1', content: '7 * 8 = 56' });
  assert.equal(requests[0].messages[0].role, 'system');
  assert.ok(requests[0].tools?.some((t) => t.function.name === 'calculate'));
});

test('voice: the open model draws in one call; a bad tool call falls back to words', async () => {
  const { chat, requests } = fakeChat([
    { content: 'Here comes a cat!', tool_calls: [call('d1', 'draw_picture', { picture: 'cat' })] },
    new ChatError(400, 'tool_use_failed'),
    { content: 'I like rockets too.' },
  ]);
  const brain = new OpenBrain(chat, { model: 'small', settings });
  const drew = await brain.turn('k2', 'draw a cat');
  assert.equal(drew.reply, 'Here comes a cat!');
  assert.equal(drew.actions[0]?.type, 'draw');
  assert.equal(requests.length, 1, 'a drawing needs no second call');

  const words = await brain.turn('k2', 'I like rockets');
  assert.equal(words.reply, 'I like rockets too.');
  assert.equal(requests[2].tools, undefined, 'retried without tools');
  // History: user, assistant (tool call), tool result, user, assistant.
  assert.deepEqual(
    requests[2].messages.slice(1).map((m) => m.role),
    ['user', 'assistant', 'tool', 'user']
  );
});

const STAR = 'M50 5 L61 39 L97 39 L68 61 L79 95 L50 74 L21 95 L32 61 L3 39 L39 39 Z';
const GOOD_DRAWING = {
  title: 'a star with a face',
  paths: [
    STAR,
    'M42 50 A2 2 0 1 0 42 54 A2 2 0 1 0 42 50 Z',
    'M58 50 A2 2 0 1 0 58 54 A2 2 0 1 0 58 50 Z',
    'M43 62 Q50 68 57 62',
    'M30 20 L25 12',
    'M70 20 L75 12',
  ],
};

test('voice: the artist checks a drawing and asks again when it is poor', async () => {
  const tiny = ['M1 1 L2 2', 'M3 3 L4 4', 'M5 5 L6 6', 'M7 7 L8 8', 'M9 9 L10 10', 'M2 9 L3 9'];
  assert.match(checkDrawing(tiny), /too small/);
  assert.match(checkDrawing(['M10 10 L90 90']), /too few/);
  assert.equal(checkDrawing(GOOD_DRAWING.paths), '');
  assert.deepEqual(
    parseDrawing('Sure!\n```json\n' + JSON.stringify(GOOD_DRAWING) + '\n```'),
    GOOD_DRAWING
  );

  const { chat, requests } = fakeChat([
    { content: JSON.stringify({ title: 'tiny', paths: tiny }) },
    { content: JSON.stringify(GOOD_DRAWING) },
  ]);
  const drawing = await new Artist(chat, 'artist-model').draw('a star with a face');
  assert.deepEqual(drawing, GOOD_DRAWING);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].model, 'artist-model');
  assert.match(String(requests[1].messages.at(-1)!.content), /too small/, 'told what was wrong');
  assert.ok(requests[0].messages.length > 4, 'gallery pictures shown as examples');
});

test('voice: the artist turns named shapes into pen paths', () => {
  const reply = JSON.stringify({
    title: 'a face',
    plan: 'A round head with eyes and a smile.',
    shapes: [
      { part: 'head', type: 'circle', cx: 50, cy: 50, r: 40 },
      { part: 'ear', type: 'ellipse', cx: 12, cy: 50, rx: 4, ry: 8 },
      { part: 'hat', type: 'rect', x: 30, y: 2, w: 40, h: 10, r: 2 },
      { part: 'nose', type: 'line', x1: 50, y1: 45, x2: 50, y2: 55 },
      {
        part: 'mouth',
        type: 'polyline',
        points: [
          [35, 65],
          [50, 72],
          [65, 65],
        ],
      },
      { part: 'smile', type: 'path', d: 'M35 70 Q50 80 65 70' },
      { part: 'nonsense', type: 'spiral' },
    ],
  });
  const drawing = parseDrawing(reply)!;
  assert.equal(drawing.paths.length, 6, 'unknown shapes are skipped');
  assert.equal(checkDrawing(drawing.paths), '');
});

test('voice: the kids brain sends new drawings to the artist', async () => {
  const brainChat = fakeChat([
    {
      content: 'Ooh, a star!',
      tool_calls: [call('n1', 'draw_new', { subject: 'a star with a face' })],
    },
  ]);
  const artistChat = fakeChat([{ content: JSON.stringify(GOOD_DRAWING) }]);
  const brain = new OpenBrain(brainChat.chat, {
    model: 'small',
    settings,
    drawer: new Drawer({ artist: new Artist(artistChat.chat, 'big'), settings }),
  });
  const result = await brain.turn('k3', 'draw a star with a face');
  assert.equal(result.reply, 'Ooh, a star!');
  assert.equal(result.actions[0]?.type, 'draw');
  assert.ok(brainChat.requests[0].tools?.some((t) => t.function.name === 'draw_new'));
  assert.ok(!brainChat.requests[0].tools?.some((t) => t.function.name === 'draw_sketch'));
});

test('voice: invented words from noise are dropped', () => {
  assert.equal(heardText({ text: 'Stop. Stop. Stop. Stop.' }), '');
  assert.equal(heardText({ text: 'Sop. Sop. Sop. Sop. Sop.' }), '');
  assert.equal(heardText({ text: 'RoboSketch, draw a cat.' }), 'RoboSketch, draw a cat.');
  assert.equal(
    heardText({
      text: 'x',
      segments: [
        { text: ' RoboSketch, draw a dog.', no_speech_prob: 0.05, avg_logprob: -0.2 },
        { text: ' Thank you.', no_speech_prob: 0.9, avg_logprob: -0.3 },
      ],
    }),
    'RoboSketch, draw a dog.'
  );
});

/** A colouring page as an image model would paint it: black outlines on white. */
function colouringPage(): Uint8Array {
  const size = 400;
  const data = Buffer.alloc(size * size * 4, 255);
  const ink = (x: number, y: number) => data.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - 200, y - 200);
      const eye = Math.min(Math.hypot(x - 160, y - 170), Math.hypot(x - 240, y - 170));
      if (Math.abs(d - 150) < 4 || Math.abs(eye - 18) < 3) ink(x, y);
      if (Math.abs(y - 260) < 3 && x > 150 && x < 250) ink(x, y);
      if ((Math.abs(x - 40) < 3 || Math.abs(x - 360) < 3) && y > 330 && y < 390) ink(x, y);
    }
  }
  return Uint8Array.from(PNG.sync.write({ width: size, height: size, data }));
}

test('voice: the image artist traces a painted colouring page into pen strokes', async () => {
  const png = colouringPage();
  assert.equal(decodeImage(png).width, 400);
  const realFetch = globalThis.fetch;
  let asked = '';
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    asked = JSON.parse(String(init?.body)).prompt;
    return Response.json({ data: [{ b64_json: Buffer.from(png).toString('base64') }] });
  }) as typeof fetch;
  try {
    const artist = new ImageArtist({
      url: 'https://images.test/generate',
      apiKey: 'k',
      model: 'm',
      size: '1024x1024',
      prompt: 'colouring page of {subject}',
    });
    const result = await artist.draw('a happy face', settings);
    assert.equal(asked, 'colouring page of a happy face');
    assert.ok('sketch' in result, 'error' in result ? result.error : '');
    assert.ok(result.sketch.strokes.length >= 4);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('voice: POST /v1/draw turns words into G-code for a plotting script', async () => {
  const artistChat = fakeChat([{ content: JSON.stringify(GOOD_DRAWING) }]);
  const drawer = new Drawer({ artist: new Artist(artistChat.chat, 'big'), settings });
  const config = {
    port: 0,
    robotToken: 'secret',
    wakeWord: 'RoboSketch',
    followUpMs: 20000,
    brain: 'open',
    llm: { url: '', apiKey: '', model: '' },
    artist: { url: '', apiKey: '', model: '' },
    image: null,
    claudeModel: '',
    claudeEffort: 'low',
    stt: { url: '', apiKey: '', model: '' },
    tts: { engine: 'api', url: '', apiKey: '', model: '', voice: '' },
  } as const;
  const brain = { turn: async () => ({ reply: '', actions: [] }) };
  const server = createApp(config as never, brain, drawer);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${base}/v1/draw`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
      body: JSON.stringify({ subject: 'a star with a face' }),
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /^; RoboSketch[\s\S]*G1 Z0\.00/);
    assert.equal(res.headers.get('x-strokes'), '6');
  } finally {
    server.close();
  }
});

test('voice: parts in front hide the lines behind them', () => {
  // A body, then a head in front of it: the body's outline inside the head disappears.
  const body = 'M20 60 A30 25 0 1 0 80 60 A30 25 0 1 0 20 60 Z';
  const head = 'M35 30 A15 15 0 1 0 65 30 A15 15 0 1 0 35 30 Z';
  const ink = (sketch: { strokes: { x: number; y: number }[][] }) =>
    sketch.strokes.reduce(
      (sum, s) =>
        sum + s.slice(1).reduce((t, p, i) => t + Math.hypot(p.x - s[i].x, p.y - s[i].y), 0),
      0
    );
  const flat = sketchFromPaths([body, head])!;
  const layered = layeredSketch([body, head])!;
  assert.ok(ink(layered) < ink(flat) - 5, 'some of the body outline is hidden');
  assert.ok(ink(layered) > ink(flat) * 0.7, 'but only the part behind the head');
  // A frame listed last would hide everything: it's treated as background, hides nothing.
  const frame = 'M0 0 H100 V100 H0 Z';
  assert.equal(
    Math.round(ink(layeredSketch([body, head, frame])!)),
    Math.round(ink(layeredSketch([body, head])!) + 400)
  );
});

test('voice: a rate limit says how long to wait', () => {
  assert.equal(retryAfterFromMessage('Please try again in 30.735s. Need more tokens?'), 30.735);
  assert.equal(retryAfterFromMessage('Please try again in 1m2.5s.'), 62.5);
  assert.equal(retryAfterFromMessage('nothing here'), 0);
});

test('voice: Claude can be the artist through the Messages API', async () => {
  const requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    beta: {
      messages: {
        create: async (body) => {
          requests.push(structuredClone(body));
          return {
            stop_reason: 'end_turn',
            content: [
              { type: 'thinking', thinking: '', signature: 's' },
              text(JSON.stringify(GOOD_DRAWING)),
            ],
          } as unknown as Anthropic.Beta.BetaMessage;
        },
      },
    },
  };
  const drawing = await new Artist(claudeChat(client), 'claude-haiku-5-5').draw('a star');
  assert.deepEqual(drawing, GOOD_DRAWING);
  const sent = requests[0];
  assert.equal(sent.model, 'claude-haiku-5-5');
  assert.match(String(sent.system), /illustrator/);
  assert.equal(sent.messages[0].role, 'user');
  assert.equal(sent.fallbacks, undefined, 'Haiku has no server-side fallbacks');
  assert.ok(!('temperature' in sent), 'no sampling settings: current models reject them');
});

test('voice: a busy or rate-limited AI is retried once, and its error is reported', async () => {
  const realFetch = globalThis.fetch;
  const replies = [
    new Response('{"error":{"message":"high demand"}}', {
      status: 503,
      headers: { 'retry-after': '0.01' },
    }),
    Response.json({ choices: [{ message: { content: 'ok' } }] }),
    new Response('{"error":{"message":"Please try again in 30.5s."}}', { status: 429 }),
  ];
  globalThis.fetch = (async () => replies.shift()!) as typeof fetch;
  try {
    const chat = openAiChat({ url: 'https://llm.test/v1/chat/completions', apiKey: 'k' });
    const request = { model: 'm', messages: [], temperature: 0, max_tokens: 1 };
    assert.equal((await chat(request)).choices[0].message.content, 'ok', 'retried after 503');
    // 30 s is longer than the 8 s a voice turn may wait: the provider's message comes back.
    await assert.rejects(chat(request), /429: Please try again in 30\.5s/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
