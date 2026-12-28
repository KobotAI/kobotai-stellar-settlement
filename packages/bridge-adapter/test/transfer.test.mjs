import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger } from '@kobotai/ledger';
import { createBridgeAdapter } from '../src/index.mjs';
import { splitAmount, toStroops } from '../../../lib/amounts.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const time = Date.now();
const wallet = 'merchant-wallet';
const customer_id = 'customer';
const makeIntent = id => ({
  id, order_id: randomUUID(), merchant_id: 'shop', merchant_wallet: wallet, ...splitAmount(toStroops('25')),
  path: 'B_BRIDGE', status: 'AWAITING_PAYMENT',
  created_at: new Date(time - 60_000).toISOString(), expires_at: new Date(time + 60_000).toISOString(),
});
const receipt = { initial_amount: '25.0', developer_fee: '1.0', exchange_fee: '0.08', gas_fee: '0.02', final_amount: '23.90',
  initial_amount_currency: 'usd', final_amount_currency: 'usdc' };

async function fixture(t, ids = ['PI-20261226-0000'], overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const intents = { rows: ids.map(makeIntent), list() { return structuredClone(this.rows); } };
  const ledger = new Ledger({ feeAccount: 'fee-wallet' });
  const remote = new Map();
  const options = {
    registry: { async getActiveWallet() { return wallet; } }, intents, ledger, feeAccount: 'fee-wallet',
    apiKey: `sk-test-${randomUUID()}`, webhookPublicKey: publicKey, now: () => time, stateFile: join(dir, 'bridge'),
    async fetchImpl(url, { method, body }) {
      if (method === 'GET') return Response.json(remote.get(url.split('/').at(-1)));
      const data = JSON.parse(body);
      const row = { id: randomUUID(), state: 'awaiting_funds', currency: 'usd', ...data, updated_at: new Date(time).toISOString() };
      remote.set(row.id, row);
      return Response.json(row);
    }, ...overrides,
  };
  const adapter = createBridgeAdapter(options);
  const transfers = [];
  for (const intent_id of ids) transfers.push(await adapter.createTransfer({ merchant_id: 'shop', customer_id, intent_id }));
  return { adapter, intents, ledger, remote, options, transfers };
}
const at = (row, state, changes = {}) => ({ ...row, state, ...(state === 'payment_processed' && { receipt }), ...changes });
const memo = (row, blockchain_memo) => ({ destination: { ...row.destination, blockchain_memo } });

function signed(row, event_id = randomUUID(), changes = {}) {
  const body = Buffer.from(JSON.stringify({ api_version: 'v0', event_id, event_category: 'transfer',
    event_type: 'transfer.updated.status_transitioned', event_object_id: row.id, event_object_status: row.state, event_object: row, ...changes }));
  const digest = createHash('sha256').update(`${time}.`).update(body).digest();
  return [body, `t=${time},v0=${sign('sha256', digest, privateKey).toString('base64')}`];
}

test('five equal amounts are told apart by memo alone and reconcile cleanly', async t => {
  const ids = [0, 1, 2, 3, 4].map(n => `PI-20261226-000${n}`);
  const { adapter, intents, ledger, transfers } = await fixture(t, ids);
  for (const state of ['awaiting_funds', 'funds_received', 'payment_submitted', 'payment_processed']) {
    for (const row of [...transfers].reverse()) {
      const result = adapter.processTransfer(at(row, state));
      assert.equal(result.status, 'MATCHED');
      assert.equal(result.matched_by, 'blockchain_memo');
      assert.equal(result.intent_id, row.destination.blockchain_memo);
    }
  }
  assert.equal(ledger.entries.length, 10);
  const report = ledger.reconcile(intents.list());
  assert.ok(report.pass);
  assert.equal(report.trial_balance, 0n);
  assert.equal(report.orphans, 0);
  assert.equal(ledger.entries.at(-1).fee_amount, toStroops('1'));
  assert.equal(ledger.entries.at(-1).bridge_fee, toStroops('0.10'));
});

