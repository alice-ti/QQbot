export interface AgentJsonSchema {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  properties?: Record<string, AgentJsonSchema>;
  required?: string[];
  enum?: string[];
  items?: AgentJsonSchema;
  additionalProperties?: boolean;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: AgentJsonSchema;
}

export interface AgentToolContext {
  sessionKey: string;
  groupOpenid?: string;
  messageId: string;
  userOpenid?: string;
  sendTts?: (text: string, voiceId?: string) => Promise<void>;
  signal?: AbortSignal;
  traceId?: string;
}

export type AgentToolErrorCode =
  | 'INVALID_ARGS'
  | 'UNKNOWN_TOOL'
  | 'UPSTREAM_ERROR'
  | 'TOOL_TIMEOUT'
  | 'NOT_AVAILABLE'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface AgentToolError {
  code: AgentToolErrorCode;
  message: string;
  retryable?: boolean;
  details?: unknown;
}

export interface AgentToolResult {
  content: string;
  isError?: boolean;
  error?: AgentToolError;
}

export interface AgentTool {
  definition: AgentToolDefinition;
  // Pure synchronous scheduling metadata; only true permits concurrent calls.
  // Kept outside definition so it is never included in the model's schema.
  isConcurrencySafe?(args: unknown): boolean;
  execute(args: unknown, context: AgentToolContext): Promise<AgentToolResult>;
}
