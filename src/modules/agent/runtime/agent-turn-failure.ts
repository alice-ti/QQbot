import type { AgentTurnTraceService } from './agent-turn-trace.service.js';

export function finishFailedAgentTurn(
  trace: AgentTurnTraceService | undefined,
  request: { signal?: AbortSignal; traceId?: string },
  error: unknown,
): void {
  const reason = request.signal?.aborted ? request.signal.reason : error;
  const record = reason as {
    code?: string;
    cause?: { code?: string };
    name?: string;
  };
  // DOMException can originate in another realm, so instanceof Error is not a
  // reliable way to recognize cancellation or a deadline.
  let status: 'cancelled' | 'timed-out' | 'failed' = 'failed';
  if (record?.name === 'AbortError') status = 'cancelled';
  if (record?.name === 'TimeoutError') status = 'timed-out';
  trace?.finish(request.traceId, status, {
    errorCode: record?.code ?? record?.name,
    causeCode: record?.cause?.code,
  });
}
