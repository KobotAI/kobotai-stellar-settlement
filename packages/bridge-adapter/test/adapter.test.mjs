import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createBridgeAdapter, SANDBOX } from '../src/index.mjs';
import { splitAmount, toStroops } from '../../../lib/amounts.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const time = Date.now();
const merchant = { merchant_id: 'shop' };
const owner = { ...merchant, customer_id: 'customer' };
const route = '/customers/customer/virtual_accounts';
const amount = toStroops('25');
const intent = {
  id: 'order', ...merchant, merchant_wallet: 'first-wallet', ...splitAmount(amount),
  path: 'B_BRIDGE', status: 'AWAITING_PAYMENT',
  created_at: new Date(time - 60_000).toISOString(), expires_at: new Date(time + 60_000).toISOString(),
};
const received = {
  id: 'activity-1', type: 'funds_received', virtual_account_id: 'va', customer_id: 'customer',
  deposit_id: 'deposit', amount: '25.00', currency: 'usd', created_at: new Date(time).toISOString(),
};
const submitted = {
  ...received, type: 'payment_submitted', id: 'activity-2', transfer_id: 'transfer', amount: '23.90', currency: 'usdc',
};
const processed = {
  ...received, type: 'payment_processed', id: 'activity-3', amount: '23.90', currency: 'usdc',
  destination_payment_rail: 'stellar', receipt: {
    initial_amount: '25', final_amount: '23.90', developer_fee: '1.00', exchange_fee: '0.08', gas_fee: '0.02',
    final_currency: 'usdc', destination_tx_hash: 'simulated-only',
  },
};

function signed(row, event_id = 'event') {
  const body = Buffer.from(JSON.stringify({
    api_version: 'v0', event_id, event_category: 'virtual_account.activity',
    event_type: 'virtual_account.activity.created', event_object_id: row.id, event_object: row,
  }));
  const digest = createHash('sha256').update(`${time}.`).update(body).digest();
  return [body, `t=${time},v0=${sign('sha256', digest, privateKey).toString('base64')}`];
}

function fixture(overrides = {}) {
  const requests = [];
  const effects = [];
  const registry = {
    active: 'first-wallet',
    async getActiveWallet(id) { assert.equal(id, merchant.merchant_id); return this.active; },
  };
  const intents = { rows: [intent], list() { return structuredClone(this.rows); } };
  const ledger = { recordBridge(order, effect) { effects.push({ order, effect }); } };
  async function fetchImpl(url, { method, headers, body, signal, redirect }) {
    const data = body && JSON.parse(body);
    requests.push({ url, method, data, key: headers['Idempotency-Key'], signal, redirect });
    if (url.endsWith('/kyc_links')) return Response.json({ id: 'link', customer_id: 'customer' });
    if (url.endsWith('/history')) return Response.json({ count: 3, data: [processed, submitted, received] });
    if (url.endsWith('/simulate_deposit')) return Response.json({ success: true });
    return Response.json({ id: 'va', ...data });
  }
  const options = {
    registry, intents, ledger, feeAccount: 'fee-wallet', apiKey: `sk-test-${randomUUID()}`, webhookPublicKey: publicKey,
    now: () => time, fetchImpl, ...overrides,
  };
  return { adapter: createBridgeAdapter(options), registry, intents, ledger, requests, effects, options };
}

function stateFile(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.state-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'bridge');
}

