import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BASE_FEE, Networks, Transaction } from '@stellar/stellar-base';
import { toStroops } from '../../../lib/amounts.mjs';
import { NETWORK_PASSPHRASE, USDC_ISSUER } from '../../../lib/testnet.mjs';
import { address, bridge, fixture } from './fixtures.mjs';

test('the service refuses a public-network Horizon URL at startup', () => {
  const entry = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [entry], { env: { HORIZON_URL: 'https://horizon.stellar.org' }, timeout: 5000 });
  assert.ifError(child.error);
  assert.notEqual(child.status, 0);
});

test('direct XDR and SEP-7 encode the same unsigned, bounded two-payment Testnet transaction', async () => {
  const { service, config, order, merchant } = fixture();
  const intent = await service.createIntent(order);
  assert.equal(intent.status, 'AWAITING_PAYMENT');
  assert.match(intent.id, /^PI-20300102-\d{4}$/);
  assert.ok(Buffer.byteLength(intent.id) <= 28);
  assert.equal(intent.merchant_wallet, merchant);
  assert.equal(intent.buyer_address, order.buyer_address);
  assert.equal(intent.asset, 'USDC');
  assert.equal(intent.asset_issuer, USDC_ISSUER);
  assert.equal(intent.fee_amount, 400_000n);
  assert.equal(intent.merchant_amount, 9_600_024n);
  assert.equal(NETWORK_PASSPHRASE, Networks.TESTNET);

  const uri = new URL(intent.sep7);
  assert.equal(uri.protocol, 'web+stellar:');
  assert.equal(uri.pathname, 'tx');
  assert.equal(uri.searchParams.get('network_passphrase'), Networks.TESTNET);
  assert.equal(uri.searchParams.has('callback'), false);
  assert.equal(uri.searchParams.get('xdr'), intent.xdr);
  const tx = new Transaction(intent.xdr, Networks.TESTNET);
  assert.equal(tx.hash().toString('hex'), intent.tx_hash);
  assert.equal(tx.signatures.length, 0);
  assert.equal(tx.source, order.buyer_address);
  assert.equal(tx.sequence, '9007199254740994');
  assert.equal(tx.fee, String(BigInt(BASE_FEE) * 2n));
  assert.equal(tx.memo.type, 'text');
  assert.equal(tx.memo.value.toString(), intent.id);
  assert.deepEqual(tx.timeBounds, { minTime: '0', maxTime: String(Math.floor(Date.parse(order.expires_at) / 1000)) });
  assert.deepEqual(tx.operations.map(op => [op.type, op.destination, op.asset.code, op.asset.issuer, toStroops(op.amount)]), [
    ['payment', merchant, 'USDC', USDC_ISSUER, intent.merchant_amount],
    ['payment', config.feeAccount, 'USDC', USDC_ISSUER, intent.fee_amount],
  ]);
});

test('Bridge locks the merchant wallet and splits integer stroops without fetching a buyer', async () => {
  const { service, order, merchant } = fixture({ feeAccount: null, loadAccount: assert.fail });
  const amounts = [25n, 26n, 49n, 50n, 99n, 100n, 101n, 9_007_199_254_740_993n, (1n << 63n) - 1n];
  const intents = await Promise.all(amounts.map(amount => service.createIntent({
    ...bridge(order), order_id: randomUUID(), amount: String(amount),
  })));
  assert.equal(new Set(intents.map(i => i.id)).size, amounts.length);
  for (const [index, intent] of intents.entries()) {
    assert.equal(intent.merchant_wallet, merchant);
    assert.equal(intent.amount, amounts[index]);
    assert.equal(intent.fee_amount, intent.amount * 4n / 100n);
    assert.equal(intent.merchant_amount + intent.fee_amount, intent.amount);
    for (const field of ['buyer_address', 'tx_hash', 'xdr', 'sep7']) assert.ok(!(field in intent));
  }
});

test('no active wallet, invalid addresses, or caller-supplied destinations cannot issue an intent', async () => {
  let active = null;
  const { service, order } = fixture({ registry: { getActiveWallet: async () => active } });
  await assert.rejects(service.createIntent(order), /ACTIVE wallet/);
  active = 'not a public address';
  await assert.rejects(service.createIntent(bridge(order)), /G-address/);
  active = address();
  for (const field of ['destination', 'merchant_wallet', 'fee_account', 'asset_issuer']) {
    await assert.rejects(service.createIntent({ ...order, [field]: address() }), /Unexpected/);
  }
  await assert.rejects(service.createIntent({ ...order, buyer_address: active }), /distinct/);
  await assert.rejects(fixture({ feeAccount: null }).service.createIntent(order), /FEE_ACCOUNT/);
  await assert.rejects(fixture({ loadAccount: async () => ({ account_id: address(), sequence: '3' }) }).service.createIntent(order), /account/);
  assert.deepEqual(service.list(), []);
  assert.equal((await service.createIntent(order)).merchant_wallet, active);
});

