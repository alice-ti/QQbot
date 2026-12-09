import { describe, expect, it } from '@jest/globals';
import {
  splitMessageContent,
  DEFAULT_QQ_MESSAGE_CHUNK_SIZE,
} from './message-splitter.js';

describe('splitMessageContent', () => {
  it('keeps short content unchanged', () => {
    expect(splitMessageContent('hello')).toEqual(['hello']);
  });

  it('prefers a whitespace boundary and preserves all content', () => {
    const content = 'one two three four';
    const chunks = splitMessageContent(content, 9);

    expect(chunks).toEqual(['one two ', 'three ', 'four']);
    expect(chunks.join('')).toBe(content);
    expect(chunks.every((chunk) => Array.from(chunk).length <= 9)).toBe(true);
  });

  it('does not split an emoji surrogate pair', () => {
    const content = 'a'.repeat(DEFAULT_QQ_MESSAGE_CHUNK_SIZE) + '😀';
    const chunks = splitMessageContent(content);

    expect(chunks).toEqual(['a'.repeat(DEFAULT_QQ_MESSAGE_CHUNK_SIZE), '😀']);
  });

  it('keeps a family emoji together at the chunk boundary', () => {
    const family = '👨‍👩‍👧‍👦';
    const content = 'a'.repeat(998) + family + 'end';
    const chunks = splitMessageContent(content);

    expect(chunks).toEqual(['a'.repeat(998), family + 'end']);
    expect(chunks.join('')).toBe(content);
  });

  it('prefers line boundaries to spaces and preserves Windows newlines', () => {
    const content = 'aaaaa\r\nbb cc dd eee';
    const chunks = splitMessageContent(content, 12);

    expect(chunks[0]).toBe('aaaaa\r\n');
    expect(chunks.join('')).toBe(content);
    expect(chunks.every((chunk) => Array.from(chunk).length <= 12)).toBe(true);
  });

  it('hard splits a long word when no boundary exists', () => {
    expect(splitMessageContent('abcdefghij', 4)).toEqual([
      'abcd',
      'efgh',
      'ij',
    ]);
  });

  it('rejects an invalid chunk size', () => {
    expect(() => splitMessageContent('hello', 0)).toThrow(
      'maxLength must be a positive integer',
    );
  });
});
