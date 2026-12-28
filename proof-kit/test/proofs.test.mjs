import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Keypair, Transaction } from '@stellar/stellar-base';
import { BRIDGE_BASE_URL, HORIZON_URL, NETWORK_PASSPHRASE, USDC_ISSUER } from '../../lib/testnet.mjs';
import { readOrders } from '../lib.mjs';
import { reconciliation, services } from '../services.mjs';
import { directPayments, isTwoOfThree } from '../direct.mjs';
import { memoDeliveries, virtualAccountPayments, retryTransfer } from '../bridge.mjs';
import { redact } from '../t02-redact.mjs';

const order = (scenario, amount = 10_000_000n) => ({ order_id: randomUUID(), amount, scenario });

function env(t, vars) {
  for (const [name, value] of Object.entries(vars)) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
}

async function setup(t, respond) {
  const dir = mkdtempSync(join(tmpdir(), 'settlement-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const merchant = Keypair.random(), buyer = Keypair.random(), fee = Keypair.random().publicKey();
  env(t, {
    SETTLEMENT_STATE_DIR: dir, MERCHANT_ID: randomUUID(), FEE_ACCOUNT: fee, WALLET_DENYLIST: '',
    WALLET_SIGNER_SECRET: Keypair.random().secret(), BUYER_ADDRESS: buyer.publicKey(), BUYER_SECRET: buyer.secret(),
    BRIDGE_API_KEY: `sk-test-${randomUUID()}`, BRIDGE_CUSTOMER_ID: randomUUID(),
  });
  let sequence = 0n;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(options.redirect, 'error');
    if (endpoint.origin === HORIZON_URL && /^\/accounts\/G[A-Z2-7]+$/.test(endpoint.pathname)) {
      const key = endpoint.pathname.split('/').at(-1);
      return Response.json({ account_id: key, sequence: String(++sequence),
        thresholds: { med_threshold: key === fee ? 2 : 1 },
        signers: key === fee ? [1, 1, 1].map(weight => ({ weight })) : [{ key, weight: 1 }],
        balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, is_authorized: true }],
      });
    }
    return respond(endpoint, options);
  });
  const ctx = services();
  const challenge = await ctx.registry.registerWallet(ctx.merchant_id, merchant.publicKey());
  const tx = new Transaction(challenge, NETWORK_PASSPHRASE);
  tx.sign(merchant);
  await ctx.registry.verifyWallet(ctx.merchant_id, tx.toXDR());
  return ctx;
}

test('direct proof uses real XDR, one submission per order, confirmed split and exception cases', async t => {
  const history = new Map();
  let posts = 0;
  const ctx = await setup(t, (url, options) => {
    assert.equal(url.origin, HORIZON_URL);
    if (url.pathname === '/transactions' && options.method === 'POST') {
      posts++;
      const tx = new Transaction(options.body.get('tx'), NETWORK_PASSPHRASE);
      assert.ok(Keypair.fromPublicKey(tx.source).verify(tx.hash(), tx.signatures[0].signature()));
      const hash = tx.hash().toString('hex');
      const record = { hash, successful: true, source_account: tx.source, memo_type: tx.memo.type,
        memo: tx.memo.value?.toString(), operation_count: tx.operations.length, created_at: new Date().toISOString() };
      const operations = tx.operations.map(op => ({ asset_type: 'credit_alphanum4', asset_issuer: op.asset.issuer,
        asset_code: op.asset.code, type: op.type, from: tx.source, to: op.destination, amount: op.amount, transaction_hash: hash }));
      history.set(hash, { record, operations });
      return Response.json(record);
    }
    if (url.pathname.endsWith('/transactions')) {
      return Response.json({ _embedded: { records: [...history.values()].map(h => h.record).reverse() } });
    }
    const [, , hash, resource] = url.pathname.split('/');
    const { record, operations } = history.get(hash);
    return Response.json(resource ? { _embedded: { records: operations } } : record);
  });
  const report = { results: [] };
  const cases = ['exact', 'under', 'over', 'no_memo', 'duplicate', 'timeout'];
  const orders = cases.map(kind => order(kind));
  assert.equal(await directPayments(ctx, orders, report), true);
  assert.equal(posts, cases.length);
  assert.deepEqual(report.results.map(row => row.status), ['SETTLED', 'UNDERPAID', 'OVERPAID', 'MANUAL_REVIEW', 'SETTLED', 'SETTLED']);
  assert.equal(report.results[4].requests, 3);
  assert.equal(report.results[5].queries, 1);
  assert.equal(ctx.ledger.trialBalance(), 0n);
  assert.equal(ctx.ledger.reconcile(ctx.intents.list()).pass, false);
  const resumed = services();
  assert.equal(await directPayments(resumed, [orders[1]], { results: [] }), true);
  assert.equal(posts, cases.length);
  assert.equal(resumed.detector.observations().length, cases.length);
  assert.equal(isTwoOfThree({ signers: [{ weight: 1 }, { weight: 1 }, { weight: 2 }], thresholds: { med_threshold: 2 } }), false);
});