test('rejects invalid order, money, path, buyer and expiry inputs', async () => {
  const { service, order, config } = fixture();
  for (const amount of [0n, -1n, 24n, 100, '1.0', '1e2', 1n << 63n]) {
    await assert.rejects(service.createIntent({ ...order, amount }));
  }
  for (const invalid of [
    { order_id: 'not-a-uuid' }, { merchant_id: ' ' }, { path: 'A' }, { buyer_address: null }, { path: 'B_BRIDGE' },
    { expires_at: new Date(config.now()).toISOString() }, { expires_at: '2030-02-30T10:00:00Z' },
    { expires_at: '2030-02-01T10:00:00' },
  ]) await assert.rejects(service.createIntent({ ...order, ...invalid }));
  assert.deepEqual(service.list(), []);
});

test('concurrent retries share one issue; conflicts fail and later wallet changes do not redirect it', async t => {
  let active = address();
  const getActiveWallet = t.mock.fn(async () => active);
  const loadAccount = t.mock.fn(async account_id => ({ account_id, sequence: '7' }));
  const { service, order, wait } = fixture({ registry: { getActiveWallet }, loadAccount });
  const first = service.createIntent(order);
  const repeat = service.createIntent({ ...order, amount: String(order.amount) });
  await assert.rejects(service.createIntent({ ...order, amount: order.amount + 1n }), /Conflicting/);
  const [original, copy] = await Promise.all([first, repeat]);
  assert.deepEqual(copy, original);
  active = address();
  copy.status = 'SETTLED';
  service.get(original.id).amount = 1n;
  service.list()[0].merchant_wallet = active;
  await wait(70_000);
  assert.deepEqual(await service.createIntent(order), original);
  assert.deepEqual(service.list(), [original]);
  assert.equal(service.get('missing'), null);
  assert.equal(getActiveWallet.mock.callCount(), 1);
  assert.deepEqual(getActiveWallet.mock.calls[0].arguments, [order.merchant_id]);
  assert.equal(loadAccount.mock.callCount(), 1);
  for (const conflict of [
    { ...order, merchant_id: 'other' }, { ...order, buyer_address: address() },
    { ...order, expires_at: '2030-01-03T00:00:00Z' }, bridge(order),
  ]) await assert.rejects(service.createIntent(conflict), /Conflicting/);
});

test('an external wallet payment can be detected after expiry, but only with timely, consistent evidence', async () => {
  const { service, order, wait } = fixture();
  const { id, tx_hash, expires_at } = await service.createIntent(order);
  const evidence = { stellar_tx_hash: tx_hash, confirmed_at: expires_at };
  const other = { ...evidence, stellar_tx_hash: randomBytes(32).toString('hex') };
  assert.throws(() => service.transition(id, 'SETTLED', evidence), /transition/);
  assert.throws(() => service.transition(id, 'EXPIRED'), /expire/);
  await wait(70_000);
  service.transition(id, 'EXPIRED');
  assert.throws(() => service.transition(id, 'FUNDED', { stellar_tx_hash: tx_hash }), /time bound/);
  assert.throws(() => service.transition(id, 'FUNDED', { ...evidence, confirmed_at: new Date(Date.parse(expires_at) + 1).toISOString() }), /time bound/);
  assert.throws(() => service.transition(id, 'FUNDED', other), /hash/);
  const funded = service.transition(id, 'FUNDED', evidence);
  assert.equal(funded.stellar_tx_hash, tx_hash);
  assert.equal(funded.status, 'FUNDED');
  assert.deepEqual(service.transition(id, 'FUNDED', evidence), funded);
  assert.throws(() => service.transition(id, 'SETTLED', other), /hash/);
  assert.equal(service.transition(id, 'SETTLED').status, 'SETTLED');
  assert.throws(() => service.transition(id, 'FUNDED', evidence), /transition/);
  assert.equal(service.get(id).stellar_tx_hash, tx_hash);
});

test('a delayed receipt can fund only one order even without a precomputed hash', async () => {
  const { service, order, wait } = fixture();
  const first = await service.createIntent(bridge(order));
  const second = await service.createIntent({ ...bridge(order), order_id: randomUUID() });
  const details = { stellar_tx_hash: randomBytes(32).toString('hex'), confirmed_at: '2030-01-02T12:00:20Z' };
  await wait(70_000);
  assert.equal(service.transition(first.id, 'FUNDED', details).status, 'FUNDED');
  assert.throws(() => service.transition(second.id, 'FUNDED', details), /already attributed/);
  assert.equal(service.get(second.id).status, 'AWAITING_PAYMENT');
});

test('exceptional receipts keep their actual hash and cannot skip to settlement', async () => {
  const { service, order } = fixture();
  for (const status of ['UNDERPAID', 'OVERPAID', 'MANUAL_REVIEW']) {
    const { id } = await service.createIntent({ ...order, order_id: randomUUID() });
    const stellar_tx_hash = randomBytes(32).toString('hex');
    const result = service.transition(id, status, { stellar_tx_hash, confirmed_at: '2030-01-02T12:00:01Z' });
    assert.equal(result.stellar_tx_hash, stellar_tx_hash);
    assert.equal(result.status, status);
    assert.throws(() => service.transition(id, 'SETTLED'), /transition/);
  }
});
