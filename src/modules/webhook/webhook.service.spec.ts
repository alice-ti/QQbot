import { ConfigService } from '@nestjs/config';
import {
  QQ_TEST_SECRET,
  QQ_TEST_TIMESTAMP,
  QQ_TEST_TOKEN,
  QQ_TEST_VALIDATION_SIGNATURE,
  signWebhookBody,
} from '../../../test/shared/qq-webhook.fixture.js';
import { WebhookService } from './webhook.service.js';

describe('WebhookService', () => {
  const service = new WebhookService(
    new ConfigService({ qq: { secret: QQ_TEST_SECRET } }),
  );
  const body = '{ "op": 0, "t": "GROUP_AT_MESSAGE_CREATE", "d": {} }';

  it('matches the official QQ validation signature', () => {
    expect(
      service.createValidationResponse(QQ_TEST_TIMESTAMP, QQ_TEST_TOKEN),
    ).toEqual({
      plain_token: QQ_TEST_TOKEN,
      signature: QQ_TEST_VALIDATION_SIGNATURE,
    });
  });

  it('verifies the original bytes signed by Node crypto', () => {
    expect(
      service.verifySignature(
        signWebhookBody(body),
        QQ_TEST_TIMESTAMP,
        Buffer.from(body),
      ),
    ).toBe(true);
  });

  it('rejects a reserialized body and a changed timestamp', () => {
    const signature = signWebhookBody(body);
    expect(
      service.verifySignature(
        signature,
        QQ_TEST_TIMESTAMP,
        Buffer.from(JSON.stringify(JSON.parse(body))),
      ),
    ).toBe(false);
    expect(
      service.verifySignature(signature, '1725442342', Buffer.from(body)),
    ).toBe(false);
  });

  it.each([
    '',
    'ab',
    'gg'.repeat(64),
    'ff'.repeat(64),
    '00'.repeat(64),
    '00'.repeat(64) + 'zz',
  ])('rejects invalid signatures: %s', (signature) => {
    expect(
      service.verifySignature(signature, QQ_TEST_TIMESTAMP, Buffer.from(body)),
    ).toBe(false);
  });

  it('requires QQ_SECRET instead of using a hardcoded fallback', () => {
    expect(
      () => new WebhookService(new ConfigService({ qq: { secret: '' } })),
    ).toThrow('QQ_SECRET is not configured');
  });
});
