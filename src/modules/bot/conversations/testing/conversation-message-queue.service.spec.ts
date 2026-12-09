import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { getBotConversationKey } from '../../events/bot-message-key.js';
import type { ConversationMessageContext } from '../conversation-message-queue.service.js';
import type { BotMessage } from '../../interfaces/bot-message.interface.js';
import {
  createQueue,
  deferred,
  flushTasks,
  message,
} from './conversation-message-queue.fixture.js';

describe('ConversationMessageQueueService', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
  );
  afterEach(() => jest.restoreAllMocks());

  it('merges same-session text before execution and replies using the latest original message', async () => {
    const { queue } = createQueue();
    const handled: BotMessage[] = [];
    const work = async (incoming: BotMessage) => {
      handled.push(incoming);
    };
    const first = queue.enqueue(message('one', '第一段'), work);
    const second = queue.enqueue(message('two', '第二段'), work);
    expect(first).toBe(second);
    expect(handled).toEqual([]);
    await expect(first).resolves.toEqual({ status: 'completed' });
    expect(handled).toHaveLength(1);
    expect(handled[0]).toMatchObject({
      id: 'two',
      content: '第一段\n\n第二段',
    });
    await queue.drain();
  });

  it('keeps queued command barriers between separate text batches', async () => {
    const { queue } = createQueue();
    const started = deferred();
    const finish = deferred();
    const handled: string[] = [];
    const work = async (incoming: BotMessage) => {
      handled.push(incoming.content);
      if (incoming.id === 'active') {
        started.resolve();
        await finish.promise;
      }
    };
    const active = queue.enqueue(message('active'), work);
    await started.promise;
    const requests = [
      queue.enqueue(message('one'), work),
      queue.enqueue(message('two'), work),
      queue.enqueue(message('command', '/EFFORT low'), work),
      queue.enqueue(message('three'), work),
      queue.enqueue(message('four'), work),
    ];
    finish.resolve();
    await Promise.all([active, ...requests]);
    expect(handled).toEqual([
      'active',
      'one\n\ntwo',
      '/EFFORT low',
      'three\n\nfour',
    ]);
  });

  it.each([
    '/STOP',
    '/CLEAR',
    '/NEW',
    '/MORE',
    '/TTS hello',
    '/MODEL',
    '/EFFORT low',
    '/UNKNOWN',
  ])('never merges %s into ordinary text', async (content) => {
    const { queue } = createQueue();
    const handled: string[] = [];
    const work = async (incoming: BotMessage) => {
      handled.push(incoming.content);
    };
    await Promise.all([
      queue.enqueue(message('one'), work),
      queue.enqueue(message('command', content), work),
      queue.enqueue(message('two'), work),
    ]);
    expect(handled).toEqual(['one', content, 'two']);
  });

  it.each([
    { referenceMessageId: 'quoted-message' },
    { embeddedContent: 'forwarded text' },
    { images: [{ url: 'https://example.com/image.png' }] },
    { hasAttachments: true },
  ])('keeps attachments or references separate: %p', async (overrides) => {
    const { queue } = createQueue();
    const handled: BotMessage[] = [];
    const work = async (incoming: BotMessage) => {
      handled.push(incoming);
    };
    await Promise.all([
      queue.enqueue(message('one'), work),
      queue.enqueue(message('protected', 'quoted', overrides), work),
      queue.enqueue(message('two'), work),
    ]);
    expect(handled.map((entry) => entry.id)).toEqual([
      'one',
      'protected',
      'two',
    ]);
    expect(handled[1]).toMatchObject(overrides);
  });

  it('does not merge the same member across groups or other members in the same group', async () => {
    const { queue } = createQueue();
    const handled: string[] = [];
    const work = async (incoming: BotMessage) => {
      handled.push(incoming.id);
    };
    await Promise.all([
      queue.enqueue(message('original'), work),
      queue.enqueue(
        message('other-member', 'hello', { userOpenid: 'user-2' }),
        work,
      ),
      queue.enqueue(
        message('other-group', 'hello', { peerId: 'group-2' }),
        work,
      ),
      queue.enqueue(
        message('private', 'hello', { scope: 'user', peerId: 'user-1' }),
        work,
      ),
    ]);
    expect(handled.sort()).toEqual([
      'original',
      'other-group',
      'other-member',
      'private',
    ]);
  });

  it('consumes waiting follow-ups once and still executes later unconsumed input', async () => {
    const { queue } = createQueue('steer');
    const started = deferred();
    const finish = deferred();
    const handled: string[] = [];
    let pull!: NonNullable<ConversationMessageContext['takeFollowUp']>;
    const work = async (
      incoming: BotMessage,
      context: ConversationMessageContext,
    ) => {
      handled.push(incoming.content);
      if (incoming.id === 'active') {
        pull = context.takeFollowUp!;
        started.resolve();
        await finish.promise;
      }
    };
    const active = queue.enqueue(message('active'), work);
    await started.promise;
    const one = queue.enqueue(message('one'), work);
    const two = queue.enqueue(message('two'), work);
    expect(pull()).toEqual([
      { content: 'one', messageId: 'one' },
      { content: 'two', messageId: 'two' },
    ]);
    expect(pull()).toEqual([]);
    const later = queue.enqueue(message('later'), work);
    finish.resolve();
    const results = await Promise.all([active, one, two, later]);
    expect(results.every((entry) => entry.status === 'completed')).toBe(true);
    expect(handled).toEqual(['active', 'later']);
    await queue.drain();
  });

  it('does not steer across an intervening command', async () => {
    const { queue } = createQueue('steer');
    const started = deferred();
    const finish = deferred();
    const handled: string[] = [];
    let pull!: NonNullable<ConversationMessageContext['takeFollowUp']>;
    const work = async (
      incoming: BotMessage,
      context: ConversationMessageContext,
    ) => {
      handled.push(incoming.content);
      if (incoming.id === 'active') {
        pull = context.takeFollowUp!;
        started.resolve();
        await finish.promise;
      }
    };
    const active = queue.enqueue(message('active'), work);
    await started.promise;
    const followUp = queue.enqueue(message('follow-up'), work);
    const command = queue.enqueue(
      message('command', '/MODEL deepseek-flash'),
      work,
    );
    const after = queue.enqueue(message('after-command'), work);
    expect(pull()).toEqual([{ content: 'follow-up', messageId: 'follow-up' }]);
    finish.resolve();
    await Promise.all([active, followUp, command, after]);
    expect(handled).toEqual([
      'active',
      '/MODEL deepseek-flash',
      'after-command',
    ]);
  });

  it('gives consumed follow-ups the actual result of the running task', async () => {
    const { queue } = createQueue('steer');
    const started = deferred();
    const finish = deferred();
    const failure = new Error('active failed');
    let pull!: NonNullable<ConversationMessageContext['takeFollowUp']>;
    const work = async (
      _incoming: BotMessage,
      context: ConversationMessageContext,
    ) => {
      pull = context.takeFollowUp!;
      started.resolve();
      await finish.promise;
      throw failure;
    };
    const active = queue.enqueue(message('active'), work);
    await started.promise;
    const followUp = queue.enqueue(message('follow-up'), work);
    pull();
    finish.resolve();
    await expect(active).resolves.toEqual({ status: 'failed', error: failure });
    await expect(followUp).resolves.toEqual({
      status: 'failed',
      error: failure,
    });
  });

  it('clears old merge targets on stop and preserves a fresh generation of messages', async () => {
    const { queue, tasks } = createQueue();
    const started = deferred();
    const oldWork = deferred();
    const handled: string[] = [];
    const original = message('active');
    const work = async (incoming: BotMessage) => {
      handled.push(incoming.id);
      if (incoming.id === 'active') {
        started.resolve();
        await oldWork.promise;
      }
    };
    const active = queue.enqueue(original, work);
    await started.promise;
    const pending = queue.enqueue(message('pending'), work);
    const key = getBotConversationKey(original);
    queue.stop(key);
    tasks.stop(key);
    const fresh = queue.enqueue(message('fresh'), work);
    await expect(active).resolves.toMatchObject({ status: 'cancelled' });
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });
    await expect(fresh).resolves.toEqual({ status: 'completed' });
    expect(handled).toEqual(['active', 'fresh']);
    oldWork.resolve();
    await queue.drain();
  });

  it('runs a local status query immediately while the conversation task is busy', async () => {
    const { queue } = createQueue();
    const started = deferred();
    const finish = deferred();
    const handled: string[] = [];
    const work = async (incoming: BotMessage) => {
      handled.push(incoming.content);
      if (incoming.id === 'active') {
        started.resolve();
        await finish.promise;
      }
    };
    const active = queue.enqueue(message('active'), work);
    await started.promise;
    const status = queue.enqueue(message('status', '/STATUS'), work);
    await expect(status).resolves.toEqual({ status: 'completed' });
    expect(handled).toEqual(['active', '/STATUS']);
    finish.resolve();
    await active;
  });

  it('does not expose steer in ordinary queue mode', async () => {
    const { queue } = createQueue();
    await queue.enqueue(message('one'), async (_incoming, context) => {
      expect(context.takeFollowUp).toBeUndefined();
    });
    await flushTasks();
  });
});
