import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { BASE_FEE, Networks, StrKey, TransactionBuilder } from '@stellar/stellar-base';
import { FRIENDBOT_URL, HORIZON_URL, USDC_ISSUER } from '../../lib/testnet.mjs';
import { toStroops } from '../../lib/amounts.mjs';
import { setupBuyer } from '../buyer.mjs';

// Generate only public StrKeys; no signer is needed to inspect the envelope.
const publicAddress = () => StrKey.encodeEd25519PublicKey(randomBytes(32));
const buyer = publicAddress();
const native = { asset_type: 'native', balance: '20.0000000' };
const usdc = {
  asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
  is_authorized: true, balance: '1.0000000', selling_liabilities: '0.0000000',
};
const account = { account_id: buyer, sequence: '9007199254740993', balances: [native, usdc] };

async function run(address, reply) {
  const calls = [];
  const lines = [];
  const code = await setupBuyer({
    address,
    log: line => lines.push(line),
    fetchImpl: async (url, { method, redirect, cache }) => {
      calls.push({ url, method, redirect, cache });
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  assert.deepEqual(calls, address === buyer ? [{
    url: new URL(`/accounts/${buyer}`, HORIZON_URL).href,
    method: 'GET', redirect: 'error', cache: 'no-store',
  }] : []);
  assert.ok(lines.length);
  for (const line of lines) assert.match(line, /^\[TESTNET\] [^\r\n]+$/);
  const text = lines.join('\n');
  if (code === 2) assert.match(text, /npm run buyer --workspace proof-kit/);
  if (code !== 0) assert.doesNotMatch(text, /Verified/);
  return { code, text };
}

test('the buyer helper rejects a non-Testnet Horizon on import', () => {
  const entry = new URL('../buyer.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(entry)}`], {
    env: { HORIZON_URL: 'https://example.invalid/testnet' }, timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.ok(result.status > 0);
  assert.match(result.stderr.toString(), /Refusing unsupported HORIZON_URL/);
});

test('missing, non-public, bad-checksum and issuer addresses never reach Horizon or appear in errors', async () => {
  const corrupt = buyer.slice(0, -1) + (buyer.endsWith('A') ? 'B' : 'A');
  for (const input of [undefined, 'S-not-a-public-key', corrupt, USDC_ISSUER]) {
    const { code, text } = await run(input);
    assert.equal(code, 1);
    assert.match(text, /BUYER_ADDRESS/);
    if (input) assert.ok(!text.includes(input));
  }
});

test('only a missing account produces a manual Friendbot link, never a funding request', async () => {
  const { code, text } = await run(buyer, new Response(null, { status: 404 }));
  assert.equal(code, 2);
  const link = new URL(FRIENDBOT_URL);
  link.searchParams.set('addr', buyer);
  assert.ok(text.includes(link.href));
  assert.doesNotMatch(text, /Unsigned XDR|SEP-7|faucet\.circle/);
});

test('lookalike assets do not suppress the single unsigned, bounded Circle changeTrust', async () => {
  const before = Math.floor(Date.now() / 1000);
  const { code, text } = await run(buyer, Response.json({
    ...account, balances: [native, { ...usdc, asset_issuer: publicAddress() }, { ...usdc, asset_code: 'USDT' }],
  }));
  const after = Math.ceil(Date.now() / 1000);
  assert.equal(code, 2);
  assert.doesNotMatch(text, /Friendbot|faucet\.circle/);
  const xdr = text.match(/Unsigned XDR: (\S+)/)?.[1];
  assert.ok(xdr);
  const uri = new URL(text.match(/SEP-7: (\S+)/)?.[1]);
  assert.equal(uri.protocol, 'web+stellar:');
  assert.equal(uri.pathname, 'tx');
  assert.deepEqual([...uri.searchParams], [['xdr', xdr], ['network_passphrase', Networks.TESTNET]]);

  const tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
  assert.equal(tx.source, buyer);
  assert.equal(tx.sequence, '9007199254740994');
  assert.equal(tx.fee, BASE_FEE);
  assert.equal(tx.signatures.length, 0);
  assert.equal(BigInt(tx.timeBounds.minTime), 0n);
  const expires = Number(tx.timeBounds.maxTime);
  assert.ok(expires >= before + 300 && expires <= after + 300);
  assert.equal(tx.operations.length, 1);
  const [op] = tx.operations;
  assert.equal(op.type, 'changeTrust');
  assert.equal(op.source, undefined);
  assert.equal(op.line.getCode(), 'USDC');
  assert.equal(op.line.getIssuer(), USDC_ISSUER);
  assert.equal(toStroops(op.limit), 10_000_000_000n);
});

test('an existing line needs explicit authorization, not just permission to maintain liabilities', async () => {
  for (const flag of [false, undefined, 'true']) {
    const line = { ...usdc, is_authorized: flag, is_authorized_to_maintain_liabilities: true };
    const { code, text } = await run(buyer, Response.json({ ...account, balances: [native, line] }));
    assert.equal(code, 2);
    assert.match(text, /authorized: false/);
    assert.doesNotMatch(text, /Unsigned XDR|SEP-7|faucet\.circle/);
  }
});

test('an empty authorized line needs the Circle faucet; only a fresh positive balance passes', async () => {
  const empty = await run(buyer, Response.json({ ...account, balances: [native, { ...usdc, balance: '0.0000000' }] }));
  assert.equal(empty.code, 2);
  assert.match(empty.text, /https:\/\/faucet\.circle\.com\/.*Stellar Testnet/);
  assert.doesNotMatch(empty.text, /Unsigned XDR|SEP-7/);

  const line = { ...usdc, balance: '900719925.4740993', selling_liabilities: '900719925.4740992' };
  const { code, text } = await run(buyer, Response.json({ ...account, balances: [native, line] }));
  assert.equal(code, 0);
  assert.match(text, /XLM balance: 20/);
  assert.match(text, /USDC balance: 900719925\.4740993 .*0\.0000001 .*authorized: true/);
  assert.match(text, /Verified/);
  assert.doesNotMatch(text, /Friendbot|Unsigned XDR|SEP-7|faucet\.circle/);
});

test('fully committed USDC or insufficient XLM for the fee is not success', async () => {
  for (const balances of [[native, { ...usdc, selling_liabilities: usdc.balance }], [{ ...native, balance: '0.0000000' }, usdc]]) {
    const { code, text } = await run(buyer, Response.json({ ...account, balances }));
    assert.equal(code, 2);
    assert.doesNotMatch(text, /Unsigned XDR|SEP-7|faucet\.circle/);
  }
});

test('network failures and invalid account data fail closed without echoing response bodies', async () => {
  for (const reply of [
    new Error('untrusted detail'), new Response('untrusted detail', { status: 429 }), new Response('not JSON'),
    Response.json({ ...account, account_id: publicAddress() }), Response.json({ ...account, sequence: 'bad' }),
    Response.json({ ...account, balances: [usdc] }),
    Response.json({ ...account, balances: [native, { ...usdc, balance: '0.00000001' }] }),
    Response.json({ ...account, balances: [native, { ...usdc, balance: 1 }] }),
  ]) {
    const { code, text } = await run(buyer, reply);
    assert.equal(code, 1);
    assert.doesNotMatch(text, /untrusted detail|Friendbot|Unsigned XDR|SEP-7|faucet\.circle/);
  }
});
