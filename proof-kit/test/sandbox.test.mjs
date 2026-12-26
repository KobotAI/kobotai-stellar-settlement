import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { receiver, save, summary, webhook } from '../sandbox.mjs';

test('settings are replaced literally and only where the name exists', () => {
  assert.equal(save('A=\nB=1\n', 'A', 'x$&y\\nz'), 'A=x$&y\\nz\nB=1\n');
  assert.throws(() => save('A=\n', 'C', 'x'), /missing/);
  assert.throws(() => save('A=\n', 'A', 'x\nB=2'), /Invalid/);
});

test('webhook setup needs an https origin and an active endpoint, and keeps only the public key', async () => {
  const calls = [], kept = [];
  const request = (status, public_key) => async (method, path, body) => {
    calls.push([method, path, body.status]);
    return method === 'POST' ? { id: 'wep_1', status: 'disabled' } : { id: 'wep_1', status, public_key };
  };
  const keep = (...entry) => kept.push(entry);
  const pem = '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n';
  for (const url of [undefined, 'http://a.example', 'https://a.example/x?y=1']) {
    await assert.rejects(webhook(request('active', pem), url, keep), /https/);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(webhook(request('disabled', pem), 'https://a.example', keep), /activate/);
  assert.equal(kept.length, 0);
  await webhook(request('active', pem), 'https://a.example', keep);
  assert.deepEqual(kept, [['BRIDGE_WEBHOOK_PUBLIC_KEY', '-----BEGIN PUBLIC KEY-----\\nabc\\n-----END PUBLIC KEY-----']]);
});

test('the receiver keeps the exact signed body of account activity only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'receiver-'));
  const file = join(dir, 'webhook.json');
  const server = receiver(file, () => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = (body, headers = { 'X-Webhook-Signature': 't=1,v0=a' }) =>
    fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers, body }).then(res => res.text());
  const body = '{ "event_category": "virtual_account.activity",  "note": "café" }';
  await post(body);
  for (const other of ['not json', 'null', '{"event_category":"transfer"}']) await post(other);
  await post('{"event_category":"virtual_account.activity"}', {});
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { headers: { 'X-Webhook-Signature': 't=1,v0=a' }, body });
});

test('the printed table shortens transfer IDs and leaves out wallets', () => {
  const [row] = summary({ results: [{ intent_id: 'PI-20261226-0000', matched_by: 'blockchain_memo', states_observed: ['payment_processed'], pass: true,
    transfer: { id: 'aaaaaaaa-bbbb-12345678', state: 'payment_processed', destination: { blockchain_memo: 'PI-20261226-0000', to_address: 'WALLET' } } }] });
  assert.equal(row.transfer, '…12345678');
  assert.ok(!JSON.stringify(row).includes('WALLET'));
});
