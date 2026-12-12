import { test } from 'node:test'; import assert from 'node:assert/strict';
import { Ledger } from '../src/index.mjs';
test('trial balance is zero', () => {
  const l = new Ledger();
  l.post('buyer pays order', [{ account: 'settlement:usdc', amount: 250000000 }, { account: 'merchant:M-1', amount: -250000000 }]);
  assert.equal(l.trialBalance(), 0n);
});
test('rejects an unbalanced entry', () => assert.throws(() => new Ledger().post('bad', [{ account: 'a', amount: 1 }])));
