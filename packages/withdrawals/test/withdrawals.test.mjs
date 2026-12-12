import { test } from 'node:test'; import assert from 'node:assert/strict';
import { checkWithdrawal } from '../src/index.mjs';
const m = { allowlist: ['GOK'], hasTrustline: true };
test('allowed withdrawal passes', () => assert.ok(checkWithdrawal({ merchant: m, address: 'GOK', amount: 10 }).ok));
test('unknown address is blocked', () => assert.equal(checkWithdrawal({ merchant: m, address: 'GX', amount: 10 }).reason, 'address_not_allowlisted'));
test('cooling-off blocks', () => assert.equal(checkWithdrawal({ merchant: { ...m, addressChangedAt: Date.now() }, address: 'GOK', amount: 10 }).reason, 'cooling_off'));
test('missing trustline blocks', () => assert.equal(checkWithdrawal({ merchant: { ...m, hasTrustline: false }, address: 'GOK', amount: 10 }).reason, 'no_usdc_trustline'));
test('kill switch blocks', () => assert.equal(checkWithdrawal({ merchant: m, address: 'GOK', amount: 10, killSwitch: true }).reason, 'kill_switch'));
