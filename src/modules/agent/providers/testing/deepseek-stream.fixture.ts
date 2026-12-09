import { ConfigService } from '@nestjs/config';
import { Readable } from 'node:stream';
import { of } from 'rxjs';
import { DeepSeekProvider } from '../deepseek.provider.js';
import { AgentModelService } from '../../models/agent-model.service.js';
import { AgentRequestRetryService } from '../agent-request-retry.service.js';

export const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
export const delta = (value: Record<string, unknown>) =>
  event({ choices: [{ index: 0, delta: value }] });
export const finish = (reason = 'stop') =>
  event({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
export const done = 'data: [DONE]\n\n';
export const successfulStream = (content = '完整答案') =>
  Readable.from([delta({ content }), finish(), done]);
export const transportFailure = () =>
  Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
export const flushStream = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

export function createStreamingProvider(source: () => Readable) {
  const bodies: Array<Record<string, unknown>> = [];
  const configs: Array<Record<string, unknown>> = [];
  const config = new ConfigService({
    deepseek: {
      apiKey: 'test-key',
      baseUrl: 'https://example.com',
      model: 'deepseek-v4-pro',
      timeoutMs: 1_000,
    },
    agent: {
      requestMaxRetries: 2,
      requestRetryBaseDelayMs: 20,
      requestRetryMaxDelayMs: 80,
    },
  });
  const provider = new DeepSeekProvider(
    {
      post: (
        _url: string,
        body: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => {
        bodies.push(structuredClone(body));
        configs.push(options);
        return of({ data: source() });
      },
    } as never,
    config,
    new AgentModelService(config),
    new AgentRequestRetryService(config),
  );
  return { provider, bodies, configs };
}
