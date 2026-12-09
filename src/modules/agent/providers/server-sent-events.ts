import { StringDecoder } from 'node:string_decoder';
import { throwIfAborted } from '../../../common/cancellation.js';

class ServerSentEventDecoder {
  private line = '';
  private data: string[] = [];
  private skipLineFeed = false;
  private firstLine = true;

  push(text: string): string[] {
    const events: string[] = [];
    for (const character of text) {
      if (this.skipLineFeed) {
        this.skipLineFeed = false;
        if (character === '\n') continue;
      }
      if (character === '\r' || character === '\n') {
        this.acceptLine(events);
        this.skipLineFeed = character === '\r';
      } else {
        this.line += character;
      }
    }
    return events;
  }

  private acceptLine(events: string[]): void {
    const line = this.firstLine ? this.line.replace(/^\uFEFF/u, '') : this.line;
    this.firstLine = false;
    this.line = '';
    if (!line) {
      if (this.data.length > 0) events.push(this.data.join('\n'));
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const separator = line.indexOf(':');
    const field = separator < 0 ? line : line.slice(0, separator);
    if (field !== 'data') return;
    let value = separator < 0 ? '' : line.slice(separator + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    this.data.push(value);
  }
}

export async function* readServerSentEvents(
  source: AsyncIterable<Uint8Array | string>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  const framing = new ServerSentEventDecoder();
  for await (const chunk of source) {
    throwIfAborted(signal);
    const bytes =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk);
    const text = decoder.write(bytes);
    for (const event of framing.push(text)) yield event;
  }
  throwIfAborted(signal);
  for (const event of framing.push(decoder.end())) yield event;
  // SSE requires a blank line to finish an event. An unterminated final data
  // line is deliberately ignored so callers can reject an incomplete stream.
}