test('sandbox history and signed webhook produce one simulated delivery, no on-chain confirmation', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const deposit_id = randomUUID(), virtual_account_id = randomUUID();
  env(t, { BRIDGE_WEBHOOK_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }) });
  let events;
  const ctx = await setup(t, (url, options) => {
    assert.ok(url.href.startsWith(BRIDGE_BASE_URL));
    const body = options.body && JSON.parse(options.body);
    if (url.pathname.endsWith('/virtual_accounts')) return Response.json({ id: virtual_account_id, ...body });
    if (url.pathname.endsWith('/simulate_deposit')) {
      const common = { virtual_account_id, deposit_id, created_at: new Date().toISOString(), currency: 'usd' };
      const processed = { ...common, type: 'payment_processed', id: randomUUID(),
        amount: '9.59', developer_fee_amount: '0.4', exchange_fee_amount: '0.01', transfer_id: randomUUID() };
      events = [processed, { ...common, type: 'payment_submitted', amount: '9.59', id: randomUUID() },
        { ...common, type: 'funds_received', amount: body.amount, id: randomUUID() }];
      const raw = JSON.stringify({ event_id: randomUUID(), event_category: 'virtual_account.activity', event_object: processed });
      const now = Date.now();
      const digest = createHash('sha256').update(`${now}.${raw}`).digest();
      const signature = `t=${now},v0=${sign('sha256', digest, privateKey).toString('base64')}`;
      writeFileSync(process.env.BRIDGE_WEBHOOK_CAPTURE, JSON.stringify({ body: raw, headers: { 'X-Webhook-Signature': signature } }));
      return Response.json({ success: true, deposit_id });
    }
    assert.ok(url.pathname.endsWith('/history'));
    return Response.json({ data: events });
  });
  env(t, { BRIDGE_WEBHOOK_CAPTURE: join(process.env.SETTLEMENT_STATE_DIR, 'capture.json') });
  const report = { results: [] };
  assert.equal(await virtualAccountPayments(ctx, [order('bridge', 100_000_000n)], report), true);
  assert.equal(report.webhook, 'PASS');
  assert.equal(report.results[0].activity.length, 3);
  assert.equal(ctx.ledger.entries.length, 2);
  const summary = reconciliation(ctx);
  assert.ok(summary.pass);
  assert.equal(summary.pending, 0);
  assert.equal(summary.rows[0].status, 'SIMULATED');
  assert.equal(summary.rows[0].stellar_tx_hash, null);
  assert.equal(ctx.intents.list()[0].status, 'AWAITING_PAYMENT');
});

test('reconciliation reports unposted Bridge effects without draining the queue', async t => {
  const virtual_account_id = randomUUID();
  const ctx = await setup(t, (_, options) => Response.json({ id: virtual_account_id, ...JSON.parse(options.body) }));
  const bridge = ctx.bridge();
  await bridge.createVirtualAccount({ merchant_id: ctx.merchant_id, customer_id: process.env.BRIDGE_CUSTOMER_ID });
  await ctx.issue(order('bridge'));
  t.mock.method(ctx.ledger, 'recordBridge', () => { throw new Error('ledger offline'); });
  assert.throws(() => bridge.processActivity({
    virtual_account_id, deposit_id: randomUUID(), id: randomUUID(), type: 'funds_received',
    created_at: new Date().toISOString(), amount: '1.00', currency: 'usd',
  }), /ledger offline/);
  const resumed = services();
  const report = reconciliation(resumed);
  assert.equal(report.pass, false);
  assert.equal(report.pending, 1);
  assert.equal(resumed.ledger.entries.length, 0);
  resumed.bridge().retryPending();
  assert.equal(reconciliation(resumed).pending, 0);
  assert.equal(resumed.ledger.entries.length, 1);
});

