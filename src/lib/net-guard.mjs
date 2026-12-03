import dns from 'node:dns/promises';
import net from 'node:net';

export function isPrivateIp(value) {
  const ip = String(value).replace(/^\[|\]$/g, '').toLowerCase();

  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }

  if (ip === '::1' || ip === '::' || ip === '::ffff:0:0') return true;
  if (ip.startsWith('::ffff:')) return isPrivateIp(ip.slice(7));
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  if (ip.startsWith('fe80') || ip.startsWith('fec0')) return true;
  if (ip.startsWith('ff')) return true;
  return false;
}

export async function assertPublicHttpUrl(value, { allowPrivate = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http(s) URLs are allowed');
  }
  if (allowPrivate) return url;

  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i.test(host)) {
    throw new Error('Private host is not allowed');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Private address is not allowed');
    return url;
  }

  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length) throw new Error('Host could not be resolved');
  if (records.some((record) => isPrivateIp(record.address))) {
    throw new Error('Private address is not allowed');
  }
  return url;
}
