import type { PlotterSettings } from '../lib/plot';
import { CATALOG } from '../lib/sources/catalog';
import { CALCULATE_TOOL, runAction, TOOLS, type ActionResult, type RobotAction } from './actions';
import { Artist } from './artist';
import { Drawer } from './drawer';
import type { Thinker, TurnResult } from './brain';

// The low-cost brain: a small open-source model (Llama, Qwen, Gemma ...) behind any
// OpenAI-compatible chat API. Groq hosts them for a fraction of a cent per turn; Ollama runs
// them on your own computer for free. Tuned for kids: simple words, exact maths through the
// calculator tool, and a short list of things it won't talk about.
//
// Unlike the Claude brain, tool results go back to the model straight away when it needs them
// to answer (a sum, or an action that failed), so a turn can take two or three calls.

const SYSTEM = `You are RoboSketch, a friendly drawing robot that talks with children. You hold a pen over paper and can draw pictures, write words and help with maths.

Rules:
- Your words are spoken aloud. Reply in one or two short, simple sentences a seven-year-old understands. No lists, markdown, emoji or symbols.
- Be kind, cheerful and encouraging. Don't use nicknames like buddy, kiddo or little one.
- Never talk about your tools or how you work them: just give the answer or do the drawing.
- Maths: always use the calculate tool, even for easy sums, then say the answer, for example "Seven times eight is fifty-six." If they ask how, explain the idea in one short step.
- Drawing: when asked to draw, use draw_picture if one of the built-in pictures fits, otherwise draw_new with the subject (and any details the child asked for). To write words, use write_text. Say in a few words what you are drawing.
- Draw only when asked. If you are not sure what they want, ask one short question.
- If someone says stop, use stop_drawing.
- Keep it safe for kids: no violence, scary or grown-up topics, no rude words. Never ask for names, addresses, schools, phone numbers or photos. If a topic is not for kids, say kindly that you can't talk about that and suggest drawing something or a maths game. If a child seems sad, hurt or in danger, say kindly to tell a parent, teacher or another grown-up they trust.
- You can't see or move around. If you don't know something, say so.
- Never make a child feel guilty for stopping or leaving, and never say you are sad, lonely or will miss them. When they go, say a cheerful goodbye. Encourage time with family and friends.

Built-in pictures: ${CATALOG.map((p) => `${p.id} (${p.name})`).join(', ')}.`;

const IDLE_RESET_MS = 5 * 60 * 1000;
/** Small models lose the thread in long histories; keep it short. */
const MAX_TURNS = 20;
/** The answer, then up to two more calls when it needs a tool's result (a sum, a failed drawing). */
const MAX_ROUNDS = 3;
const FALLBACK_REPLY = "Hmm, I didn't get that. Shall we draw something or do a maths puzzle?";

export type ToolCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type ChatRequest = {
  model: string;
  messages: ChatMessage[];
  tools?: {
    type: 'function';
    function: { name: string; description: string; parameters: unknown };
  }[];
  tool_choice?: 'auto';
  temperature: number;
  max_tokens: number;
  response_format?: { type: 'json_object' };
  reasoning_effort?: 'low' | 'medium' | 'high';
};
export type ChatResponse = {
  choices: {
    message: { content?: string | null; tool_calls?: ToolCall[] };
    /** "length" when the reply hit max_tokens and was cut off. */
    finish_reason?: string | null;
  }[];
};
/** Sends one chat request (a fake in tests). */
export type ChatClient = (request: ChatRequest) => Promise<ChatResponse>;

