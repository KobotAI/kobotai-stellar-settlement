import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Keypair } from '@stellar/stellar-base';
import { HORIZON_URL, USDC_ISSUER } from '../../../lib/testnet.mjs';
import { createPaymentIntents } from '../../payment-intents/src/index.mjs';
import { Ledger } from '../../ledger/src/index.mjs';
import { classify, createHorizonDetector } from '../src/index.mjs';

async function fixture() {
  const key = () => Keypair.random().publicKey();
  const feeAccount = key(), merchant = key(), buyer = key();
  const registry = { getActiveWallet: async () => merchant, listActiveWallets: async () => [merchant] };
  const intents = createPaymentIntents({ registry, feeAccount, loadAccount: async account_id => ({ account_id, sequence: '1' }) });
  const ledger = new Ledger({ feeAccount });
  const issue = () => intents.createIntent({
    order_id: randomUUID(), merchant_id: 'shop', amount: 10_000_000n, path: 'A_DIRECT', buyer_address: buyer,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const records = new Map();
  async function makePayment() {
    const intent = await issue();
    const tx = {
      hash: intent.tx_hash, memo_type: 'text', memo: intent.id, successful: true, source_account: buyer,
      created_at: new Date().toISOString(), operation_count: 2,
    };
    const op = (to, amount) => ({
      transaction_hash: tx.hash, type: 'payment', asset_type: 'credit_alphanum4', asset_code: 'USDC',
      asset_issuer: USDC_ISSUER, from: buyer, to, amount,
    });
    const operations = [op(merchant, '0.9600000'), op(feeAccount, '0.0400000')];
    const payment = { intent, tx, operations };
    records.set(tx.hash, payment);
    return payment;
  }
  async function fetchImpl(url, options) {
    assert.ok(url.startsWith(HORIZON_URL + '/transactions/'));
    assert.equal(options.redirect, 'error');
    const [, , hash, endpoint] = new URL(url).pathname.split('/');
    const { tx, operations } = records.get(hash);
    return Response.json(endpoint ? { _embedded: { records: operations } } : tx);
  }
  const config = { registry, feeAccount, intents, ledger, fetchImpl };
  return { config, merchant, makePayment, records, ...await makePayment() };
}

test('two streams and a later replay produce one observed, journaled settlement', async () => {
  const { tx, config, operations } = await fixture();
  operations.reverse();
  const detector = createHorizonDetector(config);
  const pay = () => detector.processTransaction(tx.hash);
  const [a, b] = await Promise.all([pay(), pay()]);
  assert.equal(a.status, 'SETTLED');
  assert.equal(b.duplicate, true);
  assert.equal((await pay()).duplicate, true);
  assert.equal(detector.observations().length, 1);
  assert.equal(config.intents.get(tx.memo).status, 'SETTLED');
  assert.equal(config.ledger.entries.length, 1);
  assert.equal(config.ledger.reconcile(config.intents.list()).pass, true);
});

test('a refund must be a separate, later Horizon payment bound to the original order and buyer', async () => {
  const { tx, intent, merchant, operations, records, config } = await fixture();
  const detector = createHorizonDetector(config);
  await detector.processTransaction(tx.hash);
  const hash = randomBytes(32).toString('hex');
  const refund = { ...tx, source_account: merchant, hash, operation_count: 1, memo: 'different' };
  const payment = { ...operations[0], transaction_hash: hash, from: merchant, to: intent.buyer_address, amount: '0.1' };
  records.set(hash, { tx: refund, operations: [payment] });
  await assert.rejects(detector.processRefund(intent.id, hash), /not confirmed/);
  refund.memo = intent.id;
  refund.created_at = new Date(Date.parse(tx.created_at) - 1000).toISOString();
  await assert.rejects(detector.processRefund(intent.id, hash), /not confirmed/);
  refund.created_at = new Date(Date.parse(tx.created_at) + 1000).toISOString();
  assert.equal(await detector.processRefund(intent.id, hash), true);
  await assert.rejects(detector.processRefund(intent.id, hash), /Duplicate/);
  const report = config.ledger.reconcile(config.intents.list());
  assert.equal(report.rows[0].refunded_amount, 1_000_000n);
  assert.equal(report.trial_balance, 0n);
});

test('only the correct fee and destination permit an underpayment or excess classification', async () => {
  for (const [paid, status, action] of [['0.9599999', 'UNDERPAID', 'PROMPT_BUYER'], ['0.9600001', 'OVERPAID', 'MERCHANT_REFUND']]) {
    const { config, tx, operations } = await fixture();
    operations[0].amount = paid;
    const result = await createHorizonDetector(config).processTransaction(tx.hash);
    assert.equal(result.status, status);
    assert.equal(result.action, action);
    assert.equal(config.intents.get(tx.memo).status, status);
    assert.equal(config.ledger.trialBalance(), 0n);
    const report = config.ledger.reconcile(config.intents.list());
    assert.equal(report.pass, false);
    assert.equal(report.rows[0].variance, status === 'UNDERPAID' ? -1n : 1n);
  }
});

test('fee, memo, source, asset, expiry, sequence and transaction boundaries cannot be bypassed by a matching total', async () => {
  const { config, intent, tx, operations: [m, f] } = await fixture();
  const check = (changes, ops = [m, f], order = intent) => classify(order, { ...tx, ...changes }, ops, config.feeAccount);
  for (const result of [
    check({ memo_type: 'none', memo: undefined }), check({ memo: 'not-open' }), check({}, [m, f], null),
    check({}, [m, f], { ...intent, status: 'SETTLED' }), check({ source_account: m.to }),
    check({ created_at: new Date(Date.parse(intent.expires_at) + 1000).toISOString() }),
    check({ operation_count: 1 }, [m]), check({}, [{ ...m, amount: '0.95' }, { ...f, amount: '0.05' }]),
    check({}, [m, { ...f, to: m.to }]), check({}, [m, { ...f, from: m.to }]),
    check({}, [{ ...m, asset_issuer: f.to }, f]), check({}, [m, { ...f, type: 'path_payment_strict_send' }]),
    check({}, [{ ...m, amount: '0.96000001' }, f]), check({}, [m, { ...f, transaction_hash: randomBytes(32).toString('hex') }]),
    check({}, [m, f], { ...intent, tx_hash: randomBytes(32).toString('hex') }),
  ]) {
    assert.equal(result.status, 'MANUAL_REVIEW');
    assert.equal(result.action, 'ALERT');
  }
  assert.equal(check({ successful: false }).status, 'IGNORED');
});

test('no memo goes to review without attributing any order; incomplete reads are retried', async () => {
  const { config, tx, operations, intent } = await fixture();
  const detector = createHorizonDetector(config);
  const fee = operations.pop();
  await assert.rejects(detector.processTransaction(tx.hash), /Incomplete/);
  assert.deepEqual(detector.observations(), []);
  operations.push(fee);
  tx.memo_type = 'none';
  delete tx.memo;
  const outcome = await detector.processTransaction(tx.hash);
  assert.equal(outcome.status, 'MANUAL_REVIEW');
  assert.equal(outcome.intent_id, undefined);
  assert.equal(config.intents.get(intent.id).status, 'AWAITING_PAYMENT');
  assert.deepEqual(config.ledger.entries, []);
});

test('recovery after a journal write and before SETTLED does not post twice', async () => {
  const { config, tx } = await fixture();
  const detector = createHorizonDetector({ ...config, ledger: {
    has: () => false,
    recordDirect(...args) { config.ledger.recordDirect(...args); throw new Error('interrupted'); },
  } });
  await assert.rejects(detector.processTransaction(tx.hash), /interrupted/);
  assert.equal(config.intents.get(tx.memo).status, 'FUNDED');
  assert.equal((await createHorizonDetector(config).processTransaction(tx.hash)).status, 'SETTLED');
  assert.equal(config.ledger.entries.length, 1);
});

test('SSE reconnects from the processed token, ignores overlapping pages and resumes after restart', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'testnet-detector-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { config, merchant, tx, makePayment } = await fixture();
  const second = (await makePayment()).tx;
  const third = (await makePayment()).tx;
  const firstToken = 9007199254740993n;
  const cursors = [], watched = new Set(), errors = [];
  let control, attempt = 0, failOnce = true;
  const stream = data => new Response(data, { headers: { 'Content-Type': 'text/event-stream' } });
  const event = (transaction, token) => 'event: message\r\ndata: ' + JSON.stringify({
    type: 'payment', asset_code: 'USDC', to: merchant, transaction_hash: transaction.hash, paging_token: String(token),
  }) + '\r\n\r\n';
  const fetchImpl = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(options.redirect, 'error');
    if (pathname.startsWith('/transactions/')) {
      if (pathname.includes(second.hash) && failOnce) {
        failOnce = false;
        return new Response(null, { status: 503 });
      }
      return config.fetchImpl(url, options);
    }
    const address = pathname.split('/')[2];
    watched.add(address);
    assert.equal(options.headers.Accept, 'text/event-stream');
    if (address !== merchant) return stream(': keep alive\n\n');
    cursors.push(searchParams.get('cursor'));
    switch (++attempt) {
      case 1: return stream('event: open\ndata: "hello"\n\n' + event(tx, firstToken) + 'data: {"interrupted"');
      case 2: case 3: return stream(event(tx, firstToken) + event(second, firstToken + 1n));
      case 5: return stream(event(second, firstToken + 1n) + event(third, firstToken + 2n));
      default: control.abort(); return stream('');
    }
  };
  async function run() {
    control = new AbortController();
    const detector = createHorizonDetector({ ...config, stateFile: join(dir, 'cursor.state'), fetchImpl });
    await detector.run({ signal: control.signal, retryMs: 2, onError: e => errors.push(e) });
    return detector;
  }
  const firstRun = await run();
  assert.equal(firstRun.cursorFor(merchant), String(firstToken + 1n));
  assert.deepEqual(watched, new Set([merchant, config.feeAccount]));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].cursor, String(firstToken));
  assert.equal(config.ledger.entries.length, 2);
  const restarted = await run();
  assert.deepEqual(cursors, ['0', firstToken, firstToken, firstToken + 1n, firstToken + 1n, firstToken + 2n].map(String));
  assert.equal((await restarted.processTransaction(tx.hash)).duplicate, true);
  assert.deepEqual(restarted.observations().map(row => row.stellar_tx_hash), [tx.hash, second.hash, third.hash]);
  assert.equal(config.ledger.entries.length, 3);
  assert.equal(config.ledger.reconcile(config.intents.list()).pass, true);
});
