export type AgentMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AgentToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface AgentMessage {
  role: AgentMessageRole;
  content: string | null;
  reasoning_content?: string;
  tool_calls?: AgentToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface AgentUsage {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
}

export type AgentReasoningEffort = 'none' | 'low' | 'high' | 'max';

export interface AgentCompletionOptions {
  model?: string;
  maxTokens?: number;
  toolChoice?: 'auto' | 'none';
  signal?: AbortSignal;
  reasoningEffort?: AgentReasoningEffort;
  deadlineAt?: number;
  onContentDelta?: (delta: string) => void | Promise<void>;
}

export interface AgentCompletion {
  message: AgentMessage;
  finishReason?: string;
  usage?: AgentUsage;
  firstTokenLatencyMs?: number;
}
