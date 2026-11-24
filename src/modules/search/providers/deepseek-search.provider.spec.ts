import { jest } from '@jest/globals';
import { of } from 'rxjs';
import { DeepSeekSearchProvider } from './deepseek-search.provider.js';

describe('DeepSeekSearchProvider', () => {
  it('uses the Search API and maps summaries and metadata', async () => {
    const post = jest.fn().mockReturnValue(
      of({
        data: {
          results: [
            {
              title: 'DeepSeek Search',
              url: 'https://example.com/deepseek',
              snippet: 'Snippet',
              summary: 'Summary',
              site_name: 'Example',
              date: '2026-01-01T00:00:00Z',
              rerank_score: 2.4,
            },
          ],
        },
      }),
    );
    const provider = new DeepSeekSearchProvider(
      { post } as never,
      {
        get: (key: string) =>
          ({
            'deepseek.apiKey': 'test-key',
            'search.deepseek.baseUrl': 'https://api.deepseek.com',
            'search.deepseek.timeoutMs': 4000,
          })[key],
      } as never,
    );

    await expect(
      provider.search({
        query: 'DeepSeek Search',
        count: 3,
        originalQuestion: 'What is DeepSeek Search?',
      }),
    ).resolves.toEqual([
      {
        title: 'DeepSeek Search',
        url: 'https://example.com/deepseek',
        snippet: 'Snippet',
        summary: 'Summary',
        source: 'Example',
        publishedAt: '2026-01-01T00:00:00Z',
        score: 2.4,
      },
    ]);
    expect(post).toHaveBeenCalledWith(
      'https://api.deepseek.com/v1/tools/search',
      expect.objectContaining({
        query: 'DeepSeek Search',
        count: 3,
        ori_question: 'What is DeepSeek Search?',
        need_content: false,
      }),
      expect.objectContaining({ timeout: 4000 }),
    );
  });
});
