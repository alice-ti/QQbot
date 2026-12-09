import type { AgentMessage } from '../interfaces/index.js';

export interface AgentFollowUp {
  content: string;
  messageId: string;
}

export function appendAgentFollowUps(
  messages: AgentMessage[],
  currentQuestion: AgentMessage,
  followUps: AgentFollowUp[],
): AgentMessage[] {
  const content = followUps
    .map((entry) => entry.content.trim())
    .filter(Boolean);
  if (content.length === 0) return messages;
  currentQuestion.content = [
    currentQuestion.content ?? '',
    '[用户在处理期间补充]',
    ...content,
  ].join('\n\n');
  const index = messages.reduce(
    (last, message, position) => (message.role === 'user' ? position : last),
    -1,
  );
  return messages.map((message, position) =>
    position === index
      ? { ...message, content: currentQuestion.content }
      : message,
  );
}