test('strict sandbox pin, KYC and simulated deposits use scoped stable POST keys only', async () => {
  for (const baseUrl of ['https://api.bridge.xyz/v0', `${SANDBOX}.invalid`, 'https://sandbox.invalid/v0']) {
    assert.throws(() => fixture({ baseUrl }), /sandbox/);
  }
  const { adapter, requests } = fixture();
  const link = await adapter.createKycLink({ ...merchant, email: 'example@example.invalid' });
  assert.equal(link.customer_id, owner.customer_id);
  await adapter.simulateKycApproval(owner);
  await adapter.createVirtualAccount(owner);
  const deposit = { ...merchant, amount, request_id: 'first' };
  await adapter.simulateDeposit(deposit);
  await adapter.simulateDeposit(deposit);
  await adapter.simulateDeposit({ ...deposit, request_id: 'second' });
  await adapter.fetchHistory(merchant);
  assert.deepEqual(requests.map(r => r.url), [
    '/kyc_links', '/customers/customer/simulate_kyc_approval', route,
    ...Array(3).fill(`${route}/va/simulate_deposit`), `${route}/va/history`,
  ].map(path => SANDBOX + path));
  assert.deepEqual(requests[3].data, { currency: 'usd', amount: '25.00' });
  assert.equal(requests[3].key, requests[4].key);
  assert.equal(new Set(requests.slice(0, 6).map(r => r.key)).size, 5);
  for (const req of requests) {
    assert.equal(Boolean(req.key), req.method === 'POST');
    assert.ok(req.signal instanceof AbortSignal);
    assert.equal(req.redirect, 'error');
  }
});

test('rejects non-sandbox keys even with an injected transport; no key is needed for webhook-only use', async () => {
  assert.throws(() => fixture({ apiKey: randomUUID() }), /sk-test/);
  const { adapter, requests } = fixture({ apiKey: null });
  assert.equal(adapter.handleWebhook(...signed(received)).status, 'MANUAL_REVIEW');
  await assert.rejects(adapter.createVirtualAccount(owner), /BRIDGE_API_KEY/);
  assert.equal(requests.length, 0);
});

test('only the registry can supply a destination; no active or fee-account routes', async () => {
  const { adapter, registry, requests } = fixture();
  await assert.rejects(adapter.createVirtualAccount({ ...owner, address: 'other' }), /registry/);
  await assert.rejects(adapter.createTransfer({ ...owner, intent_id: intent.id, destination: {} }), /registry/);
  await assert.rejects(adapter.createVirtualAccount({ ...owner, blockchain_memo: 'é'.repeat(15) }), /28/);
  for (const active of [null, 'fee-wallet', { address: 'first-wallet', status: 'COOLING' }]) {
    registry.active = active;
    await assert.rejects(adapter.createVirtualAccount(owner), /active/);
    await assert.rejects(adapter.createTransfer({ ...owner, intent_id: intent.id }), /active/);
  }
  assert.equal(requests.length, 0);
});

test('keeps the active wallet through cooling, then updates once with the same VA memo and 4% fee', async t => {
  const { adapter, registry, requests } = fixture();
  const account = await adapter.createVirtualAccount({ ...owner, blockchain_memo: 'fixed' });
  assert.deepEqual(requests[0].data, {
    source: { currency: 'usd' }, developer_fee_percent: '4.0',
    destination: { payment_rail: 'stellar', currency: 'usdc', address: 'first-wallet', blockchain_memo: 'fixed' },
  });
  assert.deepEqual(await adapter.syncVirtualAccount(merchant), account);
  assert.equal(requests.length, 1);
  registry.active = { address: 'second-wallet', status: 'ACTIVE' };
  const stop = adapter.watchVirtualAccounts({ onError: assert.fail });
  t.after(stop);
  await setImmediate();
  const refreshed = await adapter.syncVirtualAccount(merchant);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, 'PUT');
  assert.equal(requests[1].key, undefined);
  assert.equal(requests[1].url, `${SANDBOX}${route}/va`);
  assert.deepEqual(requests[1].data, {
    destination: { ...account.destination, address: 'second-wallet' }, developer_fee_percent: '4.0',
  });
  assert.equal(refreshed.destination.address, 'second-wallet');
  assert.equal(adapter.processActivity(received).status, 'MANUAL_REVIEW');
});