test('a missing, unknown, swapped or altered memo goes to review and posts nothing', async t => {
  for (const [value, reason] of [[undefined, 'MISSING_MEMO'], ['', 'MISSING_MEMO'], ['PI-20261226-9999', 'NO_INTENT'],
    ['PI-20261226-0001', 'MEMO_MISMATCH'], ['BRIDGE', 'NO_INTENT']]) {
    const { adapter, ledger, transfers: [row] } = await fixture(t, ['PI-20261226-0000', 'PI-20261226-0001']);
    const result = adapter.processTransfer(at(row, 'payment_processed', memo(row, value)));
    assert.equal(result.reason, reason);
    assert.equal(adapter.processTransfer(at(row, 'funds_received')).status, 'MANUAL_REVIEW');
    assert.equal(ledger.entries.length, 0);
  }
  // Without the reference, the reserved transfer ID still exposes a swapped memo.
  const { adapter, ledger, transfers: [row] } = await fixture(t, ['PI-20261226-0000', 'PI-20261226-0001']);
  const swapped = at(row, 'payment_processed', { client_reference_id: null, ...memo(row, 'PI-20261226-0001') });
  assert.equal(adapter.processTransfer(swapped).reason, 'TRANSFER_MISMATCH');
  assert.equal(ledger.entries.length, 0);
});

test('a matching memo cannot excuse a wrong wallet, customer, amount, fee, currency or transfer', async t => {
  for (const change of [
    row => ({ destination: { ...row.destination, to_address: 'other' } }),
    row => ({ destination: { ...row.destination, to_address: undefined } }),
    row => ({ destination: { ...row.destination, payment_rail: 'base' } }),
    row => ({ destination: { ...row.destination, currency: 'eurc' } }),
    () => ({ on_behalf_of: 'other' }), () => ({ amount: '24.99' }), () => ({ amount: 25 }), () => ({ developer_fee: '0.99' }),
    () => ({ currency: 'eur' }), () => ({ id: randomUUID() }), () => ({ receipt: undefined }),
    () => ({ receipt: { ...receipt, final_amount: '24.00' } }), () => ({ receipt: { ...receipt, developer_fee: '2.0' } }),
    () => ({ receipt: { ...receipt, destination_address: 'other' } }), () => ({ receipt: { ...receipt, final_currency: 'eurc' } }),
    () => ({ destination_address: 'other' }), () => ({ destination_payment_rail: 'base' }),
    () => ({ updated_at: new Date(time + 120_000).toISOString() }),
  ]) {
    const { adapter, ledger, transfers: [row] } = await fixture(t);
    assert.equal(adapter.processTransfer(at(row, 'payment_processed', change(row))).status, 'MANUAL_REVIEW');
    assert.equal(ledger.entries.length, 0);
  }
});

test('signed transfer webhooks: tampering rejected, replay and polling overlap have one effect across a restart', async t => {
  const { adapter, ledger, options, transfers: [row] } = await fixture(t);
  const [raw, signature] = signed(at(row, 'funds_received'));
  assert.throws(() => adapter.handleWebhook(Buffer.concat([raw, Buffer.from(' ')]), signature), /signature/);
  assert.equal(ledger.entries.length, 0);
  assert.equal(adapter.handleWebhook(raw, signature).status, 'MATCHED');
  const restart = createBridgeAdapter(options);
  assert.equal(restart.handleWebhook(raw, signature).status, 'DUPLICATE');
  assert.equal(restart.handleWebhook(...signed(at(row, 'funds_received'))).status, 'DUPLICATE');
  assert.equal(restart.handleWebhook(...signed(at(row, 'payment_processed'))).status, 'MATCHED');
  assert.equal(restart.processTransfer(at(row, 'payment_processed')).status, 'DUPLICATE');
  assert.equal(ledger.entries.length, 2);
  for (const changes of [{ event_object_status: 'refunded' }, { event_object_id: 'other' }, { event_type: 'transfer.deleted' }]) {
    assert.throws(() => restart.handleWebhook(...signed(at(row, 'payment_processed'), randomUUID(), changes)), /envelope/);
  }
});

