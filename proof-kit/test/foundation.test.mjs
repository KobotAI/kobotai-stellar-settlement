import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { assertTestEnvironment } from '../../lib/testnet.mjs';
import { fromStroops, splitAmount, stroops, toStroops } from '../../lib/amounts.mjs';
import { openStore } from '../../lib/store.mjs';

test('proof scripts and examples do not embed order UUIDs', () => {
  const kit = new URL('../', import.meta.url);
  const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
  for (const name of readdirSync(kit).filter(name => /\.(?:mjs|ps1|md)$/i.test(name))) {
    // Never echo a matching line or ID into CI logs.
    const embedded = uuid.test(readFileSync(new URL(name, kit), 'utf8'));
    assert.equal(embedded, false, `Supply order IDs through the environment, not ${name}`);
  }
});

test('exact TESTNET endpoints only, including aliases', () => {
  for (const [name, value] of Object.entries({
    HORIZON_URL: 'https://horizon-testnet.stellar.org.example.org',
    FRIENDBOT_URL: 'https://example.org', BRIDGE_BASE_URL: 'https://api.sandbox.bridge.xyz@other.invalid/v0',
    STELLAR_NETWORK_PASSPHRASE: 'Public Global Stellar Network ; September 2015',
    ASSET_ISSUER: 'different',
  })) assert.throws(() => assertTestEnvironment({ [name]: value }), /Refusing/);
});

test('money parsing round trips exactly through int64 and never rounds an invalid amount', () => {
  const max = (1n << 63n) - 1n;
  for (const value of [0n, 1n, 24n, 25n, 987654n, 9007199254740993n, max]) {
    assert.equal(toStroops(fromStroops(value)), value);
    const { merchant_amount, fee_amount } = splitAmount(value);
    assert.equal(merchant_amount + fee_amount, value);
    assert.equal(fee_amount, value / 25n);
  }
  for (const value of ['-2', 1, '0.00000001', '1.3e3', ' 2', '922337203685.4775808']) {
    assert.throws(() => toStroops(value));
  }
  for (const value of ['1.2', 10, -1n, max + 1n]) assert.throws(() => stroops(value));
});

test('mutations commit atomically or not at all', () => {
  const store = openStore(null, new Map());
  assert.throws(() => store.update(draft => { draft.set('id', 12n); throw new Error('failed'); }));
  assert.equal(store.read().size, 0);
  store.update(draft => { draft.set('id', 99n); });
  store.read().delete('id');
  assert.equal(store.read().get('id'), 99n);
});
