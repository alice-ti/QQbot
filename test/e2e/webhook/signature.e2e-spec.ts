import request from 'supertest';
import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import {
  QQ_TEST_TIMESTAMP,
  QQ_TEST_TOKEN,
  QQ_TEST_VALIDATION_SIGNATURE,
  signWebhookBody,
} from '../../shared/qq-webhook.fixture.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ webhook (e2e)', () => {
  const fixture = useWebhookFixture();

  it('answers the official op 13 challenge without signature headers', async () => {
    await request(fixture.app.getHttpServer())
      .post('/api/bot/webhook')
      .send({
        op: 13,
        d: { plain_token: QQ_TEST_TOKEN, event_ts: QQ_TEST_TIMESTAMP },
      })
      .expect(200)
      .expect({
        plain_token: QQ_TEST_TOKEN,
        signature: QQ_TEST_VALIDATION_SIGNATURE,
      });
    expect(fixture.commands).toEqual([]);
    expect(fixture.agentMessages).toEqual([]);
  });

  it.each([
    { op: 13 },
    { op: 13, d: {} },
    { op: 13, d: [] },
    { op: 13, d: { plain_token: '', event_ts: QQ_TEST_TIMESTAMP } },
    { op: 13, d: { plain_token: QQ_TEST_TOKEN, event_ts: 123 } },
  ])('rejects malformed validation payloads: %j', async (body) => {
    await request(fixture.app.getHttpServer())
      .post('/api/bot/webhook')
      .send(body)
      .expect(400);
    expect(fixture.agentMessages).toEqual([]);
  });

  it('accepts signed JSON with whitespace and returns op 12', async () => {
    const body = JSON.stringify(fixture.payload(), null, 2);
    await fixture.signedPost(body).expect(200).expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['hello']);
    expect(fixture.replies).toEqual(['Agent reply']);
  });

  it.each(['none', 'signature', 'timestamp'])(
    'rejects missing signature headers: %s',
    async (present) => {
      const body = JSON.stringify(fixture.payload());
      const call = request(fixture.app.getHttpServer())
        .post('/api/bot/webhook')
        .type('json');
      if (present === 'signature')
        call.set('X-Signature-Ed25519', signWebhookBody(body));
      if (present === 'timestamp')
        call.set('X-Signature-Timestamp', QQ_TEST_TIMESTAMP);
      await call.send(body).expect(401);
      expect(fixture.agentMessages).toEqual([]);
      expect(fixture.commands).toEqual([]);
    },
  );

  it('rejects body tampering without executing any business logic', async () => {
    const body = JSON.stringify(fixture.payload());
    await request(fixture.app.getHttpServer())
      .post('/api/bot/webhook')
      .type('json')
      .set('X-Signature-Ed25519', signWebhookBody(body))
      .set('X-Signature-Timestamp', QQ_TEST_TIMESTAMP)
      .send(body.replace('hello', '/TTS tampered'))
      .expect(401);
    expect(fixture.commands).toEqual([]);
    expect(fixture.agentMessages).toEqual([]);
  });

  it('does not treat plain_token in a dispatch as an unsigned challenge', async () => {
    await request(fixture.app.getHttpServer())
      .post('/api/bot/webhook')
      .send({
        op: 0,
        d: { plain_token: QQ_TEST_TOKEN, event_ts: QQ_TEST_TIMESTAMP },
      })
      .expect(401);
  });

  it.each([
    { op: 0, d: {} },
    { op: 0, t: 'GROUP_AT_MESSAGE_CREATE', d: {} },
    {
      op: 0,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: '1', group_openid: '1', content: 123 },
    },
    { op: 1, t: 'GROUP_AT_MESSAGE_CREATE', d: {} },
  ])('rejects malformed signed events before ACK: %j', async (body) => {
    await fixture.signedPost(JSON.stringify(body)).expect(400);
    expect(fixture.agentMessages).toEqual([]);
    expect(fixture.commands).toEqual([]);
  });

  it.each(['/api/ollama/models', '/api/comic/download/123456'])(
    'does not expose removed feature routes: %s',
    async (path) => {
      await request(fixture.app.getHttpServer()).get(path).expect(404);
    },
  );

  it('ACKs unsupported event types without dispatching them to the Agent', async () => {
    await fixture
      .signedPost(JSON.stringify({ op: 0, t: 'GROUP_ADD_ROBOT', d: {} }))
      .expect(200)
      .expect({ op: 12 });
    expect(fixture.commands).toEqual([]);
    expect(fixture.agentMessages).toEqual([]);
  });

  it('keeps GET distinct from the POST callback', async () => {
    await request(fixture.app.getHttpServer())
      .get('/api/bot/webhook')
      .expect(404);
    await request(fixture.app.getHttpServer())
      .get('/api/bot/test')
      .expect(200)
      .expect('Bot !');
  });
});