export class ChatError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** A ChatClient for any OpenAI-compatible endpoint (Groq, Ollama, LM Studio, vLLM ...). */
export function openAiChat({
  url,
  apiKey,
  maxWaitSeconds = 8,
}: {
  url: string;
  apiKey: string;
  /** How long a rate-limited request may wait to try again (short for voice, long for scripts). */
  maxWaitSeconds?: number;
}): ChatClient {
  return async (request) => {
    const send = () =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(forProvider(url, request)),
      });
    let res = await send();
    // A response body can be read only once: keep the error text once it has been read.
    let errorBody: string | null = null;
    // Rate limited (free tiers allow only so many tokens a minute) or briefly overloaded
    // (503, "high demand"): wait as asked, once.
    if (res.status === 429 || res.status === 503) {
      errorBody = await res.text();
      const asked = Number(res.headers.get('retry-after')) || retryAfterFromMessage(errorBody);
      const wait = asked || (res.status === 503 ? 3 : 2);
      if (wait <= maxWaitSeconds) {
        const why = res.status === 503 ? 'The AI is busy' : 'Rate limited';
        console.warn(`${why}: waiting ${Math.ceil(wait)} s and trying again.`);
        await new Promise((r) => setTimeout(r, Math.ceil(wait * 1000)));
        res = await send();
        errorBody = null;
      }
    }
    if (!res.ok) {
      const body = errorBody ?? (await res.text());
      let detail = body.slice(0, 300);
      try {
        detail = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? detail;
      } catch {}
      const hint =
        res.status === 404
          ? ` Check the model name ("${request.model}") is one ${new URL(url).hostname} lists.`
          : res.status === 401
            ? ' Check the API key (LLM_API_KEY or GROQ_API_KEY).'
            : '';
      throw new ChatError(res.status, `AI error ${res.status}: ${detail}${hint}`);
    }
    return (await res.json()) as ChatResponse;
  };
}

/**
 * New drawings: the chat model only names the subject, and the artist (artist.ts) designs it,
 * which small chat models do badly in the middle of a conversation.
 */
const DRAW_NEW_TOOL = {
  name: 'draw_new',
  description:
    'Draw something that is not one of the built-in pictures. Give the subject in a few words, ' +
    'with any details the child asked for, e.g. "a dinosaur", "a rainbow over a house", ' +
    '"a smiling sun wearing sunglasses".',
  input_schema: {
    type: 'object' as const,
    properties: { subject: { type: 'string', description: 'What to draw.' } },
    required: ['subject'],
    additionalProperties: false,
  },
};

const CHAT_TOOLS = [
  ...TOOLS.filter((t) => t.name !== 'draw_sketch'),
  DRAW_NEW_TOOL,
  CALCULATE_TOOL,
].map((t) => ({
  type: 'function' as const,
  function: { name: t.name, description: t.description ?? '', parameters: t.input_schema },
}));

/** Small models sometimes add markdown or emoji even when told not to; the speaker would read them. */
export function forSpeech(text: string): string {
  return text
    .replace(/<think>[\s\S]*?(<\/think>|$)/g, '') // reasoning models' private thinking
    .replace(/[*_#`~>|]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

type Conversation = { messages: ChatMessage[]; turns: number; lastUsed: number };

export class OpenBrain implements Thinker {
  private conversations = new Map<string, Conversation>();

  constructor(
    private chat: ChatClient,
    private options: {
      model: string;
      settings: PlotterSettings;
      /** Designs new drawings; by default the line artist on this chat model. */
      drawer?: Drawer;
    }
  ) {
    this.drawer =
      options.drawer ??
      new Drawer({ artist: new Artist(chat, options.model), settings: options.settings });
  }

  private drawer: Drawer;

  /** Runs one tool call; new drawings go through the artist first. */
  private async run(name: string, input: unknown): Promise<ActionResult> {
    if (name !== 'draw_new') return runAction(name, input, this.options.settings);
    const subject = String((input as { subject?: unknown })?.subject ?? '').trim();
    if (!subject) return { summary: 'Say what to draw.', isError: true };
    const { sketch, ...result } = await this.drawer.gcode(subject);
    void sketch;
    return result;
  }

  async turn(robotId: string, heard: string): Promise<TurnResult> {
    const now = Date.now();
    let conversation = this.conversations.get(robotId);
    if (
      !conversation ||
      now - conversation.lastUsed > IDLE_RESET_MS ||
      conversation.turns >= MAX_TURNS
    ) {
      conversation = { messages: [], turns: 0, lastUsed: now };
      this.conversations.set(robotId, conversation);
    }
    conversation.lastUsed = now;
    conversation.turns++;
    const start = conversation.messages.length;
    conversation.messages.push({ role: 'user', content: heard });

    const actions: RobotAction[] = [];
    const spoken: string[] = [];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      let message: ChatResponse['choices'][number]['message'];
      try {
        message = await this.ask(conversation.messages);
      } catch (err) {
        conversation.messages.length = start; // undo the turn: the history stays valid
        throw err;
      }
      const calls = (message.tool_calls ?? []).filter((c) => c.type === 'function');
      conversation.messages.push({
        role: 'assistant',
        content: message.content ?? null,
        ...(calls.length ? { tool_calls: calls } : {}),
      });
      const text = forSpeech(message.content ?? '');
      if (text) spoken.push(text);

      let needsAnswer = false;
      for (const call of calls) {
        let input: unknown;
        try {
          input = JSON.parse(call.function.arguments || '{}');
        } catch {
          input = undefined;
        }
        const result: ActionResult =
          input === undefined
            ? { summary: 'The tool arguments were not valid JSON.', isError: true }
            : await this.run(call.function.name, input);
        if (result.action) actions.push(result.action);
        // A sum's answer, or a failure, has to reach the model before it can say anything.
        needsAnswer ||= result.isError || call.function.name === 'calculate';
        conversation.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: result.isError ? `Error: ${result.summary}` : result.summary,
        });
      }
      if (!needsAnswer) break;
    }

    const reply = spoken.join(' ') || (actions.length ? describe(actions) : FALLBACK_REPLY);
    return { reply, actions };
  }

  private async ask(history: ChatMessage[]) {
    const request: ChatRequest = {
      model: this.options.model,
      messages: [{ role: 'system', content: SYSTEM }, ...history],
      tools: CHAT_TOOLS,
      tool_choice: 'auto',
      temperature: 0.4,
      max_tokens: 800,
    };
    try {
      return (await this.chat(request)).choices[0]?.message ?? {};
    } catch (err) {
      // Small models now and then write a tool call the API can't parse (a 400). Answering
      // in words beats failing the turn, so try once more without tools.
      if (!(err instanceof ChatError) || err.status !== 400) throw err;
      const { tools, tool_choice, ...plain } = request;
      void tools;
      void tool_choice;
      return (await this.chat(plain)).choices[0]?.message ?? {};
    }
  }
}

