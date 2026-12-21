// Reconcile actual observed legs, not a second split of the expected gross.
// The virtual-account route can report a deposit ID without a separate transfer ID.
export function reconcile(intents, entries, trial_balance) {
  const byIntent = new Map();
  for (const entry of entries) {
    if (!byIntent.has(entry.intent_id)) byIntent.set(entry.intent_id, []);
    byIntent.get(entry.intent_id).push(entry);
  }
  const rows = intents.map(intent => {
    const legs = byIntent.get(intent.id) ?? [];
    byIntent.delete(intent.id);
    const bridge = intent.path === 'B_BRIDGE';
    const deposit = legs.find(l => l.type === 'funds_received');
    const delivery = legs.find(l => l.type === (bridge ? 'payment_processed' : 'payment'));
    const reversal = legs.find(l => l.type === 'refunded' || l.type === 'error');
    const orphan = !delivery || (bridge && (!deposit || delivery.deposit_id !== deposit.deposit_id));
    const matches = legs.every(l => l.order_id === intent.order_id && l.path === intent.path &&
      l.merchant_wallet === intent.merchant_wallet);
    // Network costs reduce Bridge's actual net. A wrong developer fee must not
    // cancel a compensating merchant error just because the gross balances.
    const merchantVariance = delivery ? delivery.merchant_amount + delivery.bridge_fee - intent.merchant_amount : null;
    const feeVariance = delivery ? delivery.fee_amount - intent.fee_amount : null;
    const grossVariance = delivery ? delivery.amount - intent.amount : null;
    const variance = grossVariance || feeVariance || merchantVariance;
    const linked = bridge ? deposit?.amount === intent.amount : intent.status === 'SETTLED' &&
      delivery?.stellar_tx_hash === intent.stellar_tx_hash && delivery?.stellar_tx_hash === intent.tx_hash;
    const pass = !orphan && !reversal && matches && linked && variance === 0n;
    const row = {
      environment: bridge ? 'BRIDGE-SANDBOX' : 'TESTNET',
      intent_id: intent.id, order_id: intent.order_id, path: intent.path,
      bridge_transfer_id: delivery?.bridge_transfer_id ?? deposit?.bridge_transfer_id ?? null,
      deposit_id: deposit?.deposit_id ?? null, stellar_tx_hash: delivery?.stellar_tx_hash ?? null,
      merchant_wallet: delivery?.merchant_wallet ?? deposit?.merchant_wallet ?? intent.merchant_wallet,
      merchant_amount: delivery?.merchant_amount ?? null, fee_amount: delivery?.fee_amount ?? null,
      bridge_fee: delivery?.bridge_fee ?? null, variance, fee_variance: feeVariance, merchant_variance: merchantVariance,
      refunded_amount: legs.filter(l => l.type === 'refund').reduce((n, l) => n + l.amount, 0n),
      status: reversal ? reversal.type.toUpperCase() : orphan ? 'ORPHAN' : !pass ? 'MISMATCH' : bridge ? 'SIMULATED' : 'SETTLED',
      orphan, pass,
    };
    if (bridge) row.delivery = 'SIMULATED';
    return row;
  });
  const unmatched = [...byIntent.values()].flat().map(l => l.reference);
  const orphans = unmatched.length + rows.filter(row => row.orphan).length;
  const pass = rows.length > 0 && orphans === 0 && trial_balance === 0n && rows.every(row => row.pass);
  return { rows, unmatched, orphans, trial_balance, pass };
}
