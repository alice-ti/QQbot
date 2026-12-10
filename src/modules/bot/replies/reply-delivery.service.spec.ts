import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { ReplyDeliveryService } from './reply-delivery.service.js';

describe('ReplyDeliveryService', () => {
  afterEach(() => jest.restoreAllMocks());

  const createService = (
    replyContinuationTtlMs = 1_000,
    maxReplyContinuations = 2,
  ) =>
    new ReplyDeliveryService(
      new ConfigService({
        qq: { replyContinuationTtlMs, maxReplyContinuations },
      }),
    );

  it('delivers all fitting chunks in order and clears completed replies', async () => {
    const service = createService();
    const sent: Array<[string, boolean]> = [];
    service.queue('group-member', ['first', 'second'], false);

    await service.deliver('group-member', 2, async (content, plainText) => {
      sent.push([content, plainText]);
    });

    expect(sent).toEqual([
      ['first', false],
      ['second', false],
    ]);
    expect(service.has('group-member')).toBe(false);
  });

  it('reserves a reply slot for the continuation hint and preserves later chunks', async () => {
    const service = createService();
    const sent: Array<[string, boolean]> = [];
    const send = async (content: string, plainText: boolean) => {
      sent.push([content, plainText]);
    };
    service.queue('group-member', ['one', 'two', 'three', 'four'], false);

    await service.deliver('group-member', 3, send);

    expect(sent).toEqual([
      ['one', false],
      ['two', false],
      ['回复较长，发送 /MORE 查看剩余内容。', true],
    ]);
    expect(service.has('group-member')).toBe(true);
    sent.length = 0;
    await service.deliver('group-member', 3, send);
    expect(sent).toEqual([
      ['three', false],
      ['four', false],
    ]);
    expect(service.has('group-member')).toBe(false);
  });

  it('keeps a failed chunk and all subsequent content available', async () => {
    const service = createService();
    service.queue('group-member', ['one', 'two', 'three'], true);
    const sent: string[] = [];
    await expect(
      service.deliver('group-member', 3, async (content) => {
        if (content === 'two') throw new Error('QQ unavailable');
        sent.push(content);
      }),
    ).rejects.toThrow('QQ unavailable');

    await service.deliver('group-member', 3, async (content) => {
      sent.push(content);
    });
    expect(sent).toEqual(['one', 'two', 'three']);
    expect(service.has('group-member')).toBe(false);
  });

  it('preserves each chunk format when a later delivery retries after failure', async () => {
    const service = createService();
    const sent: Array<[string, boolean]> = [];
    service.queueChunks('member', [
      { content: '**已完成**', plainText: false },
      { content: '超长原子片段的原文', plainText: true },
      { content: '[来源](https://example.com)', plainText: false },
    ]);
    await expect(
      service.deliver('member', 3, async (content, plainText) => {
        if (plainText) throw new Error('delivery failed');
        sent.push([content, plainText]);
      }),
    ).rejects.toThrow('delivery failed');
    await service.deliver('member', 3, async (content, plainText) => {
      sent.push([content, plainText]);
    });
    expect(sent).toEqual([
      ['**已完成**', false],
      ['超长原子片段的原文', true],
      ['[来源](https://example.com)', false],
    ]);
  });

  it('does not consume pending content when the continuation hint fails', async () => {
    const service = createService();
    service.queue('group-member', ['one', 'two', 'three'], true);
    await expect(
      service.deliver('group-member', 2, async (content) => {
        if (content.includes('/MORE')) throw new Error('QQ unavailable');
      }),
    ).rejects.toThrow('QQ unavailable');
    const sent: string[] = [];
    await service.deliver('group-member', 2, async (content) => {
      sent.push(content);
    });
    expect(sent).toEqual(['two', 'three']);
  });

  it('can spend its only slot on a hint without losing content', async () => {
    const service = createService();
    service.queue('group-member', ['one', 'two'], true);
    const sent: string[] = [];
    await service.deliver('group-member', 1, async (content) => {
      sent.push(content);
    });
    expect(sent).toEqual(['回复较长，发送 /MORE 查看剩余内容。']);
    expect(service.has('group-member')).toBe(true);
  });

  it('does not offer continuation when member identity is unavailable', async () => {
    const service = createService();
    service.queue('legacy-group', ['one', 'two', 'three'], true);
    const sent: string[] = [];
    await service.deliver(
      'legacy-group',
      2,
      async (content) => {
        sent.push(content);
      },
      false,
    );

    expect(sent).toEqual([
      'one',
      '当前消息缺少成员标识，剩余内容无法续发，请缩短问题后重试。',
    ]);
    expect(service.has('legacy-group')).toBe(false);
  });

  it('isolates pending replies and replaces older content for the same key', async () => {
    const service = createService();
    const chunks = ['old'];
    service.queue('member-1', chunks, false);
    chunks[0] = 'mutated';
    service.queue('member-2', ['other'], true);
    service.queue('member-1', ['new'], true);
    const sent: string[] = [];
    await service.deliver('member-1', 1, async (content) => {
      sent.push(content);
    });
    expect(sent).toEqual(['new']);
    expect(service.has('member-2')).toBe(true);
  });

  it('expires cached replies and evicts the least recently used entry', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const service = createService();
    service.queue('member-1', ['one', 'two'], true);
    service.queue('member-2', ['three'], true);
    await service.deliver('member-1', 1, async () => undefined);
    service.queue('member-3', ['four'], true);
    expect(service.has('member-2')).toBe(false);
    expect(service.has('member-1')).toBe(true);
    now.mockReturnValue(2_000);
    expect(service.has('member-1')).toBe(false);
    expect(service.has('member-3')).toBe(false);
  });

  it('clears explicitly and ignores empty replies', () => {
    const service = createService();
    service.queue('member-1', ['one'], true);
    service.clear('member-1');
    service.queue('member-2', [], true);
    expect(service.has('member-1')).toBe(false);
    expect(service.has('member-2')).toBe(false);
  });
});
