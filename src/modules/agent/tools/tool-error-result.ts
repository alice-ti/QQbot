import type {
  AgentToolError,
  AgentToolErrorCode,
  AgentToolResult,
} from '../interfaces/agent-tool.interface.js';

export function toolErrorResult(
  code: AgentToolErrorCode,
  message: string,
  options: Pick<AgentToolError, 'retryable' | 'details'> & {
    content?: string;
  } = {},
): AgentToolResult {
  const error: AgentToolError = {
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.details === undefined ? {} : { details: options.details }),
  };
  return {
    content: options.content ?? JSON.stringify({ available: false, error }),
    isError: true,
    error,
  };
}
