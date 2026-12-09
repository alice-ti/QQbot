import type { AgentMessage, AgentToolDefinition } from '../interfaces/index.js';

/**
 * A conservative preflight estimate for OpenAI-compatible chat requests.
 * The provider's usage field remains authoritative after the request.
 */
export function estimateTextTokens(value: string | null | undefined): number {
  if (!value) {
    return 0;
  }

  let asciiCharacters = 0;
  let nonAsciiCharacters = 0;
  for (const character of value) {
    if (character.codePointAt(0)! <= 0x7f) {
      asciiCharacters += 1;
    } else {
      nonAsciiCharacters += 1;
    }
  }

  return Math.max(
    1,
    Math.ceil(asciiCharacters / 4) + Math.ceil(nonAsciiCharacters * 1.5),
  );
}

export function estimateMessagesTokens(
  messages: AgentMessage[],
  tools: AgentToolDefinition[] = [],
): number {
  const serializedMessages = JSON.stringify(messages);
  const serializedTools = tools.length > 0 ? JSON.stringify(tools) : '';
  const messageOverhead = messages.length * 4;
  const toolOverhead = tools.length * 8;
  return (
    estimateTextTokens(serializedMessages) +
    estimateTextTokens(serializedTools) +
    messageOverhead +
    toolOverhead +
    2
  );
}

export function truncateTextToTokens(value: string, maxTokens: number): string {
  if (maxTokens <= 0) {
    return '';
  }
  if (estimateTextTokens(value) <= maxTokens) {
    return value;
  }

  const suffix = '\n[消息因上下文预算被截断]';
  const characters = Array.from(value);
  let low = 0;
  let high = characters.length;
  let best = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = `${characters.slice(0, middle).join('')}${suffix}`;
    if (estimateTextTokens(candidate) <= maxTokens) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (best) return best;

  // Very small budgets cannot fit the explanatory suffix. Keep the prefix
  // within the requested estimate instead of returning an over-budget marker.
  low = 0;
  high = characters.length;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = characters.slice(0, middle).join('');
    if (estimateTextTokens(candidate) <= maxTokens) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}
