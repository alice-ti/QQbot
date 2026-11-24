import { jest } from '@jest/globals';
import { AgentToolRegistryService } from '../agent-tool-registry.service.js';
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
    ).resolves.toEqual({
      content:
        '未找到匹配的 MiniMax 音色。请使用官方音色名称、voice ID，或更具体地描述想要的音色。',
    });
    expect(sendTts).not.toHaveBeenCalled();
  });
});
