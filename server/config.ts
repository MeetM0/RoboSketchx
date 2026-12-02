import { DEFAULT_IMAGE_PROMPT } from './image-artist';

/** Server settings, all from environment variables (see docs/VOICE.md). */

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see docs/VOICE.md).`);
  return value;
}

export type ServerConfig = {
  port: number;
  /** Shared secret the robot sends as `Authorization: Bearer <token>`. */
  robotToken: string;
  /**
   * Which brain decides what to say and do: "open" (a small open-source model through an
   * OpenAI-compatible chat API: Groq by default, or Ollama on your own computer) or "claude".
   */
  brain: 'open' | 'claude';
  /** The open model's chat endpoint. */
  llm: { url: string; apiKey: string; model: string };
  /** Paints new drawings as colouring pages to trace (image-artist.ts); null when not set up. */
  image: { url: string; apiKey: string; model: string; size: string; prompt: string } | null;
  /** The model that designs new drawings (artist.ts): the chat model unless set; a bigger one draws better. */
  artist: { url: string; apiKey: string; model: string; style?: 'free' | 'guided' };
  /**
   * The drawing library (library.ts). "own": the artist is shown related drawings, and our own
   * hand-picked ones are drawn as they are (default). "all": OpenMoji's are drawn as they are
   * too. "examples": only shown to the artist. "off": not used.
   */
  library: 'own' | 'all' | 'examples' | 'off';
  /** Claude model that decides what to say and do (brain "claude"). */
  claudeModel: string;
  /** Thinking depth: low keeps voice replies fast. */
  claudeEffort: 'low' | 'medium' | 'high';
  /** Spoken turns must start with this ("" turns the check off). */
  wakeWord: string;
  /** After the robot answers, the next turn needs no wake word for this long. */
  followUpMs: number;
  /** Speech to text: an OpenAI-compatible transcription endpoint (Groq by default). */
  /**
   * `language`: what the children speak ("en" by default; "auto" lets Whisper guess, which often
   * goes wrong on short phrases). `prompt`: words to expect, such as the robot's name.
   */
  stt: { url: string; apiKey: string; model: string; language?: string; prompt?: string };
  /**
   * Text to speech: "api" (an OpenAI-compatible speech endpoint) or "say" (the voice built into
   * macOS: free, offline, no key).
   */
  tts: { engine: 'api' | 'say'; url: string; apiKey: string; model: string; voice: string };
};

/** `needsToken: false` for tools that don't serve robots (npm run draw). */
export function loadConfig({ needsToken = true } = {}): ServerConfig {
  const groqKey = process.env.GROQ_API_KEY ?? '';
  const ttsKey = process.env.TTS_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
  // With no speech key on a Mac, use the Mac's own voice.
  const ttsEngine =
    process.env.TTS_ENGINE === 'say' || process.env.TTS_ENGINE === 'api'
      ? process.env.TTS_ENGINE
      : !ttsKey && process.platform === 'darwin'
        ? 'say'
        : 'api';
  return {
    port: Number(process.env.PORT ?? 8787),
    robotToken: needsToken ? required('ROBOT_TOKEN') : (process.env.ROBOT_TOKEN ?? ''),
    wakeWord: process.env.WAKE_WORD === 'off' ? '' : (process.env.WAKE_WORD ?? 'RoboSketch'),
    followUpMs: Number(process.env.FOLLOW_UP_SECONDS ?? 20) * 1000,
    brain: process.env.BRAIN === 'claude' ? 'claude' : 'open',
    llm: {
      url: process.env.LLM_URL ?? 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: process.env.LLM_API_KEY ?? groqKey,
      model: process.env.LLM_MODEL ?? 'llama-3.1-8b-instant',
    },
    image: process.env.IMAGE_API_KEY
      ? {
          url: process.env.IMAGE_URL ?? 'https://api.openai.com/v1/images/generations',
          apiKey: process.env.IMAGE_API_KEY,
          model: process.env.IMAGE_MODEL ?? 'gpt-image-1-mini',
          size: process.env.IMAGE_SIZE ?? '1024x1024',
          prompt: process.env.IMAGE_PROMPT ?? DEFAULT_IMAGE_PROMPT,
        }
      : null,
    artist: {
      ...artistConfig(groqKey),
      ...(process.env.ARTIST_STYLE === 'free' || process.env.ARTIST_STYLE === 'guided'
        ? { style: process.env.ARTIST_STYLE }
        : {}),
    },
    library: (['all', 'examples', 'off'] as const).find((v) => v === process.env.LIBRARY) ?? 'own',
    claudeModel: process.env.CLAUDE_MODEL ?? 'claude-opus-5-5',
    claudeEffort: (process.env.CLAUDE_EFFORT as ServerConfig['claudeEffort']) ?? 'low',
    stt: {
      url: process.env.STT_URL ?? 'https://api.groq.com/openai/v1/audio/transcriptions',
      apiKey: process.env.STT_API_KEY ?? groqKey,
      model: process.env.STT_MODEL ?? 'whisper-large-v3-turbo',
      language:
        process.env.STT_LANGUAGE === 'auto' ? undefined : (process.env.STT_LANGUAGE ?? 'en'),
      prompt:
        process.env.STT_PROMPT ??
        'RoboSketch, draw a cat. RoboSketch, write my name. What is seven times eight?',
    },
    tts: {
      engine: ttsEngine,
      url: process.env.TTS_URL ?? 'https://api.openai.com/v1/audio/speech',
      apiKey: ttsKey,
      model: process.env.TTS_MODEL ?? 'gpt-4o-mini-tts',
      voice: process.env.TTS_VOICE ?? (ttsEngine === 'say' ? 'Samantha' : 'alloy'),
    },
  };
}

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

/**
 * Who designs new drawings. ARTIST_MODEL (with ARTIST_URL / ARTIST_API_KEY) picks one outright.
 * Otherwise the best one with a key: Claude Haiku 5.5 (ANTHROPIC_API_KEY, about $0.002 a
 * drawing), then Gemini 3.5 Flash-Lite (GEMINI_API_KEY, free tier), then gpt-oss-120b on Groq
 * (free). Small chat models draw poorly. Chat is unaffected.
 */
function artistConfig(groqKey: string): ServerConfig['artist'] {
  const env = process.env;
  const explicitUrl = env.ARTIST_URL ?? env.LLM_URL;
  if (env.ARTIST_MODEL || explicitUrl) {
    return {
      url: explicitUrl ?? 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: env.ARTIST_API_KEY ?? env.LLM_API_KEY ?? groqKey,
      model: env.ARTIST_MODEL ?? env.LLM_MODEL ?? 'llama-3.1-8b-instant',
    };
  }
  if (env.ANTHROPIC_API_KEY) return { url: '', apiKey: '', model: 'claude-haiku-5-5' };
  if (env.GEMINI_API_KEY) {
    return {
      url: GEMINI_URL,
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
    };
  }
  return {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    apiKey: groqKey,
    model: 'openai/gpt-oss-120b',
  };
}
