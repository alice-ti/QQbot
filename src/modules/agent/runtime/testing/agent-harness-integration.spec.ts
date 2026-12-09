import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import { ConversationMemoryCheckpointService } from '../../memory/conversation-memory-checkpoint.service.js';
import type {
  AgentCompletionOptions,
  AgentMessage,
  AgentProvider,
} from '../../interfaces/index.js';
import type { AgentFollowUp } from '../agent-follow-up.js';
import {
  createHarness,
  deferred,
  harnessConfig,
} from './agent-harness.fixture.js';
import { toolCompletion } from './agent.fixture.js';

describe('Agent harness integration', () => {
  let harnesses: ReturnType<typeof createHarness>[];
  let directories: string[];
  let logs: Array<Record<string, unknown>>;

  beforeEach(() => {
    harnesses = [];
    directories = [];
    logs = [];
    jest.spyOn(Logger.prototype, 'log').mockImplementation((value) => {
      logs.push(JSON.parse(value as string) as Record<string, unknown>);
    });
  });

  afterEach(async () => {
    await Promise.all(harnesses.map((harness) => harness.memory.flush()));
    jest.restoreAllMocks();
    await Promise.all(
      directories.map((directory) =>
        rm(directory, { recursive: true, force: true }),
      ),
    );
  });

  const create = (
    provider: AgentProvider,
    options: Parameters<typeof createHarness>[1] = {},
  ) => {
    const harness = createHarness(provider, options);
    harnesses.push(harness);
    return harness;
  };

  const request = {
    scope: 'user' as const,
    userOpenid: 'private-user',
    messageId: 'original-message',
    content: '请处理当前任务',
  };
  const sessionKey = 'qqbot:harness-app:user:private-user';

  it.each([
    'length',
    'max_tokens',
    'content_filter',
    'aborted',
    'insufficient_system_resource',
  ])(
    'does not execute tool calls from a completion ending with %s',
    async (finishReason) => {
      let executed = 0;
      let modelRequests = 0;
      const harness = create({
        complete: async () => {
          modelRequests += 1;
          const completion = toolCompletion(
            'partial-tool',
            '{}',
            'side_effect',
          );
          completion.message.content = '已生成的部分正文';
          return { ...completion, finishReason };
        },
      });
      harness.registry.register({
        definition: {
          name: 'side_effect',
          description: 'Must not execute incomplete calls',
          parameters: { type: 'object' },
        },
        execute: async () => {
          executed += 1;
          return { content: 'done' };
        },
      });

      const reply = await harness.agent.reply(request);

      expect(executed).toBe(0);
      expect(modelRequests).toBe(1);
      if (finishReason === 'content_filter') {
        expect(reply).not.toContain('已生成的部分正文');
        expect(harness.trace.getStatus(sessionKey)?.status).toBe('filtered');
      } else {
        expect(reply).toContain('已生成的部分正文');
        expect(harness.trace.getStatus(sessionKey)?.status).toBe('incomplete');
      }
      expect(harness.memory.get(sessionKey).messages).toEqual([
        { role: 'user', content: request.content },
        { role: 'assistant', content: reply },
      ]);
    },
  );

  it('isolates simultaneous sessions model and thinking selections and forwards the task deadline', async () => {
    const requests: Array<{
      content: string;
      options?: AgentCompletionOptions;
    }> = [];
    const harness = create({
      complete: async (messages, _tools, options) => {
        requests.push({ content: messages.at(-1)!.content!, options });
        return {
          message: { role: 'assistant', content: '完成' },
          finishReason: 'stop',
        };
      },
    });
    harness.settings.setModel(sessionKey, 'secondary-model');
    harness.settings.setEffort(sessionKey, 'max');
    const otherKey = 'qqbot:harness-app:user:another-user';
    harness.settings.setEffort(otherKey, 'none');
    const deadlineAt = Date.now() + 60_000;

    await Promise.all([
      harness.agent.reply({ ...request, content: 'private task', deadlineAt }),
      harness.agent.reply({
        ...request,
        userOpenid: 'another-user',
        messageId: 'another-message',
        content: 'another task',
        deadlineAt,
      }),
    ]);

    expect(
      requests.find((entry) => entry.content === 'private task')?.options,
    ).toMatchObject({
      model: 'secondary-model',
      reasoningEffort: 'max',
      deadlineAt,
    });
    expect(
      requests.find((entry) => entry.content === 'another task')?.options,
    ).toMatchObject({
      model: 'primary-model',
      reasoningEffort: 'none',
      deadlineAt,
    });
    expect(
      requests.every((entry) => entry.options?.maxTokens === undefined),
    ).toBe(true);
  });

  it('keeps a request snapshot when its tool changes the settings for the next request', async () => {
    const requests: AgentCompletionOptions[] = [];
    const harness = create({
      complete: async (_messages, _tools, options) => {
        requests.push(options!);
        return requests.length === 1
          ? toolCompletion('settings-change', '{}')
          : { message: { role: 'assistant', content: '完成' } };
      },
    });
    harness.settings.setEffort(sessionKey, 'max');
    harness.registry.register({
      definition: {
        name: 'test_tool',
        description: 'Changes the next turn selection',
        parameters: { type: 'object' },
      },
      execute: async () => {
        harness.settings.setModel(sessionKey, 'secondary-model');
        harness.settings.setEffort(sessionKey, 'low');
        return { content: 'evidence' };
      },
    });

    await harness.agent.reply(request);
    await harness.agent.reply({ ...request, messageId: 'next-message' });

    expect(
      requests.map(({ model, reasoningEffort }) => ({
        model,
        reasoningEffort,
      })),
    ).toEqual([
      { model: 'primary-model', reasoningEffort: 'max' },
      { model: 'primary-model', reasoningEffort: 'max' },
      { model: 'secondary-model', reasoningEffort: 'low' },
    ]);
    const toolEvent = logs.find((entry) => entry.event === 'agent.tool.result');
    expect(toolEvent?.traceId).toEqual(expect.any(String));
    expect(toolEvent?.traceId).toBe(
      logs.find((entry) => entry.event === 'agent.turn.started')?.traceId,
    );
  });

  it('merges pending follow-ups only at the next model boundary and saves the combined question', async () => {
    const pending: AgentFollowUp[] = [];
    const takeFollowUp = jest.fn(() => pending.splice(0));
    const started = deferred<void>();
    const release = deferred<{ content: string }>();
    const requests: AgentMessage[][] = [];
    const harness = create({
      complete: async (messages) => {
        requests.push(structuredClone(messages));
        return requests.length === 1
          ? toolCompletion('waiting', '{}')
          : { message: { role: 'assistant', content: '按补充条件完成' } };
      },
    });
    harness.registry.register({
      definition: {
        name: 'test_tool',
        description: 'Wait for evidence',
        parameters: { type: 'object' },
      },
      execute: () => {
        started.resolve();
        return release.promise;
      },
    });
    const reply = harness.agent.reply({ ...request, takeFollowUp });
    await started.promise;
    pending.push({ messageId: 'extra-1', content: '只看今年的资料' });

    expect(takeFollowUp).toHaveBeenCalledTimes(1);
    expect(requests[0].at(-1)?.content).toBe(request.content);
    release.resolve({ content: 'collected evidence' });
    await expect(reply).resolves.toBe('按补充条件完成');

    expect(takeFollowUp).toHaveBeenCalledTimes(2);
    const combined = harness.memory.get(sessionKey).messages[0].content!;
    expect(combined).toContain(request.content);
    expect(combined).toContain('只看今年的资料');
    expect(
      requests[1].findLast((message) => message.role === 'user')?.content,
    ).toBe(combined);
    expect(requests[1].at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'waiting',
    });
    expect(harness.historyWrites[0].userContent).toBe(combined);
  });

  it('joins the actual runtime trace without including chat text or thinking content', async () => {
    const privateAnswer = '仅用于用户的私密答复';
    const privateThought = '不应记录的内部思考';
    const harness = create({
      complete: async () => ({
        message: {
          role: 'assistant',
          content: privateAnswer,
          reasoning_content: privateThought,
        },
        finishReason: 'stop',
        usage: {
          promptTokens: 5,
          completionTokens: 15,
          reasoningTokens: 10,
          totalTokens: 20,
        },
      }),
    });

    await harness.agent.reply({ ...request, traceId: 'integration-task-id' });

    const traceEvents = logs.filter((entry) =>
      String(entry.event).startsWith('agent.turn.'),
    );
    expect(traceEvents.map((entry) => entry.event)).toEqual(
      expect.arrayContaining([
        'agent.turn.started',
        'agent.turn.phase',
        'agent.turn.finished',
      ]),
    );
    expect(
      traceEvents.filter((entry) => entry.event === 'agent.turn.finished'),
    ).toHaveLength(1);
    expect(
      traceEvents.every((entry) => entry.traceId === 'integration-task-id'),
    ).toBe(true);
    for (const secret of [
      request.content,
      request.userOpenid,
      request.messageId,
      privateAnswer,
      privateThought,
    ]) {
      expect(JSON.stringify(logs)).not.toContain(secret);
    }
    expect(harness.trace.getStatus(sessionKey)).toMatchObject({
      traceId: 'integration-task-id',
      model: 'primary-model',
      status: 'completed',
    });
  });

  it('restores a live checkpoint before preparing runtime context and clears it with the conversation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qq-harness-checkpoint-'));
    directories.push(directory);
    const config = harnessConfig({ storageDir: directory });
    const store = new ConversationMemoryCheckpointService(config);
    const memory = new ConversationMemoryService(config, store);
    await store.write(sessionKey, {
      version: 1,
      lastAccess: Date.now(),
      summary: '之前确认周五发布',
      messages: [
        { role: 'user', content: '发布时间定在周五' },
        { role: 'assistant', content: '已确认周五发布' },
      ],
    });
    const harness = create(
      {
        complete: async (messages) => {
          expect(
            messages.some((message) =>
              message.content?.includes('之前确认周五发布'),
            ),
          ).toBe(true);
          expect(messages).toContainEqual({
            role: 'user',
            content: '发布时间定在周五',
          });
          return { message: { role: 'assistant', content: '周五发布' } };
        },
      },
      { config, memory },
    );

    await expect(
      harness.agent.reply({ ...request, content: '之前决定什么时候发布？' }),
    ).resolves.toBe('周五发布');
    await harness.agent.clearSession(request.userOpenid, undefined, 'user');
    await memory.flush();
    await expect(store.read(sessionKey)).resolves.toBeUndefined();
    expect(memory.get(sessionKey).messages).toEqual([]);
  });

  it('propagates checkpoint deletion failure from explicit clearing and prevents same-process restoration', async () => {
    const config = harnessConfig();
    const failure = new Error('checkpoint deletion denied');
    const read = jest.fn(async () => ({
      version: 1,
      lastAccess: Date.now(),
      messages: [{ role: 'user', content: 'stale private question' }],
    }));
    const checkpoints = {
      read,
      write: async () => {},
      clear: async () => {
        throw failure;
      },
      flush: async () => {},
    } as unknown as ConversationMemoryCheckpointService;
    const memory = new ConversationMemoryService(config, checkpoints);
    const harness = create(
      {
        complete: async () => ({
          message: { role: 'assistant', content: 'unused' },
        }),
      },
      { config, memory },
    );
    memory.append(sessionKey, {
      role: 'user',
      content: 'stale private question',
    });
    await expect(
      harness.agent.clearSession(request.userOpenid, undefined, 'user'),
    ).rejects.toBe(failure);
    await memory.restore(sessionKey);
    expect(read).not.toHaveBeenCalled();
    expect(memory.get(sessionKey).messages).toEqual([]);
  });
});
