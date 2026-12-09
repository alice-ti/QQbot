import { isPublicWebAddress } from '../web-fetch-address.js';
import { createWebFetch } from './web-fetch.fixture.js';

describe('WebFetchUrlService public target validation', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '127.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '192.0.0.192',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '168.63.129.16',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:8.8.8.8',
    'fe80::1',
    'fd00:ec2::254',
    'ff02::1',
    '64:ff9b::a00:1',
    '2001:db8::1',
    '2001::1',
    '2002:7f00::1',
    '3fff::1',
    '2001:4860::1%eth0',
  ])('rejects non-public address %s', (address) => {
    expect(isPublicWebAddress(address)).toBe(false);
  });

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '172.32.0.1',
    '100.128.0.1',
    '2001:4860:4860::8888',
    '2606:4700:4700::1111',
  ])('accepts global address %s', (address) => {
    expect(isPublicWebAddress(address)).toBe(true);
  });

  it.each([
    'file:///etc/passwd',
    'ftp://example.com/file',
    'https://name:secret@example.com/',
    'http://example.com:22/',
    'https://example.com:8080/',
    'https://example.com:80/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://127.1/',
    'http://[::ffff:7f00:1]/',
    'http://localhost./',
    'http://metadata.internal/',
  ])('rejects unsafe URL without network lookup: %s', async (url) => {
    const { urls, resolve } = createWebFetch();
    await expect(urls.resolve(url)).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects a mixed public/private DNS answer rather than selecting an unsafe fallback', async () => {
    const { urls, resolve } = createWebFetch();
    resolve.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.2', family: 4 },
    ]);
    await expect(urls.resolve('https://example.com')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
  });

  it('accepts protocol-default ports and strips fragments before a request', async () => {
    const { urls } = createWebFetch();
    const target = await urls.resolve(
      'https://example.com:443/page#private-fragment',
    );
    expect(target.url.toString()).toBe('https://example.com/page');
    expect(target.address).toEqual({ address: '93.184.216.34', family: 4 });
  });
});
