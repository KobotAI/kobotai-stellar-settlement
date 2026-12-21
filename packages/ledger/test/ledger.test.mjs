import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { splitAmount } from '../../../lib/amounts.mjs';
import { USDC_ISSUER } from '../../../lib/testnet.mjs';
import { Ledger } from '../src/index.mjs';

const hash = () => randomBytes(32).toString('hex');
const txHash = hash();
const intent = {
  id: 'direct', order_id: randomUUID(), path: 'A_DIRECT', status: 'FUNDED', ...splitAmount(250_000_000n),
  merchant_wallet: 'wallet', buyer_address: 'buyer', tx_hash: txHash, stellar_tx_hash: txHash,
};
const direct = { ...splitAmount(intent.amount), confirmed: true, stellar_tx_hash: txHash,
  buyer_address: 'buyer', fee_account: 'fee', merchant_wallet: 'wallet' };
const settled = { ...intent, status: 'SETTLED' };
const bridge = { id: 'bridge', order_id: randomUUID(), merchant_wallet: 'wallet', path: 'B_BRIDGE',
  status: 'AWAITING_PAYMENT', ...splitAmount(250_000_000n) };
const deposit = { type: 'funds_received', deposit_id: 'deposit', environment: 'BRIDGE-SANDBOX', simulated: true,
  bridge_transfer_id: null, amount: bridge.amount, confirmed: true, merchant_wallet: 'wallet' };
const delivery = { ...deposit, type: 'payment_processed', bridge_transfer_id: 'transfer',
  merchant_amount: 239_000_000n, fee_amount: 10_000_000n, bridge_fee: 1_000_000n };

test('balanced direct and simulated receipts are durable and reconcile without a merchant balance', t => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { feeAccount: 'fee', stateFile: join(dir, 'ledger.state') };
  const ledger = new Ledger(config);
  ledger.recordDirect(intent, direct);
  ledger.recordBridge(bridge, deposit);
  ledger.recordBridge(bridge, delivery);
  const resumed = new Ledger(config);
  assert.equal(resumed.balance, undefined);
  assert.throws(() => resumed.recordDirect(intent, direct), /Duplicate/);
  assert.equal(resumed.recordBridge(bridge, delivery), false);
  assert.throws(() => resumed.recordBridge(bridge, { ...delivery, fee_amount: 99n }), /Conflicting/);
  resumed.entries[0].lines[0].amount = 1n;
  assert.deepEqual(resumed.entries.map(e => e.lines.length), [3, 2, 4]);
  for (const entry of resumed.entries) assert.equal(entry.lines.reduce((n, l) => n + l.amount, 0n), 0n);
  assert.equal(resumed.trialBalance(), 0n);
  const report = resumed.reconcile([settled, bridge]);
  assert.equal(report.pass, true);
  assert.equal(report.orphans, 0);
  assert.deepEqual(report.rows.map(row => row.variance), [0n, 0n]);
  const [a, b] = report.rows;
  assert.equal(a.stellar_tx_hash, txHash);
  assert.equal(b.stellar_tx_hash, null);
  assert.equal(b.bridge_transfer_id, 'transfer');
  assert.equal(b.status, 'SIMULATED');
  assert.equal(b.bridge_fee, 1_000_000n);
});

test('fail closed on missing legs, unbalanced postings, unknown orders and mismatched transfer identity', () => {
  const ledger = new Ledger({ feeAccount: 'fee' });
  assert.equal(ledger.reconcile([]).pass, false);
  assert.equal(ledger.reconcile([bridge]).orphans, 1);
  assert.throws(() => ledger.recordDirect(intent, { ...direct, confirmed: false }));
  assert.throws(() => ledger.recordDirect(intent, { ...direct, fee_account: 'other' }));
  assert.throws(() => ledger.recordBridge(bridge, delivery), /deposit/);
  ledger.recordBridge(bridge, { ...deposit, bridge_transfer_id: 'transfer' });
  assert.throws(() => ledger.recordBridge(bridge, { ...delivery, bridge_transfer_id: 'another' }), /deposit/);
  assert.throws(() => ledger.recordBridge(bridge, { ...delivery, merchant_amount: 12n }), /Unbalanced/);
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.reconcile([bridge]).pass, false);
  ledger.recordBridge(bridge, delivery);
  assert.equal(ledger.reconcile([{ ...bridge, merchant_wallet: 'different' }]).pass, false);
  assert.equal(ledger.reconcile([settled]).orphans, 3);
  assert.equal(ledger.reconcile([bridge]).pass, true);
});

test('compensating merchant/developer fee errors do not pass a zero-gross-variance report', () => {
  const ledger = new Ledger();
  ledger.recordBridge(bridge, deposit);
  ledger.recordBridge(bridge, { ...delivery, merchant_amount: delivery.merchant_amount - 1n, fee_amount: delivery.fee_amount + 1n });
  const report = ledger.reconcile([bridge]);
  assert.equal(ledger.trialBalance(), 0n);
  assert.equal(report.pass, false);
  assert.equal(report.rows[0].variance, 1n);
  assert.equal(report.rows[0].merchant_variance, -1n);
});

test('confirmed Bridge reversals clear transit once and cannot coexist with delivery', () => {
  for (const type of ['refunded', 'error']) {
    const ledger = new Ledger();
    ledger.recordBridge(bridge, deposit);
    assert.throws(() => ledger.recordBridge(bridge, { ...deposit, type, confirmed: false }));
    ledger.recordBridge(bridge, { ...deposit, type });
    assert.throws(() => ledger.recordBridge(bridge, delivery));
    const lines = ledger.entries.flatMap(entry => entry.lines).filter(l => l.account === 'bridge_in_transit');
    assert.equal(lines.reduce((n, l) => n + l.amount, 0n), 0n);
    assert.equal(ledger.trialBalance(), 0n);
    assert.equal(ledger.reconcile([bridge]).pass, false);
  }
});

test('only a distinct confirmed merchant payment can refund the original buyer', () => {
  const ledger = new Ledger({ feeAccount: 'fee' });
  const tx = { hash: hash(), successful: true, source_account: 'wallet', operation_count: 1 };
  const op = { from: 'wallet', to: 'buyer', type: 'payment', transaction_hash: tx.hash, amount: '2.5',
    asset_code: 'USDC', asset_issuer: USDC_ISSUER };
  assert.throws(() => ledger.recordRefund(settled, tx, op));
  ledger.recordDirect(intent, direct);
  assert.throws(() => ledger.recordRefund(settled, { ...tx, successful: false }, op));
  assert.throws(() => ledger.recordRefund(settled, tx, { ...op, asset_issuer: 'other' }));
  assert.throws(() => ledger.recordRefund(settled, tx, { ...op, amount: '25' }));
  ledger.recordRefund(settled, tx, op);
  assert.throws(() => ledger.recordRefund(settled, tx, op), /Duplicate/);
  assert.equal(ledger.trialBalance(), 0n);
  assert.equal(ledger.reconcile([settled]).rows[0].refunded_amount, 25_000_000n);
});
