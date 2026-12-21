import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-base';
import { USDC_ISSUER } from '../../../lib/testnet.mjs';
import { createWalletRegistry } from '../src/index.mjs';

const account = key => ({
  account_id: key, signers: [{ key, weight: 1 }], thresholds: { med_threshold: 1 },
  balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, is_authorized: true }],
});
function setup(options = {}) {
  const signer = Keypair.random(), merchant = Keypair.random(), feeAccount = Keypair.random().publicKey();
  let time = Date.now();
  const config = { signer, feeAccount, loadAccount: account, now: () => time, ...options };
  return { registry: createWalletRegistry(config), config, signer, merchant, feeAccount, advance(ms) { time += ms; } };
}
function sign(challenge, key, removeServer = false) {
  const tx = TransactionBuilder.fromXDR(challenge, Networks.TESTNET);
  if (removeServer) tx.signatures.length = 0;
  tx.sign(key);
  return tx.toXDR();
}
async function activate(registry, key, credential) {
  const challenge = await registry.registerWallet('m', key.publicKey(), credential);
  return registry.verifyWallet('m', sign(challenge, key));
}

test('one service-signed non-submittable challenge, consumed once even across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { registry, merchant, signer, config } = setup({ stateFile: join(dir, 'registry.state') });
  const address = merchant.publicKey();
  const challenge = await registry.registerWallet('m', address);
  const tx = TransactionBuilder.fromXDR(challenge, Networks.TESTNET);
  assert.equal(tx.sequence, '0');
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0].type, 'manageData');
  assert.equal(tx.operations[0].source, address);
  assert.equal(tx.operations[0].value.length, 64);
  assert.equal(tx.signatures.length, 1);
  assert.ok(signer.verify(tx.hash(), tx.signatures[0].signature()));
  assert.equal(await registry.getActiveWallet('m'), null);
  const signed = sign(challenge, merchant);
  const resumed = createWalletRegistry(config);
  const [first, second] = await Promise.allSettled([resumed.verifyWallet('m', signed), resumed.verifyWallet('m', signed)]);
  assert.equal(first.value.status, 'ACTIVE');
  assert.equal(first.value.cooling_off_until, null);
  assert.equal(second.status, 'rejected');
  first.value.address = signer.publicKey();
  assert.equal(await resumed.getActiveWallet('m'), address);
  const again = createWalletRegistry(config);
  assert.deepEqual(await again.listActiveWallets(), [address]);
  await assert.rejects(again.verifyWallet('m', signed), /used/);
  again.suspendWallet('m');
  assert.equal(await again.getActiveWallet('m'), null);
});

test('rejects wrong key, missing service signature, cross-merchant, superseded and expired proofs', async () => {
  const { registry, merchant, advance } = setup();
  const issue = () => registry.registerWallet('m', merchant.publicKey());
  const challenge = await issue();
  await assert.rejects(registry.verifyWallet('m', challenge), /signature/);
  await assert.rejects(registry.verifyWallet('m', sign(challenge, Keypair.random())), /signature/);
  await assert.rejects(registry.verifyWallet('m', sign(challenge, merchant, true)), /signature/);
  await assert.rejects(registry.verifyWallet('other', sign(challenge, merchant)), /Unknown/);
  const next = await issue();
  assert.notEqual(next, challenge);
  await assert.rejects(registry.verifyWallet('m', sign(challenge, merchant)), /challenge/);
  advance(300_000);
  await assert.rejects(registry.verifyWallet('m', sign(next, merchant)), /Expired/);
  assert.deepEqual(await registry.listActiveWallets(), []);
});

test('rejects invalid and reserved addresses before signing', async () => {
  const reserved = Keypair.random().publicKey();
  const { registry, feeAccount, signer } = setup({ denylist: [reserved] });
  for (const key of [feeAccount, signer.publicKey(), reserved, USDC_ISSUER, 'invalid']) {
    await assert.rejects(registry.registerWallet('m', key), /denied|public/);
  }
});

test('only a funded account with the right issuer, authorization and sole controlling signer qualifies', async () => {
  const other = Keypair.random().publicKey();
  for (const change of [() => null, a => ({ ...a, balances: [] }),
    a => ({ ...a, account_id: other }), a => ({ ...a, balances: [{ ...a.balances[0], asset_issuer: other }] }),
    a => ({ ...a, balances: [{ ...a.balances[0], is_authorized: false }] }),
    a => ({ ...a, signers: [...a.signers, { key: other, weight: 1 }] }),
    a => ({ ...a, thresholds: { med_threshold: 2 } }), a => ({ ...a, signers: [] }),
  ]) {
    const { registry, merchant } = setup({ loadAccount: key => change(account(key)) });
    await assert.rejects(activate(registry, merchant), /trustline/);
    assert.equal(await registry.getActiveWallet('m'), null);
  }
});

test('a fresh proof and reauthentication start a full day on the old destination', async () => {
  const credential = Symbol('session');
  const replacement = Keypair.random();
  const { registry, merchant, advance } = setup({
    reauthenticate: (id, key, input) => id === 'm' && key === replacement.publicKey() && credential === input,
  });
  await activate(registry, merchant);
  await assert.rejects(activate(registry, replacement, true), /re-authentication/);
  const wallet = await activate(registry, replacement, credential);
  assert.equal(wallet.status, 'COOLING_OFF');
  assert.equal(Date.parse(wallet.cooling_off_until) - Date.parse(wallet.verified_at), 86_400_000);
  advance(86_399_999);
  assert.equal(await registry.getActiveWallet('m'), merchant.publicKey());
  advance(1);
  assert.deepEqual(await registry.listActiveWallets(), [replacement.publicKey()]);
  assert.deepEqual(registry.getWallets('m').map(w => w.status), ['SUSPENDED', 'ACTIVE']);
});

test('a trustline lost during cooling cannot become active', async () => {
  const replacement = Keypair.random();
  let missing;
  const { registry, merchant, advance } = setup({
    reauthenticate: () => true, loadAccount: key => key === missing ? null : account(key),
  });
  await activate(registry, merchant);
  await activate(registry, replacement);
  missing = replacement.publicKey();
  advance(86_400_000);
  assert.equal(await registry.hasTrustline(missing), false);
  assert.equal(await registry.getActiveWallet('m'), merchant.publicKey());
});
