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
import { Artist, checkDrawing, defaultStyle } from '../server/artist';
import { parseTransform, svgToLayers } from '../server/svg';
import { Drawer } from '../server/drawer';
import { claudeChat } from '../server/claude-chat';
import { layeredSketch } from '../server/layers';
import { sketchFromPaths } from '../server/actions';
import { decodeImage, ImageArtist } from '../server/image-artist';
import { heardText } from '../server/speech';
import { DrawingLibrary, stem } from '../server/library';
import { PNG } from 'pngjs';
import {
  ChatError,
  forSpeech,
  OpenBrain,
  openAiChat,
  forProvider,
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
    library: 'off',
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
/** A drawing as a model would reply: some words, then an SVG with groups and transforms. */
const GOOD_SVG = `Here you go!
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="white" stroke="black" stroke-width="1">
  <title>a star with a face</title>
  <path d="${STAR}"/>
  <g transform="translate(50 52)">
    <circle cx="-8" cy="0" r="2"/>
    <circle cx="8" cy="0" r="2"/>
    <path d="M-7 10 Q0 16 7 10" fill="none"/>
  </g>
  <line x1="30" y1="20" x2="25" y2="12"/>
  <line x1="70" y1="20" x2="75" y2="12"/>
  <text x="10" y="10">hi</text>
</svg>`;
const TINY_SVG = '<svg viewBox="0 0 100 100"><path d="M1 1 L2 2 M3 3 L4 4 M5 5 L6 6"/></svg>';

test('voice: the artist lets the model draw SVG, checks it, and asks again when poor', async () => {
  assert.match(checkDrawing(svgToLayers(TINY_SVG)!), /too small/);
  assert.match(
    checkDrawing(svgToLayers('<svg><line x1="10" y1="10" x2="90" y2="90"/></svg>')!),
    /too simple/
  );
  assert.equal(checkDrawing(svgToLayers(GOOD_SVG)!), '');

  const { chat, requests } = fakeChat([{ content: TINY_SVG }, { content: GOOD_SVG }]);
  const drawing = await new Artist(chat, 'artist-model').draw('a star with a face');
  assert.ok('sketch' in drawing, 'error' in drawing ? drawing.error : '');
  assert.equal(drawing.title, 'a star with a face', 'title from <title>');
  assert.equal(drawing.sketch.strokes.length, 6, 'star, 2 eyes, smile, 2 lines; text skipped');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].model, 'artist-model');
  assert.equal(requests[0].messages.length, 6, 'an open model gets guidance and two examples');
  assert.match(String(requests[0].messages[0].content), /How to draw well/);
  assert.match(String(requests[0].messages[2].content), /<svg/);

  const free = fakeChat([{ content: GOOD_SVG }]);
  await new Artist(free.chat, 'gemini-3.5-flash-lite').draw('a star');
  assert.equal(free.requests[0].messages.length, 2, 'a strong model gets just the template');
  assert.doesNotMatch(String(free.requests[0].messages[0].content), /How to draw well/);
  assert.equal(defaultStyle('claude-haiku-5-5'), 'free');
  assert.equal(defaultStyle('openai/gpt-oss-120b'), 'guided');
  assert.match(String(requests[1].messages.at(-1)!.content), /too small/, 'told what was wrong');
});

test('voice: any SVG the model writes becomes pen strokes in a 100 x 100 box', () => {
  const layers = svgToLayers(`<svg viewBox="0 0 200 200" fill="white" stroke="black">
    <defs><circle id="hidden" cx="5" cy="5" r="5"/></defs>
    <ellipse cx="100" cy="140" rx="60" ry="40"/>
    <g transform="translate(100 60) scale(2)" style="fill:none">
      <rect x="-10" y="-5" width="20" height="10" rx="2"/>
      <polyline points="-5,0 0,3 5,0"/>
    </g>
    <circle cx="100" cy="60" r="30" fill="#fff"/>
    <polygon points="90,20 100,0 110,20" fill="none" stroke="none"/>
  </svg>`)!;
  assert.equal(layers.length, 4, 'defs and invisible shapes skipped');
  assert.deepEqual(
    layers.map((l) => l.hides),
    [true, false, false, true],
    'filled closed shapes hide; fill="none" and lines do not'
  );
  const xs = layers[1].strokes[0].map((p) => p.x);
  assert.ok(
    Math.abs(Math.min(...xs) - 40) < 0.5 && Math.abs(Math.max(...xs) - 60) < 0.5,
    'transform and viewBox applied'
  );
  const r = parseTransform('rotate(90 10 10)');
  assert.deepEqual(
    r.map((v) => Math.round(v)),
    [0, 1, -1, 0, 20, 0]
  );
});

