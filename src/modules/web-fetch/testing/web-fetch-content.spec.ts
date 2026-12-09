import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { of } from 'rxjs';
import { decodeWebPage, extractWebPageText } from '../web-fetch-content.js';
import { WebFetchSettingsService } from '../web-fetch-settings.service.js';
import { WebFetchModule } from '../web-fetch.module.js';
import { WebFetchService } from '../web-fetch.service.js';
import { createWebFetch, response } from './web-fetch.fixture.js';

describe('WebFetchService page extraction', () => {
  it('extracts title and paragraphs while ignoring metadata, comments, scripts, and styles', () => {
    const result = extractWebPageText(
      '<!doctype html><html><head><title>Title &amp; evidence</title><style>hidden CSS</style></head><body><script>private script</script><!--hidden comment--><p data-label="x > y">First &lt;visible&gt; &#x4E2D;&#25991; &copy;</p><p>Second&nbsp;paragraph &mdash; end.</p></body></html>',
    );
    expect(result).toEqual({
      title: 'Title & evidence',
      text: 'First <visible> 中文 ©\n\nSecond paragraph — end.',
    });
    expect(result.text).not.toMatch(/private script|hidden/u);
  });

  it('omits unclosed script/style data and tolerates omitted head closing tags', () => {
    expect(
      extractWebPageText('<p>Visible</p><SCRIPT>must not become page text')
        .text,
    ).toBe('Visible');
    expect(
      extractWebPageText(
        '<head><title>Title</title><body><p>Body</p><style>hidden',
      ).text,
    ).toBe('Body');
    expect(extractWebPageText('<p>&#xD800; &unknown; &amp;lt;</p>').text).toBe(
      '� &unknown; &lt;',
    );
    const unicode = extractWebPageText(
      'İ<p>Visible</p><SCRIPT>hidden script</SCRIPT><p>Tail</p>',
    );
    expect(unicode.text).toContain('Tail');
    expect(unicode.text).not.toContain('hidden script');
  });

  it('honors declared encodings and uses a safe UTF-8 fallback', () => {
    expect(
      decodeWebPage(
        Buffer.from([0x63, 0x61, 0x66, 0xe9]),
        'text/plain; charset=windows-1252',
      ),
    ).toBe('café');
    expect(
      decodeWebPage(
        Buffer.from('正文'),
        'text/plain; charset=unsupported-codec',
      ),
    ).toBe('正文');
  });

  it('skips malformed raw closing prefixes without repeatedly scanning their attributes', () => {
    const prefixes = '</script-not-a-close data="'.repeat(4_000);
    const result = extractWebPageText(
      `<p>Before</p><script>${prefixes}hidden</script><p>After</p>`,
    );
    expect(result.text).toBe('Before\n\nAfter');
  });

  it('returns final URL/content type and a Unicode-safe truncation marker', async () => {
    const { service, get } = createWebFetch({ maxTextCharacters: 3 });
    get.mockReturnValue(of(response('<title>Source</title><p>😀中ab</p>')));
    expect(await service.fetch({ url: 'https://example.com/page' })).toEqual({
      finalUrl: 'https://example.com/page',
      title: 'Source',
      text: '😀中a',
      contentType: 'text/html',
      status: 200,
      truncated: true,
    });
  });

  it('keeps plain text literal and does not fetch linked resources', async () => {
    const { service, get } = createWebFetch();
    get.mockReturnValue(
      of(
        response(
          'literal &amp; <script>text</script> https://linked.example/',
          200,
          { 'content-type': 'text/plain' },
        ),
      ),
    );
    const result = await service.fetch({ url: 'https://example.com/page' });
    expect(result.text).toBe(
      'literal &amp; <script>text</script> https://linked.example/',
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('can be disabled before DNS/network work and rejects unusable static pages', async () => {
    const disabled = createWebFetch({ enabled: false });
    await expect(
      disabled.service.fetch({ url: 'https://example.com' }),
    ).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
    expect(disabled.resolve).not.toHaveBeenCalled();
    const empty = createWebFetch();
    empty.get.mockReturnValue(
      of(response('<script>client side app only</script>')),
    );
    await expect(
      empty.service.fetch({ url: 'https://example.com' }),
    ).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
  });

  it('declares explicit Nest providers without requiring a resolver override', async () => {
    const module = await Test.createTestingModule({
      imports: [WebFetchModule],
    }).compile();
    expect(module.get(WebFetchService)).toBeInstanceOf(WebFetchService);
    await module.close();
  });

  it.each([
    { enabled: 'true' },
    { timeoutMs: 0 },
    { maxRedirects: -1 },
    { maxResponseBytes: 0 },
    { maxTextCharacters: 1.5 },
  ])('rejects invalid settings %j', (webFetch) => {
    expect(
      () => new WebFetchSettingsService(new ConfigService({ webFetch })),
    ).toThrow();
  });
});
