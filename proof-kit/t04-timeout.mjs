// T04 — Ambiguous-timeout proof.
//  Part A (always): a withdrawal submit times out client-side on Stellar TESTNET; the service queries Horizon by hash
//          before any retry, waits out the transaction's time bound if unseen, and only then rebuilds → exactly one payment.
//  Part B (if BRIDGE_API_KEY + bridge-transfer.json): a Bridge SANDBOX transfer create is aborted client-side; the retry
//          reuses the same Idempotency-Key → one transfer.
// Run: npm run t04      Output: output/T04/
import fs from 'node:fs';
import path from 'node:path';
import { server, HORIZON, PASSPHRASE, Keypair, TransactionBuilder, Operation, Memo, BASE_FEE, explorer, outDir, logger,
         fund, setupAsset, trustAndFund, today } from './lib.mjs';
import { redact } from './t02-redact.mjs';

const dir = outDir('T04');
const log = logger(dir);
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function buildSigned(from, to, asset, amount, memo, boundSec) {
  const acct = await server.loadAccount(from.publicKey());
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.payment({ destination: to, asset, amount })).addMemo(Memo.text(memo)).setTimeout(boundSec).build();
  tx.sign(from);
  return tx;
}
async function rawSubmit(tx, abortAfterMs) {
  const ctl = new AbortController();
  const t = abortAfterMs ? setTimeout(() => ctl.abort(), abortAfterMs) : null;
  try {
    const res = await fetch(`${HORIZON}/transactions`, { method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `tx=${encodeURIComponent(tx.toXDR())}` });
    return { outcome: 'response', status: res.status };
  } catch (e) { return { outcome: 'client_timeout', error: e.name }; }
  finally { if (t) clearTimeout(t); }
}
async function lookup(hash) {
  const r = await fetch(`${HORIZON}/transactions/${hash}`);
  return r.status === 200 ? (await r.json()).successful : null; // null = not found
}

// ---------- Part A ----------
const settlement = Keypair.random(), merchant = Keypair.random();
await fund(settlement); await fund(merchant);
const { asset, issuer, label } = await setupAsset(log);
await trustAndFund(settlement, asset, issuer, '500');
await trustAndFund(merchant, asset, null, null);
const wid = `W-${today()}-0002`;
const BOUND = 30; // seconds: the transaction cannot be applied after its max_time

let tx = await buildSigned(settlement, merchant.publicKey(), asset, '15', wid, BOUND);
const maxTime = Number(tx.timeBounds.maxTime);
log('withdrawal_built', { withdrawal_id: wid, hash: tx.hash().toString('hex'), max_time: new Date(maxTime * 1000).toISOString() });
const first = await rawSubmit(tx, Number(process.env.ABORT_MS || 1));
log('submit_attempt_1', { ...first, note: 'client aborted the request — outcome unknown to the service' });

let finalHash = null, branch;
let seen = await lookup(tx.hash().toString('hex'));
log('query_by_hash', { hash: tx.hash().toString('hex'), found: seen !== null });
if (seen === null) {
  log('waiting_for_time_bound', { until: new Date((maxTime + 6) * 1000).toISOString() });
  while (Date.now() / 1000 < maxTime + 6) { await sleep(2000); seen = await lookup(tx.hash().toString('hex')); if (seen !== null) break; }
  log('query_by_hash_after_bound', { found: seen !== null });
}
if (seen !== null) { branch = 'applied — no resubmission'; finalHash = tx.hash().toString('hex'); }
else {
  branch = 'not applied after time bound — rebuilt (same sequence number, new time bound, so at most one can ever apply) and resubmitted once';
  tx = await buildSigned(settlement, merchant.publicKey(), asset, '15', wid, BOUND);
  const second = await rawSubmit(tx, 0);
  log('submit_attempt_2', second);
  finalHash = tx.hash().toString('hex');
}
await sleep(5000);
let count = 0;
for (const p of (await server.payments().forAccount(merchant.publicKey()).limit(50).call()).records) {
  if (p.type === 'payment' && (await p.transaction()).memo === wid) count++;
}
const passA = count === 1;
log('partA_result', { withdrawal_id: wid, branch, final_hash: finalHash, link: explorer(finalHash), onchain_payments_with_memo: count, pass: passA });
results.push(`Part A — withdrawal timeout (${label}): ${branch}; on-chain payments with memo ${wid}: ${count} → ${passA ? 'PASS' : 'FAIL'} (${explorer(finalHash)})`);

// ---------- Part B ----------
const BRIDGE = process.env.BRIDGE_BASE_URL || 'https://api.sandbox.bridge.xyz/v0';
if (process.env.BRIDGE_API_KEY && fs.existsSync('bridge-transfer.json')) {
  if (!BRIDGE.includes('sandbox')) { console.error('Bridge base URL must be the SANDBOX'); process.exit(1); }
  const body = fs.readFileSync('bridge-transfer.json', 'utf8');
  const key = `PI-${today()}-T04-${Date.now()}`;
  const post = async (abortMs) => {
    const ctl = new AbortController(); const t = abortMs ? setTimeout(() => ctl.abort(), abortMs) : null;
    try {
      const res = await fetch(`${BRIDGE}/transfers`, { method: 'POST', signal: ctl.signal, headers: { 'Api-Key': process.env.BRIDGE_API_KEY, 'Idempotency-Key': key, 'Content-Type': 'application/json' }, body });
      return { outcome: 'response', status: res.status, json: await res.json().catch(() => ({})) };
    } catch (e) { return { outcome: 'client_timeout', error: e.name }; } finally { if (t) clearTimeout(t); }
  };
  const a1 = await post(Number(process.env.BRIDGE_ABORT_MS || 50));
  log('bridge_attempt_1', { idempotency_key: key, outcome: a1.outcome, status: a1.status });
  await sleep(3000);
  const a2 = await post(0); // retry with the SAME key: returns the original transfer if attempt 1 reached Bridge
  const a3 = await post(0);
  fs.writeFileSync(path.join(dir, 'bridge-retry.json'), JSON.stringify(redact({ attempt1: a1, attempt2: a2, attempt3: a3 }), null, 2));
  const passB = !!a2.json?.id && a2.json.id === a3.json?.id;
  log('partB_result', { idempotency_key: key, attempt2_id: a2.json?.id, attempt3_id: a3.json?.id, pass: passB });
  results.push(`Part B — Bridge SANDBOX create aborted, retried twice with Idempotency-Key ${key}: ids ${a2.json?.id} / ${a3.json?.id} → ${passB ? 'PASS' : 'CHECK'}`);
} else results.push('Part B — skipped (set BRIDGE_API_KEY and create bridge-transfer.json)');

fs.writeFileSync(path.join(dir, 'summary.md'), `# T04 — summary\n\nRun: ${new Date().toISOString()}\n\n${results.map((r) => `- ${r}`).join('\n')}\n`);
console.log('\n' + results.join('\n'));
