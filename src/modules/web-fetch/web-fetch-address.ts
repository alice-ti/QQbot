import { isIP } from 'node:net';

export function isPublicWebAddress(address: string): boolean {
  if (address.includes('%')) return false;
  const family = isIP(address);
  if (family === 4) return publicV4(address);
  if (family !== 6) return false;
  const [first, second] = address
    .split(':')
    .map((part) => Number.parseInt(part || '0', 16));
  // Restrict to global unicast. This also excludes IPv4-mapped/compatible,
  // NAT64, loopback, link-local, unique-local, multicast, and zone addresses.
  if (first < 0x2000 || first > 0x3fff) return false;
  if (first === 0x2002 || first === 0x3fff) return false;
  if (first === 0x2001 && (second <= 0x1ff || second === 0xdb8)) return false;
  return true;
}

function publicV4(address: string): boolean {
  const [first, second, third] = address.split('.').map(Number);
  if (first === 0 || first === 10 || first === 127 || first >= 224)
    return false;
  if (first === 100 && second >= 64 && second <= 127) return false;
  if (first === 169 && second === 254) return false;
  if (address === '168.63.129.16') return false;
  if (first === 172 && second >= 16 && second <= 31) return false;
  if (
    first === 192 &&
    (second === 168 ||
      (second === 0 && (third === 0 || third === 2)) ||
      (second === 88 && third === 99))
  )
    return false;
  if (
    first === 198 &&
    (second === 18 || second === 19 || (second === 51 && third === 100))
  )
    return false;
  if (first === 203 && second === 0 && third === 113) return false;
  return true;
}
