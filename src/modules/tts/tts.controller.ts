import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  StreamableFile,
  ValidationPipe,
} from '@nestjs/common';
import { SynthesizeSpeechDto } from './dto/synthesize-speech.dto.js';
import { TtsService } from './tts.service.js';

@Controller('tts')
export class TtsController {
  constructor(private readonly ttsService: TtsService) {}

  @Get('test')
  test(): string {
    return 'Hello TTS !';
  }

  @Post('synthesize')
  @HttpCode(200)
  async synthesize(
    @Body(new ValidationPipe({ transform: true, whitelist: true }))
    request: SynthesizeSpeechDto,
  ): Promise<StreamableFile> {
    const audio = await this.ttsService.textToSpeech(request.text);
    return new StreamableFile(audio, {
      type: 'audio/mpeg',
      disposition: 'attachment; filename="speech.mp3"',
    });
  }
}
