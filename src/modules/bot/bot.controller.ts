import { Controller, Get } from '@nestjs/common';

@Controller('bot')
export class BotController {
  @Get('test')
  async test(): Promise<string> {
    return 'Bot !';
  }
}
