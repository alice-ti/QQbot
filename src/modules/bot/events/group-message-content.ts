const MAX_CHARACTERS = 32_000;
const MAX_ELEMENTS = 50;
const MAX_DEPTH = 4;
const TRUNCATION_NOTICE = '\n[群消息内容因大小限制被截断]';

interface GroupMessageContentInput {
  content: string;
  attachments?: unknown[];
  msg_elements?: unknown[];
  message_reference?: { message_id: string };
}

export interface GroupMessageContent {
  archiveContent: string;
  embeddedContent: string;
  truncated: boolean;
}

class BoundedText {
  private readonly characters: string[] = [];
  private truncated = false;

  append(text: string): void {
    if (!text.trim()) return;
    if (this.characters.length) this.push('\n');
    this.push(text.trim());
  }

  markTruncated(): void {
    this.truncated = true;
  }

  get isTruncated(): boolean {
    return this.truncated;
  }

  private push(text: string): void {
    for (const character of text) {
      if (this.characters.length >= MAX_CHARACTERS) {
        this.truncated = true;
        return;
      }
      this.characters.push(character);
    }
  }

  toString(): string {
    if (!this.truncated) return this.characters.join('');
    const noticeLength = Array.from(TRUNCATION_NOTICE).length;
    return (
      this.characters.slice(0, MAX_CHARACTERS - noticeLength).join('') +
      TRUNCATION_NOTICE
    );
  }
}

function attachmentMarker(type: string): string {
  if (type === 'image' || type.startsWith('image/')) return '[图片]';
  if (type === 'voice' || type.startsWith('audio/')) return '[语音]';
  if (type.startsWith('video/')) return '[视频]';
  if (type === 'file') return '[文件]';
  return '[附件]';
}

function attachmentMarkers(attachments: unknown[], output: BoundedText): void {
  for (const attachment of attachments.slice(0, MAX_ELEMENTS)) {
    if (!attachment || typeof attachment !== 'object') continue;
    const type =
      'content_type' in attachment &&
      typeof attachment.content_type === 'string'
        ? attachment.content_type.toLowerCase()
        : '';
    output.append(attachmentMarker(type));
  }
  if (attachments.length > MAX_ELEMENTS) output.markTruncated();
}

/** Keep message evidence only; platform tokens and attachment URLs stay out. */
export function extractGroupMessageContent(
  message: GroupMessageContentInput,
): GroupMessageContent {
  const embedded = new BoundedText();
  const stack: Array<{ elements: unknown[]; index: number; depth: number }> =
    message.msg_elements?.length
      ? [{ elements: message.msg_elements, index: 0, depth: 1 }]
      : [];
  let visited = 0;
  while (stack.length) {
    const frame = stack.at(-1)!;
    if (frame.index >= frame.elements.length) {
      stack.pop();
      continue;
    }
    if (visited >= MAX_ELEMENTS) {
      embedded.markTruncated();
      break;
    }
    const element = frame.elements[frame.index++];
    visited += 1;
    if (!element || typeof element !== 'object') continue;
    if ('content' in element && typeof element.content === 'string') {
      embedded.append(element.content);
    }
    if ('attachments' in element && Array.isArray(element.attachments)) {
      attachmentMarkers(element.attachments, embedded);
    }
    if ('msg_elements' in element && Array.isArray(element.msg_elements)) {
      if (frame.depth < MAX_DEPTH) {
        stack.push({
          elements: element.msg_elements,
          index: 0,
          depth: frame.depth + 1,
        });
      } else if (element.msg_elements.length) {
        embedded.markTruncated();
      }
    }
  }

  const archive = new BoundedText();
  archive.append(message.content);
  if (message.attachments) attachmentMarkers(message.attachments, archive);
  const embeddedContent = embedded.toString();
  if (embeddedContent) {
    archive.append('[引用或转发内容]');
    archive.append(embeddedContent);
  }
  if (!archive.toString() && message.message_reference?.message_id) {
    archive.append('[引用消息，原文未随事件提供]');
  }
  return {
    archiveContent: archive.toString(),
    embeddedContent,
    truncated: archive.isTruncated || embedded.isTruncated,
  };
}