test('incomplete VA writes require a full GET confirmation of the same account', async () => {
  const calls = [];
  let remote;
  const { adapter, registry } = fixture({ fetchImpl: async (url, { method, headers, body }) => {
    calls.push([method, url, Boolean(headers['Idempotency-Key'])]);
    if (method === 'GET') return Response.json(remote);
    const { destination } = JSON.parse(body);
    remote = { id: 'va', customer_id: owner.customer_id, destination, developer_fee_percent: '4.00' };
    return method === 'POST' ? Response.json({ id: 'va', destination }) : new Response(null, { status: 204 });
  } });
  await adapter.createVirtualAccount(owner);
  registry.active = 'second-wallet';
  const account = await adapter.syncVirtualAccount(merchant);
  assert.equal(account.destination.address, 'second-wallet');
  const url = `${SANDBOX}${route}/va`;
  assert.deepEqual(calls, [
    ['POST', SANDBOX + route, true], ['GET', url, false], ['PUT', url, false], ['GET', url, false],
  ]);
});

test('no VA is bound if read-back omits a route field or fee, or identifies another account', async () => {
  for (const field of ['address', 'currency', 'payment_rail', 'blockchain_memo', 'developer_fee_percent', 'id', 'customer_id']) {
    let remote;
    const { adapter } = fixture({ fetchImpl: async (_, { method, body }) => {
      if (method === 'POST') {
        remote = { id: 'va', customer_id: owner.customer_id, ...JSON.parse(body) };
        if (field === 'id' || field === 'customer_id') remote[field] = 'other';
        else if (field === 'developer_fee_percent') delete remote.developer_fee_percent;
        else delete remote.destination[field];
        return Response.json({ id: 'va' });
      }
      return Response.json(remote);
    } });
    await assert.rejects(adapter.createVirtualAccount(owner), /virtual account/);
    await assert.rejects(adapter.syncVirtualAccount(merchant), /Unknown virtual account/);
  }
});

test('contradictory fees fail immediately and a failed rotation blocks the old route across restarts', async t => {
  const calls = [];
  const { adapter, registry, options, effects } = fixture({ stateFile: stateFile(t), fetchImpl: async (_, { method, body }) => {
    calls.push(method);
    const result = { id: 'va', ...JSON.parse(body) };
    if (method === 'PUT') result.developer_fee_percent = '0.04';
    return Response.json(result);
  } });
  await adapter.createVirtualAccount(owner);
  registry.active = 'second-wallet';
  await assert.rejects(adapter.syncVirtualAccount(merchant), /unexpected virtual account/);
  assert.deepEqual(calls, ['POST', 'PUT']);
  const restart = createBridgeAdapter(options);
  assert.equal(restart.processActivity(received).status, 'MANUAL_REVIEW');
  assert.equal(effects.length, 0);
});

test('a rotation cannot redirect an already attributed deposit', async () => {
  const { adapter, registry, effects } = fixture();
  await adapter.createVirtualAccount(owner);
  adapter.processActivity(received);
  registry.active = 'second-wallet';
  await adapter.syncVirtualAccount(merchant);
  assert.equal(adapter.processActivity(processed).status, 'MANUAL_REVIEW');
  assert.equal(effects.length, 1);
});

test('timeout after a remote write and caller retry create only one fixed-fee transfer', async () => {
  const attempts = [];
  const remote = new Map();
  const { adapter, intents } = fixture({ fetchImpl: async (url, options) => {
    const key = options.headers['Idempotency-Key'];
    attempts.push({ key, url, body: options.body });
    if (!remote.has(key)) {
      remote.set(key, { id: randomUUID() });
      throw new DOMException('Response lost', 'TimeoutError');
    }
    return Response.json(remote.get(key));
  } });
  const input = { ...owner, intent_id: intent.id };
  const first = await adapter.createTransfer(input);
  assert.equal((await adapter.createTransfer(input)).id, first.id);
  assert.equal(remote.size, 1);
  assert.ok(attempts.length >= 2 && attempts[0].key);
  assert.ok(attempts.every(call => call.key === attempts[0].key && call.body === attempts[0].body));
  assert.equal(attempts[0].url, `${SANDBOX}/transfers`);
  assert.deepEqual(JSON.parse(attempts[0].body), {
    client_reference_id: intent.id, on_behalf_of: owner.customer_id, amount: '25.00', developer_fee: '1.00',
    source: { currency: 'usd', payment_rail: 'ach_push' },
    destination: { to_address: intent.merchant_wallet, currency: 'usdc', payment_rail: 'stellar', blockchain_memo: intent.id },
  });
  await assert.rejects(adapter.createTransfer({ ...input, blockchain_memo: 'changed' }), /Unsupported/);
  await assert.rejects(adapter.createTransfer({ ...input, customer_id: 'changed' }), /claimed/);
  intents.rows = [{ ...intent, ...splitAmount(toStroops('25.01')) }];
  await assert.rejects(adapter.createTransfer(input), /whole cents/);
});

