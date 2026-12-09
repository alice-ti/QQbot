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

export interface AgentCompletionOptions {
  model?: string;
  maxTokens?: number;
  toolChoice?: 'auto' | 'none';
  signal?: AbortSignal;
}

export interface AgentCompletion {
  message: AgentMessage;
  finishReason?: string;
  usage?: AgentUsage;
}
