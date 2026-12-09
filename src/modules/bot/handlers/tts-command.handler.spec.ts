import { jest } from '@jest/globals';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { TTSCommandHandler } from './tts-command.handler.js';

describe('TTSCommandHandler', () => {
  afterEach(() => jest.restoreAllMocks());

  const setup = () => {
    const bot = {
      sendTTSMessage: jest.fn(async () => undefined),
      sendMessage: jest.fn(async () => undefined),
    };
    return { bot, handler: new TTSCommandHandler(bot as never) };
  };

  it('sends the requested text using the shared voice pipeline', async () => {
    const { bot, handler } = setup();
    await handler.handle({
      content: '/TTS 你好',
      groupOpenid: 'group-1',
      messageId: 'message-1',
    });
    expect(bot.sendTTSMessage).toHaveBeenCalledWith(
      'group-1',
      { content: '你好', msg_type: 7, msg_id: 'message-1' },
      undefined,
      undefined,
    );
    expect(bot.sendMessage).not.toHaveBeenCalled();
  });

  it('returns usage without generating audio for an empty command', async () => {
    const { bot, handler } = setup();
    await handler.handle({
      content: '/TTS ',
      groupOpenid: 'group-1',
      messageId: 'message-1',
    });
    expect(bot.sendTTSMessage).not.toHaveBeenCalled();
    expect(bot.sendMessage).toHaveBeenCalledWith(
      'group-1',
      expect.objectContaining({ msg_type: 0, msg_id: 'message-1' }),
      undefined,
    );
  });

  it('returns a text error when voice generation is unavailable', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { bot, handler } = setup();
    bot.sendTTSMessage.mockRejectedValueOnce(
      new ServiceUnavailableException('语音服务未配置'),
    );
    await handler.handle({
      content: '/TTS 你好',
      groupOpenid: 'group-1',
      messageId: 'message-1',
    });
    expect(bot.sendMessage).toHaveBeenCalledWith(
      'group-1',
      { content: '语音服务未配置', msg_type: 0, msg_id: 'message-1' },
      undefined,
    );
  });

  it('does not send an error reply when the command is cancelled', async () => {
    const { bot, handler } = setup();
    const controller = new AbortController();
    bot.sendTTSMessage.mockImplementationOnce(async () => {
      controller.abort();
      throw new DOMException('Cancelled', 'AbortError');
    });

    await expect(
      handler.handle({
        content: '/TTS 你好',
        groupOpenid: 'group-1',
        messageId: 'message-1',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(bot.sendMessage).not.toHaveBeenCalled();
  });
});
