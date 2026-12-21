import { constants, createHash, createPublicKey, verify } from 'node:crypto';

export function readWebhook(rawBody, signature, publicKey, now) {
  if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) {
    throw new TypeError('Expected raw webhook bytes');
  }
  const parts = typeof signature === 'string' && /^t=(\d{13}),\s*v0=([A-Za-z0-9+/]+={0,2})$/.exec(signature);
  if (!parts || !Number.isSafeInteger(now) || Math.abs(now - Number(parts[1])) > 600_000) {
    throw new Error('Invalid or stale Bridge signature');
  }

  const [, timestamp, encoded] = parts;
  const bytes = Buffer.from(rawBody);
  const signatureBytes = Buffer.from(encoded, 'base64');
  if (signatureBytes.toString('base64') !== encoded) throw new Error('Invalid Bridge signature encoding');
  if (!publicKey) throw new Error('BRIDGE_WEBHOOK_PUBLIC_KEY required');
  const input = typeof publicKey === 'string' ? publicKey.replaceAll('\\n', '\n') : publicKey;
  const key = input.type === 'public' ? input : createPublicKey(input);
  // Bridge signs the digest as a message: RSA-SHA256 performs the second hash.
  const digest = createHash('sha256').update(`${timestamp}.`).update(bytes).digest();
  if (key.asymmetricKeyType !== 'rsa' || !verify('RSA-SHA256', digest,
    { key, padding: constants.RSA_PKCS1_PADDING }, signatureBytes)) {
    throw new Error('Invalid Bridge signature');
  }

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid Bridge webhook JSON');
  }
}
