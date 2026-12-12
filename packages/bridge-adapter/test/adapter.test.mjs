import { test } from 'node:test'; import assert from 'node:assert/strict';
import { stellarTransferBody, assertSandbox, idempotencyKey } from '../src/index.mjs';
test('destination is USDC on Stellar with memo', () => {
  const b = stellarTransferBody({ amount: 10, onBehalfOf: 'cust', address: 'G...', memo: 'PI-20270101-0001' });
  assert.equal(b.destination.payment_rail, 'stellar'); assert.equal(b.destination.blockchain_memo, 'PI-20270101-0001');
});
test('refuses a non-sandbox URL', () => assert.throws(() => assertSandbox('https://api.bridge.xyz/v0')));
test('idempotency key is stable', () => assert.equal(idempotencyKey('PI-1'), idempotencyKey('PI-1')));