test('business errors are neither retried nor reflected in errors', async () => {
  let calls = 0;
  const { adapter } = fixture({ fetchImpl: async () => {
    calls++;
    return Response.json({ message: 'upstream detail' }, { status: 422 });
  } });
  await assert.rejects(adapter.createVirtualAccount(owner), { message: 'BRIDGE-SANDBOX request failed (422)' });
  assert.equal(calls, 1);
});

test('verify before dedup; replay, restart and history overlap have one financial effect', async t => {
  const { adapter, options, effects } = fixture({ stateFile: stateFile(t) });
  await adapter.createVirtualAccount(owner);
  const [raw, signature] = signed(received);
  assert.throws(() => adapter.handleWebhook(Buffer.concat([raw, Buffer.from(' ')]), signature), /signature/);
  assert.deepEqual(adapter.listEvents(), []);
  assert.equal(adapter.handleWebhook(raw, signature).status, 'MATCHED');
  assert.equal(effects[0].effect.bridge_transfer_id, null);
  const restart = createBridgeAdapter(options);
  assert.throws(() => restart.handleWebhook(raw, `${signature}!`), /signature/);
  assert.equal(restart.handleWebhook(raw, signature).status, 'DUPLICATE');
  assert.equal(restart.handleWebhook(...signed({ ...received, id: 'another' })).status, 'DUPLICATE');
  assert.equal(restart.processActivity(received).status, 'DUPLICATE');
  assert.equal(restart.listEvents().length, 1);
  assert.equal(effects.length, 1);
});

test('a signed delivery with a full receipt cannot substitute for funds_received', async t => {
  const { adapter, options, effects } = fixture({ stateFile: stateFile(t) });
  await adapter.createVirtualAccount(owner);
  const early = adapter.handleWebhook(...signed(processed));
  assert.equal(early.status, 'MANUAL_REVIEW');
  assert.equal(early.reason, 'MISSING_FUNDS_RECEIVED');
  const restart = createBridgeAdapter(options);
  assert.equal(restart.processActivity(received).status, 'MANUAL_REVIEW');
  assert.equal(restart.processActivity(processed).status, 'DUPLICATE');
  assert.deepEqual(effects, []);
  const fresh = { ...received, id: 'fresh', deposit_id: 'fresh' };
  assert.equal(restart.processActivity(fresh).intent_id, intent.id);
});

test('the intent window applies to both the deposit and later stages, including at expiry', async () => {
  const before = new Date(Date.parse(intent.created_at) - 1).toISOString();
  const after = new Date(Date.parse(intent.expires_at) + 1).toISOString();
  for (const created_at of [before, intent.expires_at, after, 'invalid', undefined]) {
    const { adapter, effects } = fixture();
    await adapter.createVirtualAccount(owner);
    assert.equal(adapter.processActivity({ ...received, created_at }).status, 'MANUAL_REVIEW');
    assert.equal(effects.length, 0);
    const valid = { ...received, id: 'valid', deposit_id: 'valid', created_at: intent.created_at };
    assert.equal(adapter.processActivity(valid).status, 'MATCHED');
    const late = { ...processed, deposit_id: 'valid', created_at };
    assert.equal(adapter.processActivity(late).status, 'MANUAL_REVIEW');
    assert.deepEqual(effects.map(entry => entry.effect.type), ['funds_received']);
  }
});

