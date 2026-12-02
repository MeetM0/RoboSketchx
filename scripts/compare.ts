// Draws one subject with several models at once and puts the results side by side:
//
//   npm run compare -- "a dinosaur"
//
// Writes drawings/compare/<subject>/<model>.svg (the robot's pen strokes) and an index.html
// that shows them all, with how long each took. The models are every one you have a key for in
// .env, or the list in COMPARE_MODELS, e.g.
//
//   COMPARE_MODELS=claude:claude-opus-5-5,gemini:gemini-3.5-flash,openai:gpt-5,groq:openai/gpt-oss-120b
//
// OpenAI models are only tried when you name them (OPENAI_MODELS or COMPARE_MODELS), since
// their names change often.
//
// Each model draws twice: once shown related drawings from the library (retrieval), once
// without, to see what the library adds. COMPARE_LIBRARY=on or off draws only one way. (A
// subject the library has exactly, like "a dinosaur", only shows a model copying it: try
// something it doesn't have, like "a dinosaur wearing a party hat".)

import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { sketchToSvg } from '../lib/plot';
import { Artist } from '../server/artist';
import { claudeChat } from '../server/claude-chat';
import { DrawingLibrary } from '../server/library';
import { openAiChat } from '../server/open-brain';

type Provider = 'claude' | 'gemini' | 'openai' | 'groq';

const URLS: Record<Exclude<Provider, 'claude'>, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  openai: 'https://api.openai.com/v1/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
};
const KEYS: Record<Provider, string> = {
  claude: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  groq: 'GROQ_API_KEY',
};

/** The lineup: COMPARE_MODELS if set, otherwise every model there is a key for. */
function lineup(): { provider: Provider; model: string }[] {
  const env = process.env;
  const parse = (list: string, provider?: Provider) =>
    list
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        const [p, ...rest] = entry.split(':');
        return provider
          ? { provider, model: entry }
          : { provider: p as Provider, model: rest.join(':') };
      });
  if (env.COMPARE_MODELS) return parse(env.COMPARE_MODELS);
  const out: { provider: Provider; model: string }[] = [];
  if (env.ANTHROPIC_API_KEY) {
    for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'])
      out.push({ provider: 'claude', model });
  }
  if (env.GEMINI_API_KEY) {
    for (const model of ['gemini-3.5-flash-lite', 'gemini-3.5-flash'])
      out.push({ provider: 'gemini', model });
  }
  if (env.OPENAI_API_KEY && env.OPENAI_MODELS) out.push(...parse(env.OPENAI_MODELS, 'openai'));
  if (env.GROQ_API_KEY) out.push({ provider: 'groq', model: 'openai/gpt-oss-120b' });
  return out;
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const escape = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

type Outcome = { provider: Provider; model: string; label: string; seconds: number } & (
  | { svg: string; strokes: number }
  | { error: string }
);

async function drawWith(
  provider: Provider,
  model: string,
  subject: string,
  library?: DrawingLibrary
): Promise<Outcome> {
  const started = Date.now();
  const seconds = () => (Date.now() - started) / 1000;
  const label = `${model} ${library ? '+ library' : '(no library)'}`;
  const key = process.env[KEYS[provider]];
  if (!key) return { provider, model, label, seconds: 0, error: `${KEYS[provider]} is not set` };
  const chat =
    provider === 'claude'
      ? claudeChat(new Anthropic())
      : openAiChat({ url: URLS[provider], apiKey: key, maxWaitSeconds: 75 });
  try {
    const result = await new Artist(chat, model, undefined, library).draw(subject);
    if ('error' in result)
      return { provider, model, label, seconds: seconds(), error: result.error };
    return {
      provider,
      model,
      label,
      seconds: seconds(),
      svg: sketchToSvg(result.sketch),
      strokes: result.sketch.strokes.length,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { provider, model, label, seconds: seconds(), error: message.slice(0, 300) };
  }
}

async function main() {
  const subject = process.argv.slice(2).join(' ').trim();
  if (!subject) {
    console.error('What should they draw? npm run compare -- "a dinosaur"');
    process.exit(1);
  }
  const models = lineup();
  if (!models.length) {
    console.error(
      'No model keys found in .env (ANTHROPIC_API_KEY, GEMINI_API_KEY, GROQ_API_KEY…).'
    );
    process.exit(1);
  }
  const mode = process.env.COMPARE_LIBRARY ?? 'both';
  const library = DrawingLibrary.load();
  const variants = mode === 'on' ? [library] : mode === 'off' ? [undefined] : [library, undefined];
  const shown = library.match(subject).related.map((e) => e.name);
  console.log(`Drawing ${subject} with ${models.map((m) => m.model).join(', ')}…`);
  if (mode !== 'off')
    console.log(`  Library drawings shown: ${shown.length ? shown.join(', ') : 'none match'}`);
  // All at once: each provider gets a request or two, so rate limits aren't a problem.
  const outcomes = await Promise.all(
    models.flatMap(({ provider, model }) =>
      variants.map(async (lib) => {
        const outcome = await drawWith(provider, model, subject, lib);
        const status =
          'error' in outcome ? `failed: ${outcome.error}` : `${outcome.strokes} strokes`;
        console.log(`  ${outcome.label}: ${status} (${outcome.seconds.toFixed(1)} s)`);
        return outcome;
      })
    )
  );

  const dir = join('drawings', 'compare', slug(subject) || 'drawing');
  mkdirSync(dir, { recursive: true });
  const cards = outcomes.map((o) => {
    if ('svg' in o) writeFileSync(join(dir, `${slug(o.label)}.svg`), o.svg);
    const body =
      'svg' in o
        ? o.svg.replace(/width="[\d.]+" height="[\d.]+"/, 'width="100%" height="100%"')
        : `<p class="error">${escape(o.error)}</p>`;
    const meta = 'svg' in o ? `${o.strokes} strokes · ${o.seconds.toFixed(1)} s` : 'failed';
    return `<figure><div class="art">${body}</div><figcaption><b>${escape(o.label)}</b><span>${meta}</span></figcaption></figure>`;
  });
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>${escape(subject)}: model comparison</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;background:#f6f5f1;color:#222}
h1{font-size:22px;margin:0 0 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px}
figure{margin:0;background:#fff;border-radius:12px;padding:12px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
.art{aspect-ratio:1;display:flex;align-items:center;justify-content:center}
.art svg{max-width:100%;max-height:100%}
figcaption{display:flex;justify-content:space-between;gap:8px;font-size:13px;margin-top:8px}
figcaption span{color:#777}
.error{color:#b3372f;font-size:13px;padding:8px}
</style></head><body><h1>“${escape(subject)}”: what each model draws (the robot's pen strokes)</h1>
${mode !== 'off' ? `<p>Library drawings shown: ${escape(shown.join(', ') || 'none match')}</p>` : ''}
<div class="grid">${cards.join('\n')}</div></body></html>`;
  const index = join(dir, 'index.html');
  writeFileSync(index, page);
  console.log(`\nOpen ${resolve(index)} to compare them.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
