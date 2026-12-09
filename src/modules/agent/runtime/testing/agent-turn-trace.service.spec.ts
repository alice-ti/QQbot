import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentTurnTraceService } from '../agent-turn-trace.service.js';
import type { AgentTurnTraceMetadata } from '../agent-turn-trace.service.js';

describe('AgentTurnTraceService', () => {
  let now: number;
  let logs: Record<string, unknown>[];

  beforeEach(() => {
    now = 10_000;
    logs = [];
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.spyOn(Logger.prototype, 'log').mockImplementation((message) => {
      logs.push(JSON.parse(message as string) as Record<string, unknown>);
    });
  });

  afterEach(() => jest.restoreAllMocks());

  const createService = (settings: Record<string, unknown> = {}) =>
    new AgentTurnTraceService(new ConfigService({ agent: settings }));

  it('joins start, phases, and one terminal event without logging message or session identifiers', () => {
    const service = createService();
    const traceId = service.begin(
      'private-sensitive-session',
      'sensitive-message',
      'task-1',
    );
    now += 20;
    service.phase(traceId, 'model', {
      model: 'deepseek-v4-pro',
      round: 1,
      remainingDeadlineMs: 90_000,
    });
    now += 100;
    service.finish(traceId, 'completed', {
      finishReason: 'stop',
      reasoningTokens: 25,
      completionTokens: 40,
    });
    now += 500;

    expect(logs.map((entry) => entry.event)).toEqual([
      'agent.turn.started',
      'agent.turn.phase',
      'agent.turn.finished',
    ]);
    expect(logs[2]).toMatchObject({
      traceId,
      elapsedMs: 120,
      model: 'deepseek-v4-pro',
      reasoningTokens: 25,
      finishReason: 'stop',
    });
    expect(JSON.stringify(logs)).not.toContain('sensitive');
    expect(service.getStatus('private-sensitive-session')).toEqual({
      traceId,
      phase: 'model',
      status: 'completed',
      model: 'deepseek-v4-pro',
      elapsedMs: 120,
      startedAt: 10_000,
      finishedAt: 10_120,
    });
  });

  it('drops accidental content, credential, unknown, and non-finite metadata', () => {
    const service = createService();
    const id = service.begin('session', 'message');
    const unsafe = {
      model: 'deepseek-v4-pro',
      content: 'private chat text',
      reasoning_content: 'private reasoning',
      apiKey: 'secret credential',
      causeCode: 'error containing secrets and spaces',
      queueWaitMs: Infinity,
      reasoningTokens: 0,
    } as AgentTurnTraceMetadata;

    service.phase(id, 'tools', unsafe);

    expect(logs[1]).toMatchObject({
      model: 'deepseek-v4-pro',
      reasoningTokens: 0,
    });
    for (const field of [
      'content',
      'reasoning_content',
      'apiKey',
      'causeCode',
      'queueWaitMs',
    ]) {
      expect(logs[1]).not.toHaveProperty(field);
    }
    expect(service.getStatus('session')).not.toHaveProperty('reasoningTokens');
  });

  it('keeps the newest turn for one session and other sessions independent', () => {
    const service = createService();
    const old = service.begin('group:a:user:one', 'old');
    const other = service.begin('group:b:user:one', 'other');
    now += 1;
    const current = service.begin('group:a:user:one', 'new');
    service.phase(current, 'archiving');
    service.finish(old, 'cancelled');

    expect(service.getStatus('group:a:user:one')).toMatchObject({
      traceId: current,
      phase: 'archiving',
      status: 'running',
    });
    expect(service.getStatus('group:b:user:one')?.traceId).toBe(other);
    expect(service.getStatus('private:user:one')).toBeUndefined();
  });

  it('does not reopen or emit duplicate terminal events when transport work arrives later', () => {
    const service = createService();
    const id = service.begin('session', 'message', 'task-id');
    expect(service.begin('session', 'message', 'task-id')).toBe(id);
    service.finish(id, 'filtered', { finishReason: 'content_filter' });
    service.phase(id, 'sending');
    service.finish(id, 'completed');

    expect(logs).toHaveLength(2);
    expect(service.getStatus('session')?.status).toBe('filtered');
  });

  it('expires status by last phase activity and evicts completed entries before running ones', () => {
    const service = createService({ turnTraceTtlMs: 100, maxTurnTraces: 2 });
    const active = service.begin('active', 'message');
    const finished = service.begin('finished', 'message');
    service.finish(finished, 'failed', { errorCode: 'ECONNRESET' });
    service.begin('new', 'message');
    expect(service.getStatus('active')?.traceId).toBe(active);
    expect(service.getStatus('finished')).toBeUndefined();
    now += 80;
    service.phase(active, 'tools');
    now += 30;

    expect(service.getStatus('new')).toBeUndefined();
    expect(service.getStatus('active')?.phase).toBe('tools');
    now += 71;
    expect(service.getStatus('active')).toBeUndefined();
  });

  it.each([0, -1, NaN, Infinity, '100'])(
    'rejects invalid trace settings %p',
    (value) => {
      expect(() => createService({ turnTraceTtlMs: value })).toThrow(
        'turnTraceTtlMs',
      );
      expect(() => createService({ maxTurnTraces: value })).toThrow(
        'maxTurnTraces',
      );
    },
  );

  it('rejects a trace capacity above the in-memory bound', () => {
    expect(() => createService({ maxTurnTraces: 1001 })).toThrow(
      'must not exceed',
    );
  });
});
