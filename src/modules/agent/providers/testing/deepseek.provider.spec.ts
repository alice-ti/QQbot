import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { of, throwError } from 'rxjs';
import { DeepSeekProvider } from '../deepseek.provider.js';
import { AgentRequestRetryService } from '../agent-request-retry.service.js';
import { AgentModelService } from '../../models/agent-model.service.js';
import type {
  AgentMessage,
  AgentToolDefinition,
} from '../../interfaces/index.js';
import type { AgentCompletionOptions } from '../../interfaces/agent-message.interface.js';

describe('DeepSeekProvider', () => {
  let originalModel: string | undefined;

  beforeEach(() => {
    originalModel = process.env['deepseek.model'];
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (originalModel === undefined) delete process.env['deepseek.model'];
    else process.env['deepseek.model'] = originalModel;
  });

  const createConfig = () =>
    new ConfigService({
      deepseek: {
        apiKey: 'test-key',
        baseUrl: 'https://api.example.com',
        model: 'test-model',
        modelProfiles: {
          'test-model': {
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_000,
          },
          'other-model': {
            contextWindowTokens: 64_000,
            maxOutputTokens: 8_000,
          },
        },
        timeoutMs: 1000,
      },
    });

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
          completion_tokens_details: { reasoning_tokens: 2 },
          total_tokens: 16,
          prompt_cache_hit_tokens: 3,
          prompt_cache_miss_tokens: 9,
        },
      },
    };
    const config = createConfig();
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
      config,
      new AgentModelService(config),
    );

    const result = await provider.complete(
      [{ role: 'user', content: 'hello' }],
      [],
      { maxTokens: 128, signal: controller.signal },
    );

    expect(result.usage).toEqual({
      promptTokens: 12,
      completionTokens: 4,
      reasoningTokens: 2,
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

  it.each([
    { toolChoice: undefined, expected: 'auto' },
    { toolChoice: 'none' as const, expected: 'none' },
  ])(
    'uses $expected tool choice and preserves completed tool exchanges',
    async ({ toolChoice, expected }) => {
      const calls: unknown[] = [];
      const controller = new AbortController();
      const configs: unknown[] = [];
      const config = createConfig();
      const provider = new DeepSeekProvider(
        {
          post: (_url: string, body: unknown, config: unknown) => {
            calls.push(body);
            configs.push(config);
            return of({
              data: {
                choices: [
                  { message: { role: 'assistant', content: '搜索结果总结' } },
                ],
              },
            });
          },
        } as never,
        config,
        new AgentModelService(config),
      );
      const messages: AgentMessage[] = [
        { role: 'user', content: '搜索一下' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'search-1',
              type: 'function',
              function: { name: 'web_search', arguments: '{}' },
            },
          ],
        },
        {
          role: 'tool',
          content: '搜索结果',
          tool_call_id: 'search-1',
          name: 'web_search',
        },
      ];
      const tools: AgentToolDefinition[] = [
        {
          name: 'web_search',
          description: '搜索网页',
          parameters: { type: 'object' },
        },
      ];

      await provider.complete(messages, tools, {
        toolChoice,
        maxTokens: 128,
        signal: controller.signal,
      });

      expect(calls[0]).toEqual({
        model: 'test-model',
        messages,
        temperature: 0.7,
        max_tokens: 128,
        tools: [{ type: 'function', function: tools[0] }],
        tool_choice: expected,
      });
      expect(configs[0]).toEqual(
        expect.objectContaining({ signal: controller.signal }),
      );
    },
  );

  it('resolves the current configured model for every standalone completion', async () => {
    const config = createConfig();
    const models: string[] = [];
    const bodies: unknown[] = [];
    const provider = new DeepSeekProvider(
      {
        post: (_url: string, body: { model: string }) => {
          models.push(body.model);
          bodies.push(body);
          return of({
            data: {
              choices: [{ message: { role: 'assistant', content: 'ok' } }],
            },
          });
        },
      } as never,
      config,
      new AgentModelService(config),
    );

    await provider.complete([{ role: 'user', content: 'first' }], []);
    config.set('deepseek.model', 'other-model');
    await provider.complete([{ role: 'user', content: 'second' }], []);

    expect(models).toEqual(['test-model', 'other-model']);
    for (const body of bodies) {
      expect(body).not.toHaveProperty('max_tokens');
    }
  });

  it('keeps an explicit model snapshot even if a later configuration has no valid profile', async () => {
    const config = createConfig();
    const bodies: unknown[] = [];
    const models = new AgentModelService(config);
    const selected = models.resolve();
    const provider = new DeepSeekProvider(
      {
        post: (_url: string, body: unknown) => {
          bodies.push(body);
          return of({
            data: {
              choices: [{ message: { role: 'assistant', content: 'ok' } }],
            },
          });
        },
      } as never,
      config,
      models,
    );
    config.set('deepseek.model', 'unknown-model');

    await provider.complete(
      [{ role: 'user', content: 'finish earlier request' }],
      [],
      { model: selected.model, maxTokens: 200 },
    );

    expect(bodies).toEqual([
      {
        model: 'test-model',
        messages: [{ role: 'user', content: 'finish earlier request' }],
        temperature: 0.7,
        max_tokens: 200,
      },
    ]);
  });

  it('rejects an unknown model profile before starting HTTP after a runtime switch', async () => {
    const config = createConfig();
    let calls = 0;
    const models = new AgentModelService(config);
    const provider = new DeepSeekProvider(
      {
        post: () => {
          calls += 1;
          return of({ data: {} });
        },
      } as never,
      config,
      models,
    );
    config.set('deepseek.model', 'unknown-model');

    await expect(
      provider.complete([{ role: 'user', content: 'hello' }], []),
    ).rejects.toThrow('unknown-model');
    expect(calls).toBe(0);
  });

  it.each([undefined, 'none', 'low', 'high', 'max'] as const)(
    'forwards explicit reasoning effort %s without adding an output cap',
    async (reasoningEffort) => {
      const config = createConfig();
      const bodies: unknown[] = [];
      const provider = new DeepSeekProvider(
        {
          post: (_url: string, body: unknown) => {
            bodies.push(body);
            return of({
              data: {
                choices: [{ message: { role: 'assistant', content: 'ok' } }],
              },
            });
          },
        } as never,
        config,
        new AgentModelService(config),
      );
      await provider.complete([{ role: 'user', content: 'hello' }], [], {
        reasoningEffort,
      });
      expect(bodies[0]).not.toHaveProperty('max_tokens');
      if (reasoningEffort) {
        expect(bodies[0]).toHaveProperty('reasoning_effort', reasoningEffort);
      } else {
        expect(bodies[0]).not.toHaveProperty('reasoning_effort');
      }
    },
  );

  it.each(['transport', 'empty choices'])(
    'retries %s with the same model, effort, and message snapshot',
    async (failureKind) => {
      jest.useFakeTimers();
      const config = createConfig();
      const bodies: unknown[] = [];
      const options: AgentCompletionOptions = { reasoningEffort: 'low' };
      const provider = new DeepSeekProvider(
        {
          post: (_url: string, body: unknown) => {
            bodies.push(structuredClone(body));
            if (bodies.length === 1) {
              config.set('deepseek.model', 'other-model');
              options.reasoningEffort = 'max';
              return failureKind === 'transport'
                ? throwError(() =>
                    Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
                  )
                : of({ data: { choices: [] } });
            }
            return of({
              data: {
                choices: [{ message: { role: 'assistant', content: 'ok' } }],
              },
            });
          },
        } as never,
        config,
        new AgentModelService(config),
        new AgentRequestRetryService(config),
      );
      const completion = provider.complete(
        [{ role: 'user', content: 'hello' }],
        [],
        options,
      );
      await jest.advanceTimersByTimeAsync(250);
      await expect(completion).resolves.toMatchObject({
        message: { content: 'ok' },
      });
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toEqual(bodies[1]);
      expect(bodies[1]).toMatchObject({
        model: 'test-model',
        reasoning_effort: 'low',
      });
      expect(bodies[1]).not.toHaveProperty('max_tokens');
    },
  );

  it.each(['length', 'content_filter'])(
    'returns a %s response without retrying an empty message',
    async (finishReason) => {
      const config = createConfig();
      let calls = 0;
      const provider = new DeepSeekProvider(
        {
          post: () => {
            calls += 1;
            return of({
              data: {
                choices: [
                  {
                    message: { role: 'assistant', content: null },
                    finish_reason: finishReason,
                  },
                ],
              },
            });
          },
        } as never,
        config,
        new AgentModelService(config),
        new AgentRequestRetryService(config),
      );
      await expect(
        provider.complete([{ role: 'user', content: 'hello' }], []),
      ).resolves.toMatchObject({ finishReason });
      expect(calls).toBe(1);
    },
  );

  it('honors an expired deadline before starting HTTP, including without a retry service', async () => {
    const config = createConfig();
    let calls = 0;
    const provider = new DeepSeekProvider(
      {
        post: () => {
          calls += 1;
          return of({ data: {} });
        },
      } as never,
      config,
      new AgentModelService(config),
    );
    await expect(
      provider.complete([{ role: 'user', content: 'hello' }], [], {
        deadlineAt: 0,
      }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(calls).toBe(0);
  });
});
