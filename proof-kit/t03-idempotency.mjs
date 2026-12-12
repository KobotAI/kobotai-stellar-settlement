// T03 — Idempotency proof.
//  Part A (always): duplicate withdrawal request on Stellar TESTNET → exactly one on-chain payment.
//  Part B (if BRIDGE_API_KEY + bridge-transfer.json): same Bridge SANDBOX transfer POSTed twice with one Idempotency-Key → one transfer.
//  Part C (if KOBOT_WEBHOOK_URL + webhook-capture.json): the same signed Bridge webhook delivered twice to KobotAI → one event processed.
// Run: npm run t03      Output: output/T03/
import fs from 'node:fs';
import path from 'node:path';
import { server, Keypair, Operation, Memo, explorer, outDir, logger, fund, submit, setupAsset, trustAndFund, today } from './lib.mjs';
import { redact } from './t02-redact.mjs';

const dir = outDir('T03');
const log = logger(dir);
const results = [];

// ---------- Part A: duplicate withdrawal request ----------
// Reference withdrawal service: the withdrawal ID is the idempotency key and the on-chain memo.
const store = new Map(); // withdrawal_id -> { state, hash }
async function requestWithdrawal({ withdrawal_id, from, to, asset, amount }) {
  const existing = store.get(withdrawal_id);
  if (existing) { log('withdrawal_duplicate_ignored', { withdrawal_id, existing_hash: existing.hash }); return { ...existing, duplicate: true }; }
  store.set(withdrawal_id, { state: 'submitting', hash: null }); // claimed before any network call
  const hash = await submit(from, [Operation.payment({ destination: to, asset, amount })], Memo.text(withdrawal_id));
  store.set(withdrawal_id, { state: 'confirmed', hash });
  log('withdrawal_submitted', { withdrawal_id, hash, link: explorer(hash) });
  return { state: 'confirmed', hash, duplicate: false };
}

const settlement = Keypair.random(), merchant = Keypair.random();
await fund(settlement); await fund(merchant);
const { asset, issuer, label } = await setupAsset(log);
await trustAndFund(settlement, asset, issuer, '500');
await trustAndFund(merchant, asset, null, null);
const wid = `W-${today()}-0001`;
const req = { withdrawal_id: wid, from: settlement, to: merchant.publicKey(), asset, amount: '20' };
const [r1, r2] = await Promise.all([requestWithdrawal(req), requestWithdrawal(req)]); // concurrent duplicate
const r3 = await requestWithdrawal(req); // later retry
await new Promise((r) => setTimeout(r, 5000));
const pays = (await server.payments().forAccount(merchant.publicKey()).limit(50).call()).records
  .filter((p) => p.type === 'payment' && p.asset_code === 'USDC');
let onchain = 0;
for (const p of pays) { const tx = await p.transaction(); if (tx.memo === wid) onchain++; }
const passA = onchain === 1 && [r1, r2, r3].filter((r) => !r.duplicate).length === 1;
log('partA_result', { withdrawal_id: wid, requests: 3, onchain_payments_with_memo: onchain, pass: passA });
results.push(`Part A — duplicate withdrawal (${label}): 3 requests, ${onchain} on-chain payment(s) with memo ${wid} → ${passA ? 'PASS' : 'FAIL'}`);

// ---------- Part B: Bridge sandbox transfer with one Idempotency-Key ----------
const BRIDGE = process.env.BRIDGE_BASE_URL || 'https://api.sandbox.bridge.xyz/v0';
if (process.env.BRIDGE_API_KEY && fs.existsSync('bridge-transfer.json')) {
  if (!BRIDGE.includes('sandbox')) { console.error('Bridge base URL must be the SANDBOX'); process.exit(1); }
  const body = fs.readFileSync('bridge-transfer.json', 'utf8');
  const key = `PI-${today()}-T03-${Date.now()}`;
  const call = async () => {
    const res = await fetch(`${BRIDGE}/transfers`, { method: 'POST', headers: { 'Api-Key': process.env.BRIDGE_API_KEY, 'Idempotency-Key': key, 'Content-Type': 'application/json' }, body });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const b1 = await call(); const b2 = await call();
  fs.writeFileSync(path.join(dir, 'bridge-first.json'), JSON.stringify(redact(b1), null, 2));
  fs.writeFileSync(path.join(dir, 'bridge-second.json'), JSON.stringify(redact(b2), null, 2));
  const passB = !!b1.json.id && b1.json.id === b2.json.id;
  log('partB_result', { idempotency_key: key, first: { status: b1.status, id: b1.json.id }, second: { status: b2.status, id: b2.json.id }, pass: passB });
  results.push(`Part B — Bridge SANDBOX transfer POSTed twice with Idempotency-Key ${key}: ids ${b1.json.id} / ${b2.json.id} → ${passB ? 'PASS' : 'CHECK'}`);
} else results.push('Part B — skipped (set BRIDGE_API_KEY and create bridge-transfer.json)');

// ---------- Part C: duplicate webhook delivery to KobotAI ----------
if (process.env.KOBOT_WEBHOOK_URL && fs.existsSync('webhook-capture.json')) {
  const cap = JSON.parse(fs.readFileSync('webhook-capture.json', 'utf8')); // { headers: {...}, body: "<raw body string>" }
  const deliver = async () => (await fetch(process.env.KOBOT_WEBHOOK_URL, { method: 'POST', headers: cap.headers, body: cap.body })).status;
  const s1 = await deliver(); const s2 = await deliver();
  log('partC_result', { first_status: s1, second_status: s2, check: 'run the SQL in the T03 document: provider_events and ledger_entries must show one row each for this event ID' });
  results.push(`Part C — same webhook delivered twice: HTTP ${s1} / ${s2}. Attach the SQL output showing one provider_events row and one ledger leg.`);
} else results.push('Part C — skipped (set KOBOT_WEBHOOK_URL and save a captured sandbox webhook to webhook-capture.json)');

fs.writeFileSync(path.join(dir, 'summary.md'), `# T03 — summary\n\nRun: ${new Date().toISOString()}\n\n${results.map((r) => `- ${r}`).join('\n')}\n`);
console.log('\n' + results.join('\n'));