test('a repeated delivery with different or unreadable amounts goes to review and posts nothing more', async t => {
  const other = { ...receipt, exchange_fee: '0.18', final_amount: '23.80' };
  for (const [changed, reason] of [[{ ...receipt, final_amount: '100' }, 'INVALID_AMOUNTS'], [other, 'CONFLICTING_AMOUNTS'],
    [undefined, 'INVALID_AMOUNTS']]) {
    const { adapter, ledger, options, transfers: [row] } = await fixture(t);
    assert.equal(adapter.processTransfer(at(row, 'payment_processed')).status, 'MATCHED');
    const restart = createBridgeAdapter(options);
    assert.equal(restart.processTransfer(at(row, 'payment_processed')).status, 'DUPLICATE');
    const result = restart.handleWebhook(...signed(at(row, 'payment_processed', { receipt: changed })));
    assert.equal(result.status, 'MANUAL_REVIEW');
    assert.equal(result.reason, reason);
    assert.equal(ledger.entries.length, 2);
    const events = restart.listEvents().filter(event => event.type === 'payment_processed');
    assert.deepEqual(events.map(event => event.status), ['MATCHED', 'MANUAL_REVIEW']);
    assert.equal(events[0].merchant_amount, toStroops('23.90'));
  }
});

test('skipped or late states never add a leg', async t => {
  const { adapter, ledger, transfers: [row] } = await fixture(t);
  assert.equal(adapter.processTransfer(at(row, 'payment_processed')).status, 'MATCHED');
  assert.deepEqual(ledger.entries.map(entry => entry.type), ['funds_received', 'payment_processed']);
  assert.equal(adapter.processTransfer(at(row, 'payment_submitted')).late, true);
  assert.equal(adapter.processTransfer(at(row, 'some_new_state')).status, 'IGNORED');
  assert.equal(ledger.entries.length, 2);
  assert.equal(adapter.processTransfer(at(row, 'refunded')).reason, 'CONFLICTING_STATE');
  assert.equal(ledger.entries.length, 2);
});

test('a returned transfer is not refunded until Bridge says so; cancellation before funding posts nothing', async t => {
  const { adapter, ledger, transfers: [row, other] } = await fixture(t, ['PI-20261226-0000', 'PI-20261226-0001']);
  adapter.processTransfer(at(row, 'payment_submitted'));
  adapter.processTransfer(at(row, 'returned'));
  adapter.processTransfer(at(row, 'refund_in_flight'));
  assert.equal(ledger.entries.length, 1);
  adapter.processTransfer(at(row, 'refunded'));
  assert.deepEqual(ledger.entries.map(entry => entry.type), ['funds_received', 'refunded']);
  assert.equal(ledger.trialBalance(), 0n);
  assert.equal(adapter.processTransfer(at(row, 'payment_processed')).status, 'MANUAL_REVIEW');
  adapter.processTransfer(at(other, 'canceled'));
  assert.equal(ledger.entries.length, 2);
});

test('cancellation before funding is final; after funding it needs a person', async t => {
  const { adapter, ledger, transfers: [row, funded] } = await fixture(t, ['PI-20261226-0000', 'PI-20261226-0001']);
  adapter.processTransfer(at(row, 'canceled'));
  assert.equal(adapter.processTransfer(at(row, 'payment_processed')).reason, 'CONFLICTING_STATE');
  assert.equal(ledger.entries.length, 0);
  adapter.processTransfer(at(funded, 'funds_received'));
  assert.equal(adapter.processTransfer(at(funded, 'canceled')).reason, 'CONFLICTING_STATE');
  assert.equal(ledger.entries.length, 1);
});

