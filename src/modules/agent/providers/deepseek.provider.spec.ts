import { ConfigService } from '@nestjs/config';
import { of } from 'rxjs';
import { DeepSeekProvider } from './deepseek.provider.js';
import { AgentModelService } from '../models/agent-model.service.js';
import type { AgentMessage, AgentToolDefinition } from '../interfaces/index.js';

describe('DeepSeekProvider', () => {
  let originalModel: string | undefined;

  beforeEach(() => {
    originalModel = process.env['deepseek.model'];
  });

  afterEach(() => {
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
});
