import type { AgentCompletion } from '../interfaces/index.js';

export type AgentReplyOutcome =
  'completed' | 'incomplete' | 'filtered' | 'failed';
export type AgentCompletionDecision =
  | { kind: 'tools' }
  | { kind: 'reply'; content: string; outcome: AgentReplyOutcome };

const INCOMPLETE_REPLY = '这次未能完成最终答复，请缩小问题范围后再试。';

export function decideAgentCompletion(
  completion: AgentCompletion,
  finalizing: boolean,
): AgentCompletionDecision {
  const content = completion.message.content?.trim() ?? '';
  const reason = completion.finishReason;
  if (reason === 'length' || reason === 'max_tokens') {
    return {
      kind: 'reply',
      outcome: 'incomplete',
      content: content
        ? `${content}\n\n[本次生成达到模型输出额度，以上内容尚未完整。]`
        : '模型在生成完整答复前用尽了生成额度，请缩小问题范围后再试。',
    };
  }
  if (reason === 'content_filter') {
    return {
      kind: 'reply',
      outcome: 'filtered',
      content: '模型未能为这条请求提供可用答复，请换一种表达后再试。',
    };
  }
  if (reason === 'aborted' || reason === 'insufficient_system_resource') {
    return {
      kind: 'reply',
      outcome: 'incomplete',
      content: content
        ? `${content}\n\n[模型服务中断了本次生成，以上内容可能不完整。]`
        : '模型服务中断了本次生成，请稍后再试。',
    };
  }
  const hasTools = !!completion.message.tool_calls?.length;
  if (
    hasTools &&
    !finalizing &&
    (reason === undefined || reason === 'tool_calls')
  ) {
    return { kind: 'tools' };
  }
  if (!hasTools && content) {
    return { kind: 'reply', outcome: 'completed', content };
  }
  return { kind: 'reply', outcome: 'incomplete', content: INCOMPLETE_REPLY };
}
