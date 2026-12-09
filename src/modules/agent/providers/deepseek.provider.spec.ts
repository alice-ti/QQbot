import { ConfigService } from '@nestjs/config';
import { DeepSeekProvider } from './deepseek.provider.js';

describe('DeepSeekProvider', () => {
  it('forwards output limits and exposes usage from the API response', async () => {
    const calls: unknown[] = [];
    const configs: unknown[] = [];
    const controller = new AbortController();
    const response = {
      data: {
        choices: [
          {
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 4,
          total_tokens: 16,
          prompt_cache_hit_tokens: 3,
          prompt_cache_miss_tokens: 9,
        },
      },
    };
    const provider = new DeepSeekProvider(
      {
        post: (_url: string, body: unknown, config: unknown) => {
          calls.push(body);
          configs.push(config);
          return {
            subscribe: (observer: { next: (value: unknown) => void }) => {
              observer.next(response);
            },
          };
        },
      } as never,
      new ConfigService({
        deepseek: {
          apiKey: 'test-key',
          baseUrl: 'https://api.example.com',
          model: 'test-model',
          timeoutMs: 1000,
        },
      }),
    );

    const result = await provider.complete(
      [{ role: 'user', content: 'hello' }],
      [],
      { maxTokens: 128, signal: controller.signal },
    );

    expect(result.usage).toEqual({
      promptTokens: 12,
      completionTokens: 4,
      totalTokens: 16,
      promptCacheHitTokens: 3,
      promptCacheMissTokens: 9,
    });
    expect(calls[0]).toEqual(
      expect.objectContaining({ model: 'test-model', max_tokens: 128 }),
    );
    expect(configs[0]).toEqual(
      expect.objectContaining({ signal: controller.signal }),
    );
  });
});
