import { Test } from '@nestjs/testing';
import { BotController } from './bot.controller.js';

describe('BotController', () => {
  it('keeps the existing bot test endpoint', async () => {
    const module = await Test.createTestingModule({
      controllers: [BotController],
    }).compile();

    const controller = module.get(BotController);
    await expect(controller.test()).resolves.toBe('Bot !');
    await module.close();
  });
});