test('Bridge duplicate and interrupted POST tools prove identity without a second remote object', async t => {
  const writes = new Map();
  const ctx = await setup(t, (url, options) => {
    assert.equal(url.href, `${BRIDGE_BASE_URL}/transfers`);
    const key = options.headers['Idempotency-Key'];
    if (!writes.has(key)) writes.set(key, randomUUID());
    return Response.json({ id: writes.get(key) });
  });
  for (const scenario of ['duplicate', 'timeout']) {
    const report = { results: [] };
    assert.equal(await retryTransfer(ctx, [order(scenario)], scenario, report), true);
    assert.equal(report.results[0].response_loss_injected, scenario === 'timeout');
    assert.equal(report.results[0].attempts, scenario === 'timeout' ? 3 : 2);
  }
  assert.equal(writes.size, 2);
  assert.equal(ctx.ledger.entries.length, 0);
});

test('memo deliveries match equal amounts by intent ID; an unfunded or altered transfer cannot pass', async t => {
  const remote = new Map();
  let advance = true, alter = row => row;
  const next = { awaiting_funds: 'funds_received', funds_received: 'payment_submitted', payment_submitted: 'payment_processed' };
  const ctx = await setup(t, (url, options) => {
    if (options.method === 'POST') {
      const row = { id: randomUUID(), state: 'awaiting_funds', currency: 'usd', ...JSON.parse(options.body) };
      remote.set(row.id, row);
      return Response.json(row);
    }
    const row = remote.get(url.pathname.split('/').at(-1));
    if (advance) row.state = next[row.state] ?? row.state;
    if (row.state === 'payment_processed') row.receipt = { initial_amount: '10.0', developer_fee: '0.4', exchange_fee: '0.0', final_amount: '9.6' };
    return Response.json(alter({ ...row, updated_at: new Date().toISOString() }));
  });
  const run = async orders => {
    const report = { results: [] };
    return [await memoDeliveries(ctx, orders, report, { polls: 5, waitMs: 1 }), report.results];
  };
  const orders = Array.from({ length: 5 }, () => order('transfer', 100_000_000n));
  const [pass, rows] = await run(orders);
  assert.equal(pass, true);
  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.deepEqual(row.states_observed, ['funds_received', 'payment_submitted', 'payment_processed']);
    assert.equal(row.transfer.destination.blockchain_memo, row.intent_id);
  }
  assert.ok(reconciliation(ctx).pass);
  assert.equal(ctx.ledger.entries.length, 10);
  assert.equal((await run(orders))[0], true);
  assert.equal(remote.size, 5);
  advance = false;
  assert.equal((await run([order('transfer', 100_000_000n)]))[0], false);
  advance = true;
  alter = row => ({ ...row, destination: { ...row.destination, blockchain_memo: 'BRIDGE' } });
  const [altered, [bad]] = await run([order('transfer', 100_000_000n)]);
  assert.equal(altered, false);
  assert.equal(bad.status, 'MANUAL_REVIEW');
  assert.equal(ctx.ledger.entries.length, 10);
});

test('orders have no default identifiers; unknown fields, floating amounts and duplicates fail', t => {
  const valid = { ...order('exact'), amount: '100' };
  for (const list of [[], [valid, valid], [{ ...valid, address: 'other' }], [{ ...valid, amount: 100 }], [{ ...valid, scenario: 'other' }]]) {
    env(t, { T01_ORDERS: JSON.stringify(list) });
    assert.throws(() => readOrders('T01_ORDERS', ['exact']));
  }
});

test('redaction allowlists protocol data and drops personal, bank, secret and free-text fields at every depth', () => {
  const address = Keypair.random().publicKey();
  const id = randomUUID();
  const safe = redact({ data: [{ id, signature: 'hidden', customer_id: '1234567890', phone: 1234,
    receipt: { developer_fee: '0.40', url: 'hidden', sender_name: 'hidden' },
    destination: { address, currency: 'usdc', blockchain_memo: 'hidden' }, transfer: { blockchain_memo: 'PI-20261226-0000' },
    account: { name: 'hidden', email: 'hidden', routing_number: 123 }, extra: ['hidden'] }] });
  assert.deepEqual(safe, { data: [{ id, receipt: { developer_fee: '0.40' }, destination: { address, currency: 'usdc' },
    transfer: { blockchain_memo: 'PI-20261226-0000' } }] });
});
