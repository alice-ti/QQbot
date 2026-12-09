import type {
  AgentJsonSchema,
  AgentToolDefinition,
  AgentToolResult,
} from '../interfaces/agent-tool.interface.js';
import { toolErrorResult } from './tool-error-result.js';

export interface ToolArgumentViolation {
  path: string;
  keyword: string;
  message: string;
}

const TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
]);
const KEYWORDS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'enum',
  'items',
  'additionalProperties',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
]);
const COUNTS = ['minLength', 'maxLength', 'minItems', 'maxItems'] as const;

// Deliberately enforce only the declared AgentJsonSchema subset. Reject unknown
// keywords at registration so a constraint can never be silently ignored.
export function assertToolSchema(schema: AgentJsonSchema): void {
  const pending = [schema];
  const seen = new Set<AgentJsonSchema>();
  JSON.stringify(schema); // Reject cyclic declarations before exposing schemas.
  while (pending.length) {
    const node = pending.pop()!;
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error('Tool parameter schema must be an object');
    }
    if (seen.has(node)) continue;
    seen.add(node);
    for (const key of Object.keys(node)) {
      if (!KEYWORDS.has(key))
        throw new Error(`Unsupported tool schema keyword: ${key}`);
    }
    if (!TYPES.has(node.type)) throw new Error('Unsupported tool schema type');
    for (const key of COUNTS) {
      const value = node[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new Error(`Tool schema ${key} must be a non-negative integer`);
      }
    }
    for (const key of ['minimum', 'maximum'] as const) {
      if (node[key] !== undefined && !Number.isFinite(node[key])) {
        throw new Error(`Tool schema ${key} must be finite`);
      }
    }
    assertSchemaCollections(node);
    if (node.items) pending.push(node.items);
    if (node.properties) pending.push(...Object.values(node.properties));
  }
}

function assertSchemaCollections(node: AgentJsonSchema): void {
  if (node.description !== undefined && typeof node.description !== 'string') {
    throw new Error('Tool schema description must be a string');
  }
  for (const key of ['required', 'enum'] as const) {
    const values = node[key];
    if (
      values !== undefined &&
      (!Array.isArray(values) ||
        values.some((value) => typeof value !== 'string'))
    ) {
      throw new Error(`Tool schema ${key} must be an array of strings`);
    }
  }
  if (
    node.additionalProperties !== undefined &&
    typeof node.additionalProperties !== 'boolean'
  ) {
    throw new Error('Tool schema additionalProperties must be a boolean');
  }
  if (
    node.properties !== undefined &&
    (!node.properties ||
      typeof node.properties !== 'object' ||
      Array.isArray(node.properties))
  ) {
    throw new Error('Tool schema properties must be an object');
  }
  if (
    node.items !== undefined &&
    (!node.items || typeof node.items !== 'object' || Array.isArray(node.items))
  ) {
    throw new Error('Tool schema items must be an object');
  }
}

export function validateToolArguments(
  schema: AgentJsonSchema,
  args: unknown,
): ToolArgumentViolation[] {
  const violations: ToolArgumentViolation[] = [];
  const pending = [{ schema, value: args, path: '$' }];
  while (pending.length) {
    const entry = pending.pop()!;
    const { schema: node, value, path } = entry;
    if (!matchesType(node.type, value)) {
      violations.push({
        path,
        keyword: 'type',
        message: `must be ${node.type}`,
      });
      continue;
    }
    if (node.enum && !node.enum.includes(value as string)) {
      violations.push({
        path,
        keyword: 'enum',
        message: 'must be an allowed value',
      });
    }
    validateBounds(node, value, path, violations);
    if (Array.isArray(value) && node.items) {
      value.forEach((item, index) =>
        pending.push({
          schema: node.items!,
          value: item,
          path: `${path}/${index}`,
        }),
      );
    }
    if (node.type === 'object') {
      visitProperties(
        node,
        value as Record<string, unknown>,
        path,
        pending,
        violations,
      );
    }
  }
  return violations;
}

function matchesType(type: AgentJsonSchema['type'], value: unknown): boolean {
  if (type === 'array') return Array.isArray(value);
  if (type === 'object')
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer')
    return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number')
    return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

function validateBounds(
  schema: AgentJsonSchema,
  value: unknown,
  path: string,
  violations: ToolArgumentViolation[],
): void {
  const check = (keyword: string, failed: boolean, message: string) => {
    if (failed) violations.push({ path, keyword, message });
  };
  if (typeof value === 'string') {
    const length = Array.from(value).length;
    check('minLength', length < (schema.minLength ?? 0), 'is too short');
    check('maxLength', length > (schema.maxLength ?? Infinity), 'is too long');
  }
  if (typeof value === 'number') {
    check('minimum', value < (schema.minimum ?? -Infinity), 'is below minimum');
    check('maximum', value > (schema.maximum ?? Infinity), 'is above maximum');
  }
  if (Array.isArray(value)) {
    check(
      'minItems',
      value.length < (schema.minItems ?? 0),
      'has too few items',
    );
    check(
      'maxItems',
      value.length > (schema.maxItems ?? Infinity),
      'has too many items',
    );
  }
}

function visitProperties(
  schema: AgentJsonSchema,
  value: Record<string, unknown>,
  path: string,
  pending: Array<{ schema: AgentJsonSchema; value: unknown; path: string }>,
  violations: ToolArgumentViolation[],
): void {
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) {
      violations.push({
        path: `${path}/${pointer(key)}`,
        keyword: 'required',
        message: 'is required',
      });
    }
  }
  for (const key of Object.keys(value)) {
    const childPath = `${path}/${pointer(key)}`;
    if (schema.properties && Object.hasOwn(schema.properties, key)) {
      pending.push({
        schema: schema.properties[key],
        value: value[key],
        path: childPath,
      });
    } else if (schema.additionalProperties === false) {
      violations.push({
        path: childPath,
        keyword: 'additionalProperties',
        message: 'is not allowed',
      });
    }
  }
}

function pointer(value: string): string {
  return value.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function invalidToolArguments(
  definition: AgentToolDefinition,
  args: unknown,
): AgentToolResult | undefined {
  const details = validateToolArguments(definition.parameters, args);
  return details.length
    ? toolErrorResult('INVALID_ARGS', '工具参数不符合定义。', { details })
    : undefined;
}
