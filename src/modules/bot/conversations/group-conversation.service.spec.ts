import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { GroupConversationService } from './group-conversation.service.js';

describe('GroupConversationService', () => {
  afterEach(() => jest.restoreAllMocks());

  const config = (groupFollowUpMs = 300_000, maxActiveMembers = 1_000) =>
    new ConfigService({ qq: { groupFollowUpMs, maxActiveMembers } });

  it('only accepts follow-ups from the awakened member in the same group', () => {
    const service = new GroupConversationService(config());

    expect(service.accept('group-1', 'user-1', false)).toBe(false);
    expect(service.accept('group-1', 'user-1', true)).toBe(true);
    expect(service.accept('group-1', 'user-1', false)).toBe(true);
    expect(service.accept('group-1', 'user-2', false)).toBe(false);
    expect(service.accept('group-2', 'user-1', false)).toBe(false);
  });

  it('extends the idle window on accepted messages and expires at the boundary', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const service = new GroupConversationService(config());

    service.accept('group-1', 'user-1', true);
    now.mockReturnValue(300_999);
    expect(service.accept('group-1', 'user-1', false)).toBe(true);
    now.mockReturnValue(600_999);
    expect(service.accept('group-1', 'user-1', false)).toBe(false);
    expect(service.accept('group-1', 'user-1', true)).toBe(true);
  });

  it('allows disabling follow-ups without disabling mentions', () => {
    const service = new GroupConversationService(config(0));
    expect(service.accept('group-1', 'user-1', true)).toBe(true);
    expect(service.accept('group-1', 'user-1', false)).toBe(false);
  });

  it('stops only the selected member and permits a new mention to awaken them', () => {
    const service = new GroupConversationService(config());
    service.accept('group-1', 'user-1', true);
    service.accept('group-1', 'user-2', true);
    service.accept('group-2', 'user-1', true);

    service.stop('group-1', 'user-1');

    expect(service.accept('group-1', 'user-1', false)).toBe(false);
    expect(service.accept('group-1', 'user-2', false)).toBe(true);
    expect(service.accept('group-2', 'user-1', false)).toBe(true);
    expect(service.accept('group-1', 'user-1', true)).toBe(true);
  });

  it('does not awaken an entire group when the author is missing', () => {
    const service = new GroupConversationService(config());
    expect(service.accept('group-1', undefined, true)).toBe(true);
    expect(service.accept('group-1', undefined, false)).toBe(false);
    expect(service.accept('group-1', 'user-1', false)).toBe(false);
  });

  it('evicts the least recently active member when its limit is reached', () => {
    const service = new GroupConversationService(config());
    for (let i = 0; i < 1000; i += 1) {
      service.accept('group-1', `user-${i}`, true);
    }
    service.accept('group-1', 'user-0', false);
    service.accept('group-1', 'user-1000', true);
    expect(service.accept('group-1', 'user-1', false)).toBe(false);
    expect(service.accept('group-1', 'user-0', false)).toBe(true);
  });

  it.each(['-1', 'NaN', 'Infinity', '1.5'])(
    'rejects an invalid follow-up timeout: %s',
    (value) => {
      expect(
        () =>
          new GroupConversationService(
            new ConfigService({ qq: { groupFollowUpMs: value } }),
          ),
      ).toThrow('qq.groupFollowUpMs');
    },
  );
});