test('a refund with no observed funding, or dated before it, goes to review', async t => {
  for (const early of ['returned', 'refund_in_flight']) {
    const { adapter, ledger, transfers: [row] } = await fixture(t);
    adapter.processTransfer(at(row, early));
    assert.equal(adapter.processTransfer(at(row, 'refunded')).reason, 'MISSING_FUNDS_RECEIVED');
    assert.equal(ledger.entries.length, 0);
  }
  const { adapter, ledger, transfers: [row] } = await fixture(t);
  adapter.processTransfer(at(row, 'funds_received'));
  const backdated = at(row, 'refunded', { updated_at: new Date(time - 30_000).toISOString() });
  assert.equal(adapter.processTransfer(backdated).reason, 'INVALID_RETURN_TIME');
  assert.equal(ledger.entries.length, 1);
});

test('a repeated state with changed details is not a duplicate and blocks delivery', async t => {
  const { adapter, ledger, transfers: [row] } = await fixture(t);
  assert.equal(adapter.processTransfer(at(row, 'funds_received')).status, 'MATCHED');
  assert.equal(adapter.processTransfer(at(row, 'funds_received')).status, 'DUPLICATE');
  assert.equal(adapter.processTransfer(at(row, 'funds_received', memo(row, 'BRIDGE'))).status, 'MANUAL_REVIEW');
  assert.equal(adapter.processTransfer(at(row, 'payment_processed')).status, 'MANUAL_REVIEW');
  assert.equal(ledger.entries.length, 1);
  assert.ok(adapter.listEvents().some(event => event.type === 'funds_received' && event.status === 'MATCHED'));
});

test('a transfer from a virtual account deposit or another product is ignored', async t => {
  const { adapter, ledger, transfers: [row] } = await fixture(t);
  const foreign = at(row, 'payment_processed', { id: randomUUID(), client_reference_id: null, ...memo(row, 'BRIDGE') });
  assert.equal(adapter.processTransfer(foreign).status, 'IGNORED');
  assert.equal(adapter.listEvents().length, 0);
  assert.equal(ledger.entries.length, 0);
});

test('a lost creation response still binds the webhook, once, by memo and reference', async t => {
  const { ledger, options, intents, remote } = await fixture(t, []);
  intents.rows = [makeIntent('PI-20261226-0000')];
  const request = { merchant_id: 'shop', customer_id, intent_id: 'PI-20261226-0000' };
  const send = options.fetchImpl;
  const lossy = createBridgeAdapter({ ...options, async fetchImpl(url, init) {
    if (!remote.size) await send(url, init);
    throw new DOMException('Response lost', 'TimeoutError');
  } });
  await assert.rejects(lossy.createTransfer(request), /transport/);
  await assert.rejects(lossy.fetchTransfer(request), /Unknown transfer/);
  const [row] = remote.values();
  // The signed creation event restores the ID, so polling can resume before any funding.
  assert.equal(lossy.handleWebhook(...signed(at(row, 'awaiting_funds'), randomUUID(), { event_type: 'transfer.created' })).status, 'MATCHED');
  const resumed = createBridgeAdapter(options);
  assert.equal((await resumed.fetchTransfer(request)).id, row.id);
  assert.equal(lossy.handleWebhook(...signed(at(row, 'payment_processed'))).status, 'MATCHED');
  assert.equal(ledger.entries.length, 2);
  const second = at(row, 'payment_processed', { id: randomUUID() });
  assert.equal(lossy.processTransfer(second).reason, 'TRANSFER_MISMATCH');
  assert.equal(ledger.entries.length, 2);
});

test('fetchTransfer reads only the reserved transfer', async t => {
  const { adapter, remote, transfers: [row] } = await fixture(t);
  assert.equal((await adapter.fetchTransfer({ intent_id: 'PI-20261226-0000' })).id, row.id);
  remote.set(row.id, { ...row, id: 'other' });
  await assert.rejects(adapter.fetchTransfer({ intent_id: 'PI-20261226-0000' }), /another transfer/);
  await assert.rejects(adapter.fetchTransfer({ intent_id: 'PI-20261226-0001' }), /Unknown transfer/);
});
