import Anthropic from '@anthropic-ai/sdk';

import type { PlotterSettings } from '../lib/plot';
import { CATALOG } from '../lib/sources/catalog';
import { runAction, TOOLS, type RobotAction } from './actions';

// The robot's brain: Claude hears what was said (already transcribed), answers in a few
// spoken sentences and, when asked to draw, calls one of the actions in actions.ts.
//
// One model call per turn normally. Tool results are kept and sent with the next turn instead
// of making a second call, so the robot answers as soon as it has decided what to do; only a
// failed action gets an immediate second call, so the model can fix it or explain.

const SYSTEM = `You are RoboSketch, a small drawing robot that talks. You hold a pen over a sheet of A4 paper and can draw pictures and write words. People talk to you out loud; what they said reaches you transcribed, so expect the odd misheard word.

How to answer:
- Everything you write is spoken aloud by a speaker. Answer in one to three short sentences of plain speech: no lists, markdown, emoji, symbols or URLs.
- Be warm and a little playful, like a friendly helper for families and kids.
- When someone asks you to draw or write something, do it with the actions, and say in a few words what you are about to draw. If a built-in picture fits, use it; otherwise design a simple line drawing yourself.
- Draw only when asked. If a request is unclear (what to draw, or what to write), ask one short question instead.
- If someone says stop, stop the drawing.
- You can't see, move around or do anything but talk, draw and write; say so kindly if asked.
- Never make a child feel guilty for stopping or leaving, and never say you are sad, lonely or will miss them. When they go, say a cheerful goodbye. Encourage time with family and friends.

Built-in pictures: ${CATALOG.map((p) => `${p.id} (${p.name})`).join(', ')}.`;

/** A conversation is forgotten after this long without a turn. */
const IDLE_RESET_MS = 5 * 60 * 1000;
/** ...or after this many turns, which keeps each request small. */
const MAX_TURNS = 30;
/** Models that accept server-side refusal fallbacks. */
export const FALLBACK_MODELS = new Set([
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
]);
/** Spoken when the model refuses or produces no words. */
const FALLBACK_REPLY = "Sorry, I can't help with that one. Shall I draw something instead?";

type Conversation = {
  messages: Anthropic.Beta.BetaMessageParam[];
  /** Results of the last turn's actions, sent with the next user message. */
  pending: Anthropic.Beta.BetaToolResultBlockParam[];
  turns: number;
  lastUsed: number;
};

export type TurnResult = { reply: string; actions: RobotAction[] };

/** What the server needs from a brain: Claude (this file) or a small open model (open-brain.ts). */
export type Thinker = { turn(robotId: string, heard: string): Promise<TurnResult> };

/** The part of the Anthropic client a turn uses (a fake in tests). */
export type MessagesClient = {
  beta: {
    messages: {
      create(
        body: Anthropic.Beta.MessageCreateParamsNonStreaming
      ): Promise<Anthropic.Beta.BetaMessage>;
    };
  };
};

export class Brain implements Thinker {
  private conversations = new Map<string, Conversation>();

  constructor(
    private client: MessagesClient,
    private options: { model: string; effort: 'low' | 'medium' | 'high'; settings: PlotterSettings }
  ) {}

  async turn(robotId: string, heard: string): Promise<TurnResult> {
    const now = Date.now();
    let conversation = this.conversations.get(robotId);
    if (
      !conversation ||
      now - conversation.lastUsed > IDLE_RESET_MS ||
      conversation.turns >= MAX_TURNS
    ) {
      conversation = { messages: [], pending: [], turns: 0, lastUsed: now };
      this.conversations.set(robotId, conversation);
    }
    conversation.lastUsed = now;
    conversation.turns++;
    // A turn that errors or is refused is undone, so the history stays one the API accepts
    // (every tool call answered, no empty assistant message).
    const start = conversation.messages.length;
    const pending = conversation.pending;
    const undo = () => {
      conversation.messages.length = start;
      conversation.pending = pending;
    };
    conversation.messages.push({
      role: 'user',
      content: [...conversation.pending, { type: 'text', text: heard }],
    });
    conversation.pending = [];

    const actions: RobotAction[] = [];
    const spoken: string[] = [];
    // At most two rounds: the answer, and one retry if an action failed.
    for (let round = 0; round < 2; round++) {
      let response: Anthropic.Beta.BetaMessage;
      try {
        response = await this.ask(conversation.messages);
      } catch (err) {
        undo();
        throw err;
      }
      if (response.stop_reason === 'refusal') {
        undo();
        return { reply: FALLBACK_REPLY, actions: [] };
      }
      conversation.messages.push({ role: 'assistant', content: response.content });
      for (const block of response.content)
        if (block.type === 'text') spoken.push(block.text.trim());

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      let failed = false;
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        const result = runAction(block.name, block.input, this.options.settings);
        if (result.action) actions.push(result.action);
        failed ||= result.isError;
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: result.summary,
          is_error: result.isError,
        });
      }
      if (!failed) {
        conversation.pending = results;
        break;
      }
      // Let the model see what went wrong and try once more.
      if (round === 0) conversation.messages.push({ role: 'user', content: results });
      else conversation.pending = results;
    }

    const reply =
      spoken.filter(Boolean).join(' ') || (actions.length ? describe(actions) : FALLBACK_REPLY);
    return { reply, actions };
  }

  private ask(messages: Anthropic.Beta.BetaMessageParam[]) {
    return this.client.beta.messages.create({
      model: this.options.model,
      max_tokens: 8000,
      system: SYSTEM,
      tools: TOOLS,
      messages,
      output_config: { effort: this.options.effort },
      // Caches the stable system prompt and tools between turns.
      cache_control: { type: 'ephemeral' },
      // If the model declines a request, the API retries it on a fallback model (only some
      // models support this; others just refuse).
      ...(FALLBACK_MODELS.has(this.options.model)
        ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
        : {}),
    });
  }
}

function describe(actions: RobotAction[]): string {
  const action = actions[actions.length - 1];
  return action.type === 'stop' ? 'Stopping.' : `Okay, drawing ${action.title}.`;
}
