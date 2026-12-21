import { setTimeout as sleep } from 'node:timers/promises';
import { Account, Asset, BASE_FEE, Keypair, Memo, Operation, TransactionBuilder } from '@stellar/stellar-base';
import { fromStroops } from '../lib/amounts.mjs';
import { HORIZON_URL, NETWORK_PASSPHRASE, USDC_ISSUER } from '../lib/testnet.mjs';
import { openStore } from '../lib/store.mjs';
import { loadAccount, lookup, submit } from '../packages/payment-intents/src/stellar.mjs';
import { required, stateFile } from './lib.mjs';

export function isTwoOfThree(account) {
  const weights = account.signers.filter(s => s.weight > 0).map(s => s.weight).sort((a, b) => a - b);
  const threshold = account.thresholds.med_threshold;
  return weights.length === 3 && weights[2] < threshold && weights[0] + weights[1] >= threshold;
}

// Only the negative-case tool changes the body. Normal submissions must match
// the server's original XDR, including fee, sequence and Testnet time bounds.
export function paymentForCase(intent, scenario, feeAccount) {
  const original = TransactionBuilder.fromXDR(intent.xdr, NETWORK_PASSPHRASE);
  if (!['under', 'over', 'no_memo'].includes(scenario)) return original;
  const delta = scenario === 'under' ? -1n : scenario === 'over' ? 1n : 0n;
  const asset = new Asset('USDC', USDC_ISSUER);
  const source = new Account(intent.buyer_address, String(BigInt(original.sequence) - 1n));
  const builder = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .setTimebounds(0, Number(original.timeBounds.maxTime))
    .addOperation(Operation.payment({ destination: intent.merchant_wallet, asset, amount: fromStroops(intent.merchant_amount + delta) }))
    .addOperation(Operation.payment({ destination: feeAccount, asset, amount: fromStroops(intent.fee_amount) }));
  if (scenario !== 'no_memo') builder.addMemo(Memo.text(intent.id));
  return builder.build();
}

async function submitVariant(tx, hash, sent) {
  if (!sent) {
    try { await submit(tx.toXDR(), hash); } catch { /* Resolve ambiguity by hash, never a second POST. */ }
  }
  let found = await lookup(hash);
  if (found === null) {
    const after = (Number(tx.timeBounds.maxTime) + 1) * 1000;
    if (after > Date.now()) await sleep(after - Date.now());
    found = await lookup(hash);
  }
  if (found?.hash !== hash || found.successful !== true) throw new Error('Variant not confirmed');
}

// Independently count successful transactions from this buyer, not operation
// events (of which a valid split generates two) or successful HTTP responses.
async function countPayments(intent) {
  let cursor, count = 0;
  const since = Math.floor(Date.parse(intent.created_at) / 1000) * 1000;
  for (;;) {
    const url = new URL(`/accounts/${intent.buyer_address}/transactions`, HORIZON_URL);
    url.search = new URLSearchParams({ order: 'desc', limit: '200', ...(cursor && { cursor }) });
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error('History unavailable');
    const rows = (await res.json())._embedded.records;
    for (const row of rows) {
      if (Date.parse(row.created_at) < since) return count;
      if (row.successful === true && row.source_account === intent.buyer_address &&
          row.memo_type === 'text' && row.memo === intent.id) count++;
    }
    if (rows.length < 200) return count;
    const next = rows.at(-1).paging_token;
    if (!next || next === cursor) throw new Error('Invalid history cursor');
    cursor = next;
  }
}

export async function directPayments(ctx, orders, report) {
  report.stage = 'Testnet accounts and fee policy';
  const fee = required('FEE_ACCOUNT');
  const buyer = Keypair.fromSecret(required('BUYER_SECRET'));
  const address = buyer.publicKey();
  const merchant = await ctx.registry.getActiveWallet(ctx.merchant_id);
  if (address !== required('BUYER_ADDRESS') || !merchant || merchant === address ||
      !isTwoOfThree(await loadAccount(fee))) return false;
  for (const wallet of [address, merchant, fee]) if (!await ctx.registry.hasTrustline(wallet)) return false;
  const attempts = openStore(stateFile('proof-attempts'), new Map());
  for (const order of orders) {
    const { scenario } = order;
    report.stage = 'create direct intent';
    const intent = await ctx.issue(order, address);
    if (intent.merchant_wallet !== merchant) return false;
    const tx = paymentForCase(intent, scenario, fee);
    const hash = tx.hash().toString('hex');
    const previous = attempts.read().get(intent.id);
    if (previous && (previous.hash !== hash || previous.scenario !== scenario)) return false;
    const row = { scenario, intent_id: intent.id, merchant_wallet: merchant, fee_account: fee, stellar_tx_hash: hash };
    report.results.push(row);
    report.stage = 'Testnet submission';
    tx.sign(buyer);
    if (!previous) attempts.update(draft => { draft.set(intent.id, { hash, scenario }); });
    if (hash !== intent.tx_hash) {
      await submitVariant(tx, hash, Boolean(previous));
    } else {
      let submitted = 0, queries = 0, dropped = false;
      const send = () => ctx.intents.submitSigned(intent.id, tx.toXDR(), {
        async submit(xdr, id) {
          submitted++;
          const receipt = await submit(xdr, id);
          if (scenario === 'timeout' && receipt.successful) {
            dropped = true;
            throw new DOMException('Injected response loss', 'TimeoutError');
          }
          return receipt;
        },
        lookup(id) { queries++; return lookup(id); },
      });
      const sends = scenario === 'duplicate' ? await Promise.all([send(), send()]) : [await send()];
      if (scenario === 'duplicate') sends.push(await send());
      Object.assign(row, { submissions: submitted, queries, response_loss_injected: dropped, requests: sends.length });
      if (!sends.every(r => r.tx_hash === hash && r.outcome === 'SUBMITTED')) return false;
      if (scenario === 'timeout' && (!dropped || !queries)) return false;
      if (scenario === 'duplicate' && submitted !== 1) return false;
    }
    report.stage = 'Horizon confirmation and attribution';
    const result = await ctx.detector.processTransaction(hash);
    const expected = { under: 'UNDERPAID', over: 'OVERPAID', no_memo: 'MANUAL_REVIEW' }[scenario] ?? 'SETTLED';
    Object.assign(row, { status: result.status, attributed_to: result.intent_id ?? null, action: result.action,
      merchant_amount: result.merchant_amount, fee_amount: result.fee_amount, variance: result.variance });
    row.pass = result.status === expected && (scenario === 'no_memo' ? !result.intent_id : result.intent_id === intent.id);
    if (scenario === 'duplicate' || scenario === 'timeout') {
      row.payments = await countPayments(intent);
      row.pass &&= row.payments === 1 && ctx.ledger.entries.filter(e => e.intent_id === intent.id).length === 1;
    }
    if (!row.pass) return false;
  }
  return orders.length > 0;
}
