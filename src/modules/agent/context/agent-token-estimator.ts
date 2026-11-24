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

  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTextTokens(value.slice(0, middle)) <= maxTokens) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }

  const suffix = '\n[消息因上下文预算被截断]';
  const available = Math.max(0, low - suffix.length);
  return `${value.slice(0, available)}${suffix}`;
}
