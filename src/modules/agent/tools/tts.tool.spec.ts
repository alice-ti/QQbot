import { jest } from '@jest/globals';
import { AgentToolRegistryService } from './agent-tool-registry.service.js';
import { TtsTool } from './tts.tool.js';

describe('TtsTool', () => {
  it('resolves a requested voice before sending speech', async () => {
    const sendTts = jest.fn<(...args: [string, string?]) => Promise<void>>();
    const tool = new TtsTool(new AgentToolRegistryService(), {
      resolveVoice: jest
        .fn()
        .mockResolvedValue({ voiceId: 'voice-1', name: '搞笑大爷' }),
    } as never);

    await expect(
      tool.execute({ text: '你好', voice: '男生老年音色' }, {
        sendTts,
      } as never),
    ).resolves.toEqual({ content: '语音已使用搞笑大爷发送到当前 QQ 群。' });
    expect(sendTts).toHaveBeenCalledWith('你好', 'voice-1');
  });

  it('does not send when the requested voice cannot be resolved', async () => {
    const sendTts = jest.fn<(...args: [string, string?]) => Promise<void>>();
    const tool = new TtsTool(new AgentToolRegistryService(), {
      resolveVoice: jest.fn().mockResolvedValue(undefined),
    } as never);

    await expect(
      tool.execute({ text: '你好', voice: 'unknown voice' }, {
        sendTts,
      } as never),
    ).resolves.toMatchObject({
      isError: true,
      error: { code: 'INVALID_ARGS', retryable: false },
    });
    expect(sendTts).not.toHaveBeenCalled();
  });

  it('passes the signal to voice resolution and does not send after cancellation', async () => {
    let finishVoice!: (voice: { voiceId: string; name: string }) => void;
    const voiceResult = new Promise<{ voiceId: string; name: string }>(
      (resolve) => {
        finishVoice = resolve;
      },
    );
    const resolveVoice = jest.fn(() => voiceResult);
    const sendTts = jest.fn<(...args: [string, string?]) => Promise<void>>();
    const controller = new AbortController();
    const tool = new TtsTool(new AgentToolRegistryService(), {
      resolveVoice,
    } as never);

    const result = tool.execute(
      { text: '你好', voice: '男生老年音色' },
      {
        sessionKey: 'voice-test',
        messageId: 'message-1',
        sendTts,
        signal: controller.signal,
      },
    );
    expect(resolveVoice).toHaveBeenCalledWith(
      '男生老年音色',
      controller.signal,
    );
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);
    finishVoice({ voiceId: 'late-voice', name: 'late voice' });

    await expect(result).rejects.toBe(reason);
    expect(sendTts).not.toHaveBeenCalled();
  });
});