test('voice: the kids brain sends new drawings to the artist', async () => {
  const brainChat = fakeChat([
    {
      content: 'Ooh, a star!',
      tool_calls: [call('n1', 'draw_new', { subject: 'a star with a face' })],
    },
  ]);
  const artistChat = fakeChat([{ content: GOOD_SVG }]);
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
  const artistChat = fakeChat([{ content: GOOD_SVG }]);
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
            content: [{ type: 'thinking', thinking: '', signature: 's' }, text(GOOD_SVG)],
          } as unknown as Anthropic.Beta.BetaMessage;
        },
      },
    },
  };
  const drawing = await new Artist(claudeChat(client), 'claude-haiku-5-5').draw('a star');
  assert.ok('sketch' in drawing && drawing.sketch.strokes.length === 6);
  const sent = requests[0];
  assert.equal(sent.model, 'claude-haiku-5-5');
  assert.match(String(sent.system), /robot that holds one pen/);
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

test("voice: OpenAI's own API gets the settings its newer models accept", () => {
  const request = { model: 'm', messages: [], temperature: 0.6, max_tokens: 4000 };
  assert.deepEqual(forProvider('https://api.openai.com/v1/chat/completions', request), {
    model: 'm',
    messages: [],
    max_completion_tokens: 4000,
  });
  assert.equal(forProvider('https://api.groq.com/openai/v1/chat/completions', request), request);
  assert.equal(defaultStyle('gpt-5'), 'free');
  assert.equal(defaultStyle('openai/gpt-oss-120b'), 'guided');
});

test('voice: the drawing library finds drawings by what a child asks for', () => {
  const library = DrawingLibrary.load();
  assert.ok(library.size > 900, 'our own drawings plus OpenMoji');
  const names = (subject: string) => {
    const m = library.match(subject);
    return { exact: m.exact.map((e) => e.name), related: m.related.map((e) => e.name) };
  };
  assert.deepEqual(names('a cute dinosaur').exact, ['dinosaur', 'dinosaur'], 'our own come first');
  assert.deepEqual(names('Draw me a T-rex!').exact, ['t-rex']);
  assert.deepEqual(names('a car').exact, ['automobile'], "children's words");
  assert.deepEqual(names('two puppies').exact, ['dog'], 'plurals and synonyms');
  const partial = names('a dinosaur wearing a party hat');
  assert.deepEqual(partial.exact, []);
  assert.ok(partial.related.includes('dinosaur'));
  assert.ok(
    partial.related.some((n) => /hat/.test(n)),
    'and a hat, not only dinosaurs'
  );
  assert.deepEqual(names('my mum'), { exact: [], related: [] });
  assert.deepEqual(names('a kitchen knife').exact, [], 'nothing that is not for kids');
  assert.equal(stem('boxes'), 'box');
  assert.equal(stem('glass'), 'glass');
});

test('voice: the artist is shown related drawings; exact ones are drawn as they are', async () => {
  const library = DrawingLibrary.load();
  const { chat, requests } = fakeChat([{ content: GOOD_SVG }]);
  const drawing = await new Artist(chat, 'claude-haiku-5-5', undefined, library).draw(
    'a cat on a skateboard'
  );
  assert.ok('sketch' in drawing);
  assert.ok(drawing.references.includes('skateboard'), drawing.references.join());
  const ask = String(requests[0].messages.at(-1)!.content);
  assert.match(ask, /for reference/);
  assert.equal(ask.match(/<svg/g)?.length, 3, 'three related drawings');
  assert.match(ask, /Draw: a cat on a skateboard$/);

  const settings = { ...DEFAULT_PLOTTER_SETTINGS };
  const none = fakeChat([]);
  const drawer = new Drawer({ artist: new Artist(none.chat, 'x'), settings, library });
  const stored = drawer.fromLibrary('a dinosaur');
  assert.ok(stored && 'source' in stored && /own-dinosaur/.test(stored.source));
  assert.equal(drawer.fromLibrary('a rocket'), null, "OpenMoji's only as examples by default");
  const all = new Drawer({ artist: new Artist(none.chat, 'x'), settings, library, direct: 'all' });
  const rocket = await all.design('a rocket');
  assert.ok('sketch' in rocket && rocket.sketch.strokes.length > 2);
  assert.equal(none.requests.length, 0, 'no AI needed');
});

test('voice: a reply cut off mid-SVG is reported as cut off, with room to think', async () => {
  const requests: ChatRequest[] = [];
  const chat: ChatClient = async (request) => {
    requests.push(structuredClone(request));
    return { choices: [{ message: { content: TINY_SVG }, finish_reason: 'length' }] };
  };
  const drawing = await new Artist(chat, 'gemini-3.5-flash').draw('a star');
  assert.ok('error' in drawing);
  assert.match(drawing.error, /cut off/);
  assert.equal(requests[0].max_tokens, 16000, 'thinking models get room to think');
});
