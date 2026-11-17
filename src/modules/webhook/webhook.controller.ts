import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BotEventService } from '../bot/services/bot-event.service.js';
import {
  WebhookOp,
  WebhookPayloadDto,
  WebhookValidationDto,
} from './dto/webhook.dto.js';
import type { WebhookAck } from './dto/webhook.dto.js';
import { WebhookSignatureGuard } from './webhook-signature.guard.js';
import { WebhookService } from './webhook.service.js';
import type { WebhookValidationResponse } from './webhook.service.js';

@Controller('bot')
export class WebhookController {
  constructor(
    private readonly webhookService: WebhookService,
    private readonly botEvents: BotEventService,
  ) {}

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @UseGuards(WebhookSignatureGuard)
  handleWebhook(
    @Body(new ValidationPipe({ transform: true })) payload: WebhookPayloadDto,
  ): WebhookValidationResponse | WebhookAck {
    if (payload.op === WebhookOp.Validation) {
      const validation = plainToInstance(WebhookValidationDto, payload.d);
      if (validateSync(validation).length > 0) {
        throw new BadRequestException('Invalid QQ callback validation payload');
      }
      return this.webhookService.createValidationResponse(
        validation.event_ts,
        validation.plain_token,
      );
    }

    this.botEvents.enqueue(payload.t, payload.d);
    return { op: WebhookOp.CallbackAck };
  }
}
