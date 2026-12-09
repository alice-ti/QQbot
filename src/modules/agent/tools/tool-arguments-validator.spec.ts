import type { AgentJsonSchema } from '../interfaces/agent-tool.interface.js';
import {
  assertToolSchema,
  validateToolArguments,
} from './tool-arguments-validator.js';

describe('tool argument validation', () => {
  const schema: AgentJsonSchema = {
    type: 'object',
    required: ['items'],
    additionalProperties: false,
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: {
          type: 'object',
          required: ['name', 'count'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 2 },
            count: { type: 'integer', minimum: 1, maximum: 5 },
            kind: { type: 'string', enum: ['read', 'write'] },
          },
        },
      },
    },
  };

  it('validates nested arrays and Unicode text without coercing or changing input', () => {
    const value = { items: [{ name: '😀中', count: 2, kind: 'read' }] };
    const original = structuredClone(value);
    assertToolSchema(schema);
    expect(validateToolArguments(schema, value)).toEqual([]);
    expect(value).toEqual(original);
  });

  it.each([
    [{}, '$/items', 'required'],
    [{ items: [] }, '$/items', 'minItems'],
    [{ items: [{ name: 'x', count: '2' }] }, '$/items/0/count', 'type'],
    [{ items: [{ name: '', count: 0 }] }, '$/items/0/count', 'minimum'],
    [{ items: [{ name: 'long', count: 6 }] }, '$/items/0/name', 'maxLength'],
    [
      { items: [{ name: 'x', count: 1, kind: 'delete' }] },
      '$/items/0/kind',
      'enum',
    ],
    [
      { items: [{ name: 'x', count: 1 }], privateKey: 'secret' },
      '$/privateKey',
      'additionalProperties',
    ],
  ])('reports precise constraint paths for %j', (value, path, keyword) => {
    const violations = validateToolArguments(schema, value);
    expect(violations).toContainEqual(
      expect.objectContaining({ path, keyword }),
    );
    expect(JSON.stringify(violations)).not.toContain('secret');
  });

  it('enforces maximum array size, minimum text length, and finite number bounds', () => {
    expect(
      validateToolArguments({ type: 'array', maxItems: 1 }, [1, 2])[0].keyword,
    ).toBe('maxItems');
    expect(
      validateToolArguments({ type: 'string', minLength: 1 }, '')[0].keyword,
    ).toBe('minLength');
    expect(
      validateToolArguments({ type: 'integer', maximum: 2 }, 3)[0].keyword,
    ).toBe('maximum');
    expect(validateToolArguments({ type: 'number' }, Infinity)[0].keyword).toBe(
      'type',
    );
    expect(validateToolArguments({ type: 'boolean' }, true)).toEqual([]);
  });

  it('rejects unsupported keywords at any schema depth instead of ignoring constraints', () => {
    expect(() =>
      assertToolSchema({
        type: 'string',
        pattern: '^safe$',
      } as AgentJsonSchema),
    ).toThrow('Unsupported tool schema keyword: pattern');
    expect(() =>
      assertToolSchema({
        type: 'array',
        items: { type: 'string', format: 'date' },
      } as unknown as AgentJsonSchema),
    ).toThrow('Unsupported tool schema keyword: format');
    expect(() => assertToolSchema({ type: 'string', maxLength: -1 })).toThrow(
      'non-negative integer',
    );
  });

  it('requires own properties and escapes property names in paths', () => {
    expect(
      validateToolArguments({ type: 'object', required: ['toString'] }, {}),
    ).toContainEqual(expect.objectContaining({ keyword: 'required' }));
    expect(
      validateToolArguments(
        { type: 'object', additionalProperties: false },
        { 'a/b~c': true },
      )[0].path,
    ).toBe('$/a~1b~0c');
  });
});
