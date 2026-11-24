import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nacl from 'tweetnacl';

export interface WebhookValidationResponse {
  plain_token: string;
  signature: string;
}

@Injectable()
export class WebhookService {
  private readonly keyPair: nacl.SignKeyPair;

  constructor(private readonly configService: ConfigService) {
    const botSecret = this.configService.get<string>('qq.secret');
    if (!botSecret) {
      throw new Error('QQ_SECRET is not configured');
    }
    let seed = Buffer.from(botSecret, 'utf8');
    while (seed.length < 32) {
      seed = Buffer.concat([seed, seed]);
    }
    this.keyPair = nacl.sign.keyPair.fromSeed(seed.subarray(0, 32));
  }

  createValidationResponse(
    eventTs: string,
    plainToken: string,
  ): WebhookValidationResponse {
    const message = Buffer.from(eventTs + plainToken, 'utf8');
    const signature = nacl.sign.detached(message, this.keyPair.secretKey);

    return {
      plain_token: plainToken,
      signature: Buffer.from(signature).toString('hex'),
    };
  }

  verifySignature(
    signature: string,
    timestamp: string,
    rawBody: Buffer,
  ): boolean {
    try {
      if (!/^[a-f0-9]{128}$/i.test(signature) || !timestamp) {
        return false;
      }
      const decodedSignature = Buffer.from(signature, 'hex');
      if ((decodedSignature[63] & 224) !== 0) {
        return false;
      }
      const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]);

      return nacl.sign.detached.verify(
        message,
        decodedSignature,
        this.keyPair.publicKey,
      );
    } catch {
      return false;
    }
  }
}
