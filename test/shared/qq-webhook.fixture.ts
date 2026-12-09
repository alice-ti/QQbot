import { createPrivateKey, sign } from 'node:crypto';

// Public example values from QQ's Webhook documentation, not real credentials.
export const QQ_TEST_SECRET = 'DG5g3B4j9X2KOErG';
export const QQ_TEST_TIMESTAMP = '1725442341';
export const QQ_TEST_TOKEN = 'Arq0D5A61EgUu4OxUvOp';
export const QQ_TEST_VALIDATION_SIGNATURE =
  '87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706';

// Node crypto supplies an independent signer for testing the tweetnacl verifier.
const privateKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(QQ_TEST_SECRET.repeat(2), 'utf8'),
  ]),
  format: 'der',
  type: 'pkcs8',
});

export function signWebhookBody(
  body: string,
  timestamp = QQ_TEST_TIMESTAMP,
): string {
  return sign(null, Buffer.from(timestamp + body, 'utf8'), privateKey).toString(
    'hex',
  );
}