test('an expired bound snapshot cannot deliver even when the activity is backdated', async () => {
  let clock = time;
  const { adapter, effects } = fixture({ now: () => clock });
  await adapter.createVirtualAccount(owner);
  adapter.processActivity(received);
  clock = Date.parse(intent.expires_at);
  assert.equal(adapter.processActivity(processed).status, 'MANUAL_REVIEW');
  assert.equal(effects.length, 1);
});

test('newest-first history joins by deposit, never by net, and preserves reported fees', async () => {
  const { adapter, intents, effects } = fixture();
  await adapter.createVirtualAccount(owner);
  intents.rows.push({ ...intent, id: 'net', ...splitAmount(toStroops('23.90')) });
  const page = await adapter.fetchHistory(merchant);
  const results = adapter.processHistory(page);
  assert.deepEqual(results.map(result => result.type), ['funds_received', 'payment_submitted', 'payment_processed']);
  assert.ok(results.every(result => result.intent_id === intent.id && result.delivery === 'SIMULATED'));
  assert.equal(effects.length, 2);
  assert.equal(effects[0].effect.type, 'funds_received');
  const final = effects[1].effect;
  assert.deepEqual(final, {
    type: 'payment_processed', deposit_id: 'deposit', bridge_transfer_id: 'transfer', amount,
    merchant_wallet: 'first-wallet', merchant_amount: toStroops('23.90'), fee_amount: toStroops('1'),
    bridge_fee: toStroops('0.10'), environment: 'BRIDGE-SANDBOX', simulated: true, confirmed: true,
  });
  assert.equal(final.merchant_amount + final.fee_amount + final.bridge_fee, amount);
  assert.ok(adapter.processHistory(page).every(result => result.status === 'DUPLICATE'));
  assert.equal(effects.length, 2);
});

test('matching excludes other merchants, paths, closed and expired intents; one deposit owns a snapshot', async () => {
  const { adapter, intents, effects } = fixture();
  await adapter.createVirtualAccount(owner);
  for (const invalid of [{ merchant_id: 'other' }, { path: 'A_STELLAR' }, { status: 'EXPIRED' },
    { expires_at: new Date(time).toISOString() }, { expires_at: 'invalid' }]) {
    intents.rows.push({ ...intent, id: randomUUID(), ...invalid });
  }
  assert.equal(adapter.processActivity(received).intent_id, intent.id);
  const repeat = { ...received, id: 'another', deposit_id: 'another' };
  assert.equal(adapter.processActivity(repeat).status, 'MANUAL_REVIEW');
  intents.rows = [];
  assert.equal(adapter.processActivity(processed).intent_id, intent.id);
  assert.equal(effects.length, 2);
  assert.equal(effects[1].effect.bridge_transfer_id, null);
});

test('missing, ambiguous, misdirected and conflicting deposits stay in review without effects', async () => {
  for (const [orders, changes] of [
    [[], {}], [[intent, { ...intent, id: 'also-open' }], {}], [[intent], { amount: '24.9999999' }],
    [[intent], { virtual_account_id: 'other' }], [[intent], { customer_id: 'other' }], [[intent], { currency: 'eur' }],
    [[{ ...intent, fee_amount: intent.fee_amount + 1n }], {}], [[intent], { amount: '25.00000001' }],
    [[intent], { destination: { address: 'fee-wallet' } }], [[intent], { destination_payment_rail: 'base' }],
    [[intent], { deposit_id: null }], [[intent], { amount: 25 }], [[intent], { amount: '-1' }],
    [[{ ...intent, created_at: new Date(time + 1).toISOString() }], {}],
  ]) {
    const { adapter, intents, effects } = fixture();
    await adapter.createVirtualAccount(owner);
    intents.rows = orders;
    assert.equal(adapter.processActivity({ ...received, ...changes }).status, 'MANUAL_REVIEW');
    assert.equal(effects.length, 0);
  }
});

