/** Server settings, all from environment variables (see server/README.md). */

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see server/README.md).`);
  return value;
}

export type ServerConfig = {
  port: number;
  /** Shared secret the robot sends as `Authorization: Bearer <token>`. */
  robotToken: string;
  /** Claude model that decides what to say and do. */
  claudeModel: string;
  /** Thinking depth: low keeps voice replies fast. */
  claudeEffort: 'low' | 'medium' | 'high';
  /** Speech to text: an OpenAI-compatible transcription endpoint (Groq by default). */
  stt: { url: string; apiKey: string; model: string; language?: string };
  /** Text to speech: an OpenAI-compatible speech endpoint. */
  tts: { url: string; apiKey: string; model: string; voice: string };
};

export function loadConfig(): ServerConfig {
  const groqKey = process.env.GROQ_API_KEY ?? '';
  return {
    port: Number(process.env.PORT ?? 8787),
    robotToken: required('ROBOT_TOKEN'),
    claudeModel: process.env.CLAUDE_MODEL ?? 'claude-opus-5-5',
    claudeEffort: (process.env.CLAUDE_EFFORT as ServerConfig['claudeEffort']) ?? 'low',
    stt: {
      url: process.env.STT_URL ?? 'https://api.groq.com/openai/v1/audio/transcriptions',
      apiKey: process.env.STT_API_KEY ?? groqKey,
      model: process.env.STT_MODEL ?? 'whisper-large-v3-turbo',
      language: process.env.STT_LANGUAGE || undefined,
    },
    tts: {
      url: process.env.TTS_URL ?? 'https://api.openai.com/v1/audio/speech',
      apiKey: process.env.TTS_API_KEY ?? process.env.OPENAI_API_KEY ?? '',
      model: process.env.TTS_MODEL ?? 'gpt-4o-mini-tts',
      voice: process.env.TTS_VOICE ?? 'alloy',
    },
  };
}
