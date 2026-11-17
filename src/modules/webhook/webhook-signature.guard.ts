import { Injectable, UnauthorizedException } from '@nestjs/common';
import type {
  CanActivate,
  ExecutionContext,
  RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { WebhookOp } from './dto/webhook.dto.js';
import { WebhookService } from './webhook.service.js';

@Injectable()
export class WebhookSignatureGuard implements CanActivate {
  constructor(private readonly webhookService: WebhookService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<Request>>();

    // QQ 的地址验证示例没有签名 headers；其 payload 由控制器单独校验。
    if (request.body?.op === WebhookOp.Validation) {
      return true;
    }

    const signature = request.get('X-Signature-Ed25519');
    const timestamp = request.get('X-Signature-Timestamp');
    if (
      !signature ||
      !timestamp ||
      !Buffer.isBuffer(request.rawBody) ||
      !this.webhookService.verifySignature(
        signature,
        timestamp,
        request.rawBody,
      )
    ) {
      throw new UnauthorizedException('Invalid QQ webhook signature');
    }
    return true;
  }
}
