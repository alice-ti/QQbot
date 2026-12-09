import { extractGroupMessageContent } from './group-message-content.js';

describe('group message content', () => {
  it('keeps original text and attachment types without archiving platform URLs or tokens', () => {
    const result = extractGroupMessageContent({
      content: '  群内讨论原文  ',
      attachments: [
        {
          content_type: 'image/png',
          url: 'https://cdn.example.com/?secret=key',
        },
        { content_type: 'voice', filename: 'private.mp3' },
        { content_type: 'video/mp4' },
        { content_type: 'file' },
      ],
    });

    expect(result).toEqual({
      archiveContent: '群内讨论原文\n[图片]\n[语音]\n[视频]\n[文件]',
      embeddedContent: '',
      truncated: false,
    });
    expect(result.archiveContent).not.toContain('secret');
    expect(result.archiveContent).not.toContain('private.mp3');
  });

  it('extracts nested forwarded and quoted record content even without new text', () => {
    const result = extractGroupMessageContent({
      content: ' ',
      msg_elements: [
        {
          message_type: 102,
          content: '大家决定周五发布',
          msg_elements: [
            {
              message_type: 103,
              content: '我负责检查文档',
              auth_token: 'do-not-save',
              attachments: [{ content_type: 'image/jpeg', url: 'private-url' }],
            },
          ],
        },
      ],
    });

    expect(result.embeddedContent).toBe(
      '大家决定周五发布\n我负责检查文档\n[图片]',
    );
    expect(result.archiveContent).toBe(
      '[引用或转发内容]\n大家决定周五发布\n我负责检查文档\n[图片]',
    );
    expect(result.archiveContent).not.toContain('do-not-save');
    expect(result.archiveContent).not.toContain('private-url');
  });

  it('bounds a deeply nested tree and stops before evidence outside the depth budget', () => {
    const result = extractGroupMessageContent({
      content: '',
      msg_elements: [
        {
          content: 'level 1',
          msg_elements: [
            {
              content: 'level 2',
              msg_elements: [
                {
                  content: 'level 3',
                  msg_elements: [
                    {
                      content: 'level 4',
                      msg_elements: [{ content: 'must not traverse level 5' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(result.embeddedContent).toContain('level 4');
    expect(result.embeddedContent).not.toContain('level 5');
    expect(result.embeddedContent).toContain('被截断');
    expect(result.truncated).toBe(true);
  });

  it('limits visited elements and preserves Unicode code points in long content', () => {
    const many = extractGroupMessageContent({
      content: '',
      msg_elements: Array.from({ length: 60 }, (_, index) => ({
        content: `element-${index}`,
      })),
    });
    expect(many.embeddedContent).toContain('element-49');
    expect(many.embeddedContent).not.toContain('element-50');
    expect(many.embeddedContent).toContain('被截断');

    const large = extractGroupMessageContent({
      content: '😀'.repeat(40_000),
      msg_elements: [{ content: 'additional evidence' }],
    });
    expect(Array.from(large.archiveContent).length).toBeLessThanOrEqual(32_000);
    expect(large.archiveContent).toContain('被截断');
    expect(large.truncated).toBe(true);
    expect(large.archiveContent.replaceAll('😀', '')).not.toMatch(
      /[\uD800-\uDFFF]/u,
    );
  });

  it('handles malformed elements without reading arbitrary object fields', () => {
    const result = extractGroupMessageContent({
      content: '',
      msg_elements: [
        null,
        1,
        'raw string',
        { content: 123 },
        { content: '事实' },
      ],
    });

    expect(result.embeddedContent).toBe('事实');
    expect(result.archiveContent).toBe('[引用或转发内容]\n事实');
  });

  it('records a reference placeholder without inventing a missing original', () => {
    expect(
      extractGroupMessageContent({
        content: '',
        message_reference: { message_id: 'not-locally-recorded' },
      }).archiveContent,
    ).toBe('[引用消息，原文未随事件提供]');
  });
});
