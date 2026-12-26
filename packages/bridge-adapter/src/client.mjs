import { createHash, randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fromStroops } from '../../../lib/amounts.mjs';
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

export function usd(value) {
  if (value <= 0n || value % 100_000n !== 0n) throw new RangeError('USD amount and fee must be positive whole cents');
  const [whole, fraction = ''] = fromStroops(value).split('.');
  return `${whole}.${fraction.padEnd(2, '0').slice(0, 2)}`;
}

export function memo(value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 28) {
    throw new RangeError('Stellar memo must be 1–28 bytes');
  }
  return value;
}

// The intent ID is the Stellar memo, so the same request can be rebuilt from an intent and a customer.
export function transferBody(intent, customer_id) {
  return {
    client_reference_id: intent.id, on_behalf_of: identifier(customer_id),
    amount: usd(intent.amount), developer_fee: usd(intent.fee_amount),
    source: { payment_rail: 'ach_push', currency: 'usd' },
    destination: { payment_rail: 'stellar', currency: 'usdc', to_address: intent.merchant_wallet,
      blockchain_memo: memo(intent.id) },
  };
}

export function fingerprint(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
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
