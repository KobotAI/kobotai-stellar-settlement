import { createHash, randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BRIDGE_BASE_URL } from '../../../lib/testnet.mjs';

export const SANDBOX = BRIDGE_BASE_URL;
export const simulation = { environment: 'BRIDGE-SANDBOX', simulated: true, delivery: 'SIMULATED' };

export function assertSandbox(url) {
  if (url !== SANDBOX) throw new Error('Only the Bridge sandbox is supported');
}

export function identifier(value) {
  if (typeof value !== 'string' || !/^[\w-][\w.:-]{0,255}$/.test(value)) {
    throw new TypeError('Expected a non-empty resource identifier');
  }
  return value;
}

export function idempotencyKey(reference, operation = 'transfer') {
  // A new amount, wallet or attempt must never mint a second key for the same operation.
  return createHash('sha256').update(JSON.stringify(['BRIDGE-SANDBOX', operation, identifier(reference)])).digest('hex');
}

function retryAfter(value) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return Math.max(0, Date.parse(value) - Date.now()) || 0;
}

export function createClient(apiKey, fetchImpl) {
  if (apiKey && (typeof apiKey !== 'string' || !/^sk-test\S+$/.test(apiKey))) {
    throw new Error('BRIDGE_API_KEY must start with sk-test');
  }
  return async function request(method, path, body, key) {
    if (!apiKey) throw new Error('BRIDGE_API_KEY required');
    const headers = { 'Api-Key': apiKey, 'Content-Type': 'application/json' };
    if (method === 'POST') headers['Idempotency-Key'] = identifier(key);
    const options = { method, headers, body: JSON.stringify(body), redirect: 'error' };

    for (let attempt = 0; ; attempt++) {
      let status = 'transport error';
      let transient = true;
      let wait = 0;
      try {
        const response = await fetchImpl(SANDBOX + path, { ...options, signal: AbortSignal.timeout(10_000) });
        if (response.ok) return response.status === 204 ? {} : await response.json();
        status = response.status;
        transient = [408, 429, 500, 502, 503, 504].includes(status);
        wait = retryAfter(response.headers?.get('Retry-After'));
        if (status === 409) transient = (await response.json()).code === 'resource_state_conflict';
        else await response.body?.cancel();
      } catch {
        // A timeout or truncated response can follow a successful write. Never relay raw errors or bodies.
      }
      if (!transient || attempt === 2 || wait > 10_000) {
        throw new Error(`BRIDGE-SANDBOX request failed (${status})`);
      }
      await sleep(Math.max(wait, 100 * 2 ** attempt + randomInt(100)));
    }
  };
}
