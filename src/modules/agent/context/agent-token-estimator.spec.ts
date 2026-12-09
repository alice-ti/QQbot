import {
  estimateTextTokens,
  truncateTextToTokens,
} from './agent-token-estimator.js';

describe('truncateTextToTokens', () => {
  it.each([0, 1, 10, 25, 80])(
    'includes the truncation marker in the token budget of %s',
    (budget) => {
      const truncated = truncateTextToTokens('a'.repeat(1000), budget);
      expect(estimateTextTokens(truncated)).toBeLessThanOrEqual(budget);
      if (budget >= 25) {
        expect(truncated).toContain('消息因上下文预算被截断');
      }
    },
  );

  it('preserves full Unicode code points at truncation boundaries', () => {
    const truncated = truncateTextToTokens('😀'.repeat(1000), 50);
    expect(estimateTextTokens(truncated)).toBeLessThanOrEqual(50);
    expect(truncated.replaceAll('😀', '')).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(truncated).toContain('消息因上下文预算被截断');
  });

  it('keeps text unchanged when it already fits', () => {
    expect(truncateTextToTokens('你好 😀', 100)).toBe('你好 😀');
  });
});
