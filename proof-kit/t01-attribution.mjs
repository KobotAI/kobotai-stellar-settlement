// T01 — Stellar TESTNET payment proof: intent → USDC payment with memo → detection on Horizon → attribution → reconciliation rows.
// Run: npm run t01      Output: output/T01/
import fs from 'node:fs';
import path from 'node:path';
import { server, Keypair, Operation, Memo, explorer, outDir, logger, fund, submit, setupAsset, trustAndFund,
         toStroops, fromStroops, today, ENV_LABEL } from './lib.mjs';

const dir = outDir('T01');
const log = logger(dir);

// 1. Accounts (public keys recorded; secrets never written).
const settlement = process.env.SETTLEMENT_SECRET ? Keypair.fromSecret(process.env.SETTLEMENT_SECRET) : Keypair.random();
const buyer = process.env.BUYER_SECRET ? Keypair.fromSecret(process.env.BUYER_SECRET) : Keypair.random();
const stranger = Keypair.random(); // pays with an unknown memo
log('run_started', { settlement: settlement.publicKey(), buyer: buyer.publicKey() });
if (!process.env.SETTLEMENT_SECRET) await fund(settlement);
if (!process.env.BUYER_SECRET) await fund(buyer);
await fund(stranger);

const { asset, issuer, label } = await setupAsset(log);
await submit(settlement, [Operation.changeTrust({ asset })]);
if (!process.env.BUYER_SECRET) await trustAndFund(buyer, asset, issuer, '1000');
await trustAndFund(stranger, asset, issuer, '100');
log('accounts_ready', { asset: label });

// 2. Payment intents (one per order). Replace ORDERS with real KobotAI order IDs.
const orders = (process.env.ORDERS || 'ORD-A,ORD-B,ORD-C,ORD-D,ORD-E,ORD-F,ORD-G').split(',');
const amounts = ['25', '40', '12.5', '60', '18', '30', '22'];
const d = today();
const intents = orders.map((order, i) => ({
  intent_id: `PI-${d}-${String(i + 1).padStart(4, '0')}`, order_id: order, merchant_id: process.env.MERCHANT_ID || 'M-TEST',
  asset: 'USDC', amount: amounts[i % amounts.length], memo: `PI-${d}-${String(i + 1).padStart(4, '0')}`,
  destination: settlement.publicKey(), state: 'awaiting_payment', created_at: new Date().toISOString(),
}));
for (const it of intents) log('intent_created', it);
fs.writeFileSync(path.join(dir, 'intents.json'), JSON.stringify(intents, null, 2));

// 3. Buyer payments covering each scenario.
const scenarios = [
  { kind: 'exact', intent: 0 }, { kind: 'exact', intent: 1 }, { kind: 'exact', intent: 2 },
  { kind: 'exact', intent: 3 }, { kind: 'exact', intent: 4 },
  { kind: 'under', intent: 5, delta: '-5' }, { kind: 'over', intent: 6, delta: '3' },
  { kind: 'no_memo', amount: '15' }, { kind: 'unknown_memo', amount: '9', memo: `PI-${d}-9999`, from: 'stranger' },
];
const sent = [];
for (const sc of scenarios) {
  const it = sc.intent !== undefined ? intents[sc.intent] : null;
  const amount = it ? fromStroops(toStroops(it.amount) + (sc.delta ? toStroops(sc.delta) : 0n)) : sc.amount;
  const memoText = it ? it.memo : sc.memo;
  const from = sc.from === 'stranger' ? stranger : buyer;
  const hash = await submit(from, [Operation.payment({ destination: settlement.publicKey(), asset, amount })], memoText ? Memo.text(memoText) : null);
  sent.push({ scenario: sc.kind, intent_id: it?.intent_id || null, amount, memo: memoText || null, hash });
  log('payment_sent', { scenario: sc.kind, amount, memo: memoText || null, hash, link: explorer(hash) });
}

// 4. Detector: read payments to the settlement account from Horizon (cursor persisted), attribute by memo.
await new Promise((r) => setTimeout(r, 6000));
const cursorFile = path.join(dir, 'cursor.txt');
const page = await server.payments().forAccount(settlement.publicKey()).order('asc').limit(200).call();
const byMemo = new Map(intents.map((i) => [i.memo, i]));
const rows = [];
for (const p of page.records) {
  if (p.type !== 'payment' || p.to !== settlement.publicKey() || p.asset_code !== asset.getCode() || p.asset_issuer !== asset.getIssuer()) continue;
  const tx = await p.transaction();
  const memo = tx.memo_type === 'text' ? tx.memo : null;
  const it = memo ? byMemo.get(memo) : null;
  let state, note = '';
  if (!memo) { state = 'manual_review'; note = 'no memo — never auto-credited'; }
  else if (!it) { state = 'manual_review'; note = 'memo does not match any intent'; }
  else {
    const diff = toStroops(p.amount) - toStroops(it.amount);
    state = diff === 0n ? 'funded' : diff < 0n ? 'underpaid' : 'overpaid';
    if (diff < 0n) note = `short by ${fromStroops(-diff)}; held, buyer prompted`;
    if (diff > 0n) note = `excess ${fromStroops(diff)} to refund queue`;
    it.state = state;
  }
  const row = { intent_id: it?.intent_id || '', order_id: it?.order_id || '', merchant_id: it?.merchant_id || '', expected_amount: it?.amount || '',
    received_amount: p.amount, asset: label, memo: memo || '', stellar_tx_hash: p.transaction_hash, ledger_time: p.created_at,
    from: p.from, state, variance: it ? fromStroops(toStroops(p.amount) - toStroops(it.amount)) : '', note, link: explorer(p.transaction_hash) };
  rows.push(row);
  log('payment_detected', { hash: p.transaction_hash, memo, amount: p.amount, attributed_to: it?.intent_id || null, state });
  fs.writeFileSync(cursorFile, p.paging_token);
}

// 5. Outputs.
const cols = Object.keys(rows[0] || { intent_id: '' });
const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => `"${String(r[c]).replace(/"/g, '""')}"`).join(','))].join('\n');
fs.writeFileSync(path.join(dir, 'reconciliation.csv'), csv);
fs.writeFileSync(path.join(dir, 'hashes.txt'), sent.map((s) => `${s.scenario}\t${s.memo || '(none)'}\t${s.amount}\t${s.hash}\t${explorer(s.hash)}`).join('\n') + '\n');
fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ environment: ENV_LABEL, settlement: settlement.publicKey(), buyer: buyer.publicKey(), stranger: stranger.publicKey(), asset: label }, null, 2));
const count = (s) => rows.filter((r) => r.state === s).length;
const summary = `# T01 — summary (${ENV_LABEL})

Run: ${new Date().toISOString()}
Asset: ${label}
Settlement account: ${settlement.publicKey()}

Payments sent: ${sent.length} · detected: ${rows.length}
- funded (exact, attributed by memo): ${count('funded')}
- underpaid (held): ${count('underpaid')}
- overpaid (excess to refund queue): ${count('overpaid')}
- manual_review (no memo / unknown memo): ${count('manual_review')}

Pass: ${count('funded') === 5 && count('underpaid') === 1 && count('overpaid') === 1 && count('manual_review') === 2 ? 'YES' : 'NO — inspect log.jsonl'}
`;
fs.writeFileSync(path.join(dir, 'summary.md'), summary);
log('run_finished', { detected: rows.length });
console.log('\n' + summary);
