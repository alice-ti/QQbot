import { decideAgentCompletion } from '../agent-completion-policy.js';
import { toolCompletion } from './agent.fixture.js';

describe('Agent completion policy', () => {
  it.each(['length', 'max_tokens'])(
    'preserves partial text but never dispatches truncated tools on %s',
    (finishReason) => {
      const completion = toolCompletion('partial', '{"text":');
      completion.finishReason = finishReason;
      completion.message.content = '已经查到的部分结论';
      expect(decideAgentCompletion(completion, false)).toEqual({
        kind: 'reply',
        outcome: 'incomplete',
        content: expect.stringContaining('已经查到的部分结论'),
      });
    },
  );

  it.each(['content_filter', 'aborted', 'insufficient_system_resource'])(
    'does not execute tools from a terminal response: %s',
    (finishReason) => {
      const completion = toolCompletion('must-not-run', '{}');
      completion.finishReason = finishReason;
      expect(decideAgentCompletion(completion, false).kind).toBe('reply');
    },
  );

  it('handles reasoning-only exhausted responses with a specific incomplete reply', () => {
    expect(
      decideAgentCompletion(
        {
          message: { role: 'assistant', content: null },
          finishReason: 'length',
        },
        false,
      ),
    ).toMatchObject({ kind: 'reply', outcome: 'incomplete' });
  });

  it('accepts complete text and valid tool requests, with finalization disabling tools', () => {
    const completion = toolCompletion('complete', '{}');
    completion.finishReason = 'tool_calls';
    expect(decideAgentCompletion(completion, false)).toEqual({ kind: 'tools' });
    expect(decideAgentCompletion(completion, true)).toMatchObject({
      kind: 'reply',
      outcome: 'incomplete',
    });
    expect(
      decideAgentCompletion(
        {
          message: { role: 'assistant', content: ' 完整答复 ' },
          finishReason: 'stop',
        },
        false,
      ),
    ).toEqual({ kind: 'reply', content: '完整答复', outcome: 'completed' });
  });
});
