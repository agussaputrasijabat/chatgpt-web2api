import crypto from 'node:crypto';

const secret = process.env.FILE_URL_SECRET || crypto.randomBytes(32).toString('hex');

export function signFileQuery(id, ttlSeconds = 86400) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = crypto.createHmac('sha256', secret).update(`${id}:${exp}`).digest('hex').slice(0, 32);
  return `exp=${exp}&sig=${sig}`;
}

export function verifyFileQuery(id, exp, sig) {
  const now = Math.floor(Date.now() / 1000);
  const expires = Number(exp);
  if (!Number.isFinite(expires) || expires < now || expires > now + 7 * 86400) return false;
  if (typeof sig !== 'string' || !/^[a-f0-9]{32}$/.test(sig)) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${id}:${expires}`).digest('hex').slice(0, 32);
  return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
}
