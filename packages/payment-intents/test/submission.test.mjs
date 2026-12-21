import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-base';
import { HORIZON_URL, NETWORK_PASSPHRASE } from '../../../lib/testnet.mjs';
import { createPaymentIntents, registerWalletsKit } from '../src/index.mjs';
import { address, fixture, sign } from './fixtures.mjs';

async function direct(overrides) {
  const env = fixture(overrides);
  const intent = await env.service.createIntent(env.order);
  return { ...env, intent, signed: sign(intent.xdr, env.buyer) };
}

const timeout = async () => { throw new DOMException('No POST response', 'TimeoutError'); };

test('checks every signed body and buyer before joining or replaying a submission', async t => {
  const { service, order, buyer, intent, signed } = await direct();
  const other = await service.createIntent({ ...order, order_id: randomUUID(), amount: 200n });
  const submit = t.mock.fn(async (xdr, hash) => ({ hash, successful: true }));
  const send = xdr => service.submitSigned(intent.id, xdr, { submit });
  for (const invalid of ['bad XDR', intent.xdr, sign(intent.xdr, Keypair.random()), sign(intent.xdr, buyer, 'wrong network')]) {
    await assert.rejects(send(invalid));
  }
  assert.equal(submit.mock.callCount(), 0);
  const first = send(signed);
  const repeat = send(signed);
  await assert.rejects(send(sign(other.xdr, buyer)), /body/);
  const result = { tx_hash: intent.tx_hash, outcome: 'SUBMITTED' };
  assert.deepEqual(await first, result);
  assert.deepEqual(await repeat, result);
  assert.deepEqual(await send(signed), result);
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(submit.mock.calls[0].arguments, [signed, intent.tx_hash]);
  assert.deepEqual(service.get(intent.id), intent);
});

test('pinned Horizon transport: POST timeout, GET 404, then the same hash after inclusive maxTime', async () => {
  const { service, order, buyer, wait, config } = fixture({ loadAccount: undefined });
  const requests = [];
  let hash;
  globalThis.fetch.mock.mockImplementation(async (url, options) => {
    requests.push({ url, options, at: config.now() });
    switch (requests.length) {
      case 1: return Response.json({ account_id: order.buyer_address, sequence: '10' });
      case 2: return new Response(null, { status: 504 });
      case 3: return new Response(null, { status: 404 });
      default: return Response.json({ hash, successful: true });
    }
  });
  const intent = await service.createIntent(order);
  hash = intent.tx_hash;
  const signed = sign(intent.xdr, buyer);
  const result = await service.submitSigned(intent.id, signed, { wait });
  assert.deepEqual(result, { tx_hash: hash, outcome: 'SUBMITTED' });
  assert.deepEqual(requests.map(r => [r.options.method ?? 'GET', r.url]), [
    ['GET', `${HORIZON_URL}/accounts/${order.buyer_address}`],
    ['POST', `${HORIZON_URL}/transactions`],
    ['GET', `${HORIZON_URL}/transactions/${hash}`],
    ['GET', `${HORIZON_URL}/transactions/${hash}`],
  ]);
  assert.ok(requests.every(r => r.options.redirect === 'error'));
  assert.equal(requests[1].options.body.get('tx'), signed);
  assert.equal(requests[1].at, requests[2].at);
  assert.equal(requests[3].at, (Math.floor(Date.parse(order.expires_at) / 1000) + 1) * 1000);
  assert.equal(service.get(intent.id).status, 'AWAITING_PAYMENT');
});

