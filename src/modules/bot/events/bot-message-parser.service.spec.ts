import { BotMessageParserService } from './bot-message-parser.service.js';

describe('BotMessageParserService attachment presence', () => {
  const scenarios = ['GROUP_AT_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'].flatMap(
    (eventType) =>
      ['video/mp4', 'application/pdf', 'audio/mpeg', 'image/png'].map(
        (contentType) => ({ eventType, contentType }),
      ),
  );
  const createParser = () =>
    new BotMessageParserService({
      recordMessage: async () => undefined,
    } as never);
  const payload = (eventType: string, contentType?: string) => ({
    id: 'message-1',
    group_openid: 'group-1',
    author:
      eventType === 'C2C_MESSAGE_CREATE'
        ? { user_openid: 'user-1' }
        : { member_openid: 'user-1' },
    content: '这条消息包含附件',
    ...(contentType
      ? {
          attachments: [
            {
              content_type: contentType,
              url: 'https://example.com/attachment',
            },
          ],
        }
      : {}),
  });

  it.each(scenarios)(
    'retains $contentType attachment presence for $eventType even without an extracted image',
    ({ eventType, contentType }) => {
      const message = createParser().parse(
        eventType,
        payload(eventType, contentType),
      );
      expect(message?.hasAttachments).toBe(true);
      expect(message?.content).toBe('这条消息包含附件');
      expect(message?.images).toHaveLength(
        contentType.startsWith('image/') ? 1 : 0,
      );
    },
  );

  it.each(['GROUP_AT_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'])(
    'keeps ordinary text mergeable without attachments for %s',
    (eventType) => {
      const parser = createParser();
      expect(
        parser.parse(eventType, payload(eventType))?.hasAttachments,
      ).toBeUndefined();
      expect(
        parser.parse(eventType, { ...payload(eventType), attachments: [] })
          ?.hasAttachments,
      ).toBeUndefined();
    },
  );
});