test('no delivery from estimates, misdirected activity, combined deposits or changed identifiers', async () => {
  for (const changes of [
    { receipt: undefined }, { receipt: { initial_amount: '25', final_amount: '24' } },
    { receipt: { ...processed.receipt, final_amount: null } }, { developer_fee_amount: '2' },
    { amount: '23.89' }, { transfer_id: 'transfer', bridge_transfer_id: 'conflict' },
    { receipt: { ...processed.receipt, initial_amount: '26' } }, { receipt: { ...processed.receipt, final_amount: '24' } },
    { destination_address: 'another-wallet' }, { combined_from: ['other'] }, { transfer_id: 'conflict' },
  ]) {
    const { adapter, effects } = fixture();
    await adapter.createVirtualAccount(owner);
    adapter.processActivity(received);
    adapter.processActivity(submitted);
    assert.equal(adapter.processActivity({ ...processed, ...changes }).status, 'MANUAL_REVIEW');
    assert.equal(effects.length, 1);
  }
});

test('flat activity fields report actuals, not the expected split; a transfer cannot fund two deposits', async () => {
  const { adapter, intents, effects } = fixture();
  await adapter.createVirtualAccount(owner);
  adapter.processActivity(received);
  adapter.processActivity(submitted);
  const actual = adapter.processActivity({ ...processed, receipt: undefined, developer_fee_amount: '1.10' });
  assert.equal(actual.fee_amount, toStroops('1.10'));
  assert.equal(actual.merchant_amount, toStroops('23.90'));
  intents.rows = [{ ...intent, id: 'another' }];
  const other = { ...received, id: 'another', deposit_id: 'another', transfer_id: 'transfer' };
  assert.equal(adapter.processActivity(other).status, 'MANUAL_REVIEW');
  assert.equal(effects.length, 2);
});

test('refunds and failed returns are journaled once, never as a successful delivery', async () => {
  for (const type of ['refund', 'refunded', 'refund_failed']) {
    const { adapter, effects } = fixture();
    await adapter.createVirtualAccount(owner);
    adapter.processActivity(received);
    adapter.processActivity({ ...received, id: 'return-started', type: 'refund_in_flight' });
    adapter.processActivity({ ...received, id: 'return', type });
    adapter.processActivity({ ...received, id: 'return-replayed', type });
    assert.equal(adapter.processActivity(processed).status, 'MANUAL_REVIEW');
    assert.deepEqual(effects.map(({ effect }) => effect.type), ['funds_received', type === 'refund_failed' ? 'error' : 'refunded']);
  }
});

test('only a confirmed return can reverse a bound deposit after the payment window', async () => {
  let clock = time;
  const { adapter, effects } = fixture({ now: () => clock });
  await adapter.createVirtualAccount(owner);
  adapter.processActivity(received);
  clock = Date.parse(intent.expires_at) + 60_000;
  const late = { ...received, created_at: new Date(clock).toISOString() };
  adapter.processActivity({ ...late, id: 'pending', type: 'refund_in_flight' });
  assert.equal(effects.length, 1);
  adapter.processActivity({ ...late, id: 'returned', type: 'refunded' });
  assert.deepEqual(effects.map(row => row.effect.type), ['funds_received', 'refunded']);
  assert.equal(adapter.processActivity({ ...late, id: 'unrelated', type: 'refunded', deposit_id: 'unknown' }).status, 'MANUAL_REVIEW');
  assert.equal(effects.length, 2);
});

test('a failed ledger write can be retried after restart without matching the deposit again', async t => {
  const { adapter, ledger, intents, effects, options } = fixture({ stateFile: stateFile(t) });
  await adapter.createVirtualAccount(owner);
  const record = ledger.recordBridge;
  ledger.recordBridge = () => { throw new Error('unavailable'); };
  assert.throws(() => adapter.processActivity(received), /unavailable/);
  intents.rows = [];
  ledger.recordBridge = record;
  const restart = createBridgeAdapter(options);
  assert.equal(restart.pendingCount(), 1);
  restart.retryPending();
  assert.equal(restart.pendingCount(), 0);
  restart.processActivity(received);
  assert.equal(effects.length, 1);
  assert.equal(effects[0].order.id, intent.id);
});
