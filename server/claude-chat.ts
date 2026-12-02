import type Anthropic from '@anthropic-ai/sdk';

import { FALLBACK_MODELS, type MessagesClient } from './brain';
import type { ChatClient } from './open-brain';

// Claude as the artist only (ARTIST_MODEL=claude-…): the kids' chat stays on the free open
// model, and only new drawings go to Claude, which draws far better than small open models.
// A drawing costs about $0.002 on Claude Haiku 5.5 (more on Sonnet or Opus). This adapts the
// artist's chat requests to the Messages API through the official SDK.

/** A ChatClient (the artist's interface) backed by Claude. */
export function claudeChat(client: MessagesClient): ChatClient {
  return async (request) => {
    const system = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content ?? ''))
      .join('\n\n');
    const messages: Anthropic.Beta.BetaMessageParam[] = request.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: String(m.content ?? '') || '(empty)',
      }));
    const response = await client.beta.messages.create({
      model: request.model,
      max_tokens: 16000,
      system,
      messages,
      // Drawing is a planning task: medium effort thinks enough without being slow.
      output_config: { effort: 'medium' },
      // The prompt and worked examples are the same every time: cache them.
      cache_control: { type: 'ephemeral' },
      ...(FALLBACK_MODELS.has(request.model)
        ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
        : {}),
    });
    // A refusal has no drawing: an empty reply makes the artist ask once more, then give up.
    const text =
      response.stop_reason === 'refusal'
        ? ''
        : response.content
            .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
            .map((b) => b.text)
            .join('');
    const finish_reason = response.stop_reason === 'max_tokens' ? 'length' : 'stop';
    return { choices: [{ message: { content: text }, finish_reason }] };
  };
}
