import { Readable } from 'node:stream';
import { readServerSentEvents } from './server-sent-events.js';

describe('server-sent event framing', () => {
  it('preserves UTF-8 across byte boundaries, comments, CRLF and multiline data', async () => {
    const wire = Buffer.from(
      '\uFEFF: heartbeat\r\n\r\nid: ignored\r\nevent: message\r\ndata: {"text":\r\ndata: "中文🙂"}\r\n\r\ndata: [DONE]\r\n\r\n',
    );
    const bytes = Array.from(wire, (byte) => Buffer.from([byte]));
    const events: string[] = [];
    for await (const data of readServerSentEvents(Readable.from(bytes)))
      events.push(data);
    expect(events).toEqual(['{"text":\n"中文🙂"}', '[DONE]']);
  });

  it('handles CR-only line endings and does not invent an event from a truncated final line', async () => {
    const events: string[] = [];
    for await (const data of readServerSentEvents(
      Readable.from(['data: first\r\r', 'data: unterminated']),
    ))
      events.push(data);
    expect(events).toEqual(['first']);
  });
});