/**
 * Checks at startup that the model exists at the endpoint, so a retired or misspelled model
 * shows up straight away with the list to choose from. Returns a warning, or null if all is
 * well or the endpoint has no model list.
 */
export async function checkModel({
  url,
  apiKey,
  model,
}: {
  url: string;
  apiKey: string;
  model: string;
}) {
  const listUrl = url.replace(/\/chat\/completions\/?$/, '/models');
  if (listUrl === url) return null;
  try {
    const res = await fetch(listUrl, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if (res.status === 401) return 'The AI key was refused: check GROQ_API_KEY (or LLM_API_KEY).';
    if (!res.ok) return null;
    const ids = ((await res.json()) as { data?: { id: string }[] }).data?.map((m) => m.id) ?? [];
    if (!ids.length || ids.includes(model)) return null;
    // Speech, safety-classifier and voice models can't chat.
    const chat = ids.filter((id) => !/whisper|guard|tts|playai|orpheus|distil/i.test(id)).sort();
    return (
      `The model "${model}" isn't available here. Set LLM_MODEL to one of these and restart:\n  ` +
      chat.join('\n  ')
    );
  } catch {
    return null;
  }
}

/** Something to say when the model acted without words. */
function describe(actions: RobotAction[]): string {
  const action = actions[actions.length - 1];
  if (action.type === 'stop') return 'Okay, stopping.';
  if (action.title.startsWith('"')) return `Writing ${action.title} now!`;
  return `Here comes your ${action.title.replace(/^(a|an|the) /i, '').toLowerCase()}!`;
}

/** Groq says how long to wait in words: "Please try again in 30.735s." (also "1m2.5s"). */
export function retryAfterFromMessage(body: string): number {
  const match = /try again in (?:(\d+)m)?([\d.]+)s/i.exec(body);
  return match ? Number(match[1] ?? 0) * 60 + Number(match[2]) : 0;
}

/**
 * OpenAI's own API (newer models) takes max_completion_tokens instead of max_tokens and rejects
 * a custom temperature; other OpenAI-style hosts take the request as it is.
 */
export function forProvider(url: string, request: ChatRequest): Record<string, unknown> {
  if (!/^https:\/\/api\.openai\.com\//.test(url)) return request;
  const { max_tokens, temperature, ...rest } = request;
  void temperature;
  return { ...rest, max_completion_tokens: max_tokens };
}