test('restart after a timeout and transient lookup resumes by hash without another POST', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'payment-intents-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { service, config, order, intent, signed, wait } = await direct({ stateFile: join(dir, 'state') });
  const submit = t.mock.fn(timeout);
  const lookup = t.mock.fn(async () => { throw new Error('Horizon temporarily unavailable'); });
  const result = await service.submitSigned(intent.id, signed, { submit, lookup, wait });
  assert.deepEqual(result, { tx_hash: intent.tx_hash, outcome: 'UNKNOWN' });
  await wait(70_000);
  const reopened = createPaymentIntents({ ...config, registry: { getActiveWallet: assert.fail } });
  assert.deepEqual(await reopened.createIntent(order), intent);
  lookup.mock.mockImplementation(async hash => ({ hash, successful: true }));
  const recovered = await reopened.submitSigned(intent.id, signed, { submit, lookup, wait });
  assert.deepEqual(recovered, { tx_hash: intent.tx_hash, outcome: 'SUBMITTED' });
  const again = createPaymentIntents(config);
  assert.deepEqual(await again.submitSigned(intent.id, signed, { submit, lookup, wait }), recovered);
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(lookup.mock.calls.map(c => c.arguments), [[intent.tx_hash], [intent.tx_hash]]);
  assert.deepEqual(again.get(intent.id), intent);
});

test('an unsuccessful transaction is not a 404; only a second miss after expiry is absent', async t => {
  for (const [reply, expected, searches] of [
    [hash => ({ hash, successful: false }), 'FAILED', 1],
    [() => null, 'ABSENT', 2],
    [() => ({ hash: 'unrelated', successful: true }), 'UNKNOWN', 1],
    [() => undefined, 'UNKNOWN', 1],
  ]) {
    const { service, intent, signed, wait } = await direct();
    const lookup = t.mock.fn(reply);
    const delay = t.mock.fn(wait);
    const result = await service.submitSigned(intent.id, signed, { submit: timeout, lookup, wait: delay });
    assert.equal(result.outcome, expected);
    assert.equal(lookup.mock.callCount(), searches);
    assert.equal(delay.mock.callCount(), searches - 1);
    assert.deepEqual(service.get(intent.id), intent);
  }
});

test('a new send cannot start after expiry', async t => {
  const { service, intent, signed, wait } = await direct();
  const submit = t.mock.fn(timeout);
  await wait(70_000);
  await assert.rejects(service.submitSigned(intent.id, signed, { submit }), /not open/);
  assert.equal(submit.mock.callCount(), 0);
});

test('Wallets Kit returns signed XDR to the submitter, never a settlement', async t => {
  const { service, intent, signed } = await direct();
  const kit = {
    getAddress: async () => ({ address: intent.buyer_address }),
    signTransaction: t.mock.fn(async () => ({ signedTxXdr: signed, signerAddress: intent.buyer_address })),
  };
  const submit = t.mock.fn(async (xdr, hash) => ({ hash, successful: true }));
  const wallet = registerWalletsKit(kit, (id, xdr) => service.submitSigned(id, xdr, { submit }));
  assert.equal(await wallet.getAddress(), intent.buyer_address);
  assert.equal((await wallet.pay(intent)).outcome, 'SUBMITTED');
  assert.deepEqual(kit.signTransaction.mock.calls[0].arguments, [intent.xdr, {
    address: intent.buyer_address, networkPassphrase: NETWORK_PASSPHRASE,
  }]);
  assert.deepEqual(submit.mock.calls[0].arguments, [signed, intent.tx_hash]);
  assert.deepEqual(service.get(intent.id), intent);
});

test('a different wallet, rejected signing, or a hash-only wallet reply never causes a POST', async t => {
  const { intent, signed } = await direct();
  const submit = t.mock.fn();
  assert.throws(() => registerWalletsKit({}, submit), /signTransaction/);
  const kit = { getAddress: async () => ({ address: address() }), signTransaction: async () => ({ signedTxXdr: signed }) };
  const wallet = registerWalletsKit(kit, submit);
  await assert.rejects(wallet.pay(intent), /not the buyer/);
  kit.getAddress = async () => ({ address: intent.buyer_address });
  kit.signTransaction = async () => { throw new Error('Cancelled'); };
  await assert.rejects(wallet.pay(intent), /Cancelled/);
  for (const result of [{ hash: intent.tx_hash }, { signedTxXdr: signed, signerAddress: address() }, null]) {
    kit.signTransaction = async () => result;
    await assert.rejects(wallet.pay(intent), /signedTxXdr/);
  }
  assert.equal(submit.mock.callCount(), 0);
});
