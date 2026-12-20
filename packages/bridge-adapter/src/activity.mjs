import { splitAmount, toStroops } from '../../../lib/amounts.mjs';
import { identifier, simulation } from './client.mjs';
import { readWebhook } from './webhook.mjs';

function inWindow(intent, time) {
  return typeof intent.created_at === 'string' && typeof intent.expires_at === 'string' &&
    Date.parse(intent.created_at) <= time && time < Date.parse(intent.expires_at);
}

export function isOpen(intent, time) {
  return typeof intent.id === 'string' && intent.id.length > 0 && intent.path === 'B_BRIDGE' &&
    intent.status === 'AWAITING_PAYMENT' && inWindow(intent, time);
}

export function validSplit(intent) {
  if (typeof intent.amount !== 'bigint' || intent.amount <= 0n) return false;
  const expected = splitAmount(intent.amount);
  return intent.fee_amount === expected.fee_amount && intent.merchant_amount === expected.merchant_amount;
}

// VA history usually omits the address. Never let a reported route override the issued VA.
export function correctRoute(row, expected) {
  const dest = row.destination ?? {};
  if (typeof dest !== 'object' || Array.isArray(dest) || dest.bridge_wallet_id || dest.external_account_id) return false;
  const addresses = [dest.address, dest.to_address, row.destination_address, row.to_address,
    row.merchant_wallet, row.receipt?.destination_address];
  return addresses.every(address => address == null || address === expected.address) &&
    [dest.payment_rail, row.destination_payment_rail].every(rail => rail == null || rail === 'stellar') &&
    [dest.currency, row.destination_currency, row.receipt?.final_currency].every(code => code == null || code === 'usdc') &&
    (dest.blockchain_memo == null || dest.blockchain_memo === expected.blockchain_memo);
}

const stages = ['funds_received', 'in_review', 'payment_submitted', 'payment_processed', 'refund_in_flight', 'refunded', 'error'];
const terminal = new Set(['payment_processed', 'refunded', 'error']);
function stage(type) {
  if (type === 'refund' || type === 'returned') return 'refunded';
  if (type === 'refund_failed') return 'error';
  return type;
}

function reported(...values) {
  const amounts = values.filter(value => value != null).map(value => {
    if (typeof value !== 'string') throw new Error('Expected a Bridge decimal string');
    return toStroops(value);
  });
  if (amounts.some(amount => amount !== amounts[0])) throw new Error('Conflicting Bridge amounts');
  return amounts[0];
}

function readAmounts(row, knownGross) {
  const receipt = row.receipt ?? {};
  const outgoing = ['payment_submitted', 'payment_processed'].includes(row.type);
  if ((row.currency != null && row.currency !== 'usd' && !(outgoing && row.currency === 'usdc')) ||
      [receipt.initial_currency, receipt.developer_fee_currency, row.developer_fee_currency,
        receipt.exchange_fee_currency, row.exchange_fee_currency].some(code => code != null && code !== 'usd') ||
      [receipt.gas_fee_currency, row.gas_fee_currency].some(code => code != null && !['usd', 'usdc'].includes(code))) {
    throw new Error('Unexpected denomination');
  }
  // Only funds_received establishes gross. A receipt can corroborate it, never replace it.
  const amount = reported(row.amount);
  const gross = row.type === 'funds_received' ? amount : knownGross;
  const initial = reported(receipt.initial_amount);
  if (!gross || (initial != null && initial !== gross) || (!outgoing && amount != null && amount !== gross)) {
    throw new Error('Missing or inconsistent gross');
  }
  const result = { amount: gross };
  if (row.type !== 'funds_received' && row.type !== 'payment_processed') return result;
  const fee = reported(receipt.developer_fee, row.developer_fee_amount);
  const exchange = reported(receipt.exchange_fee, row.exchange_fee_amount);
  const gas = reported(receipt.gas_fee, row.gas_fee);
  if (fee != null) result.fee_amount = fee;
  if (exchange != null || gas != null) result.bridge_fee = (exchange ?? 0n) + (gas ?? 0n);
  if (row.type === 'funds_received') return result;

  // A receipt with no final_amount means Bridge does not yet know the output. Without a
  // receipt, the documented payment_processed amount and fee fields are the actuals.
  const merchant = row.receipt == null ? amount : reported(receipt.final_amount);
  result.bridge_fee ??= 0n;
  if (!merchant || fee == null || merchant + fee + result.bridge_fee !== gross ||
      (amount != null && amount !== merchant && amount !== gross)) {
    throw new Error('Missing or inconsistent delivery amounts');
  }
  return { ...result, merchant_amount: merchant };
}

function attribute(state, row, event, { intents, now, feeAccount }) {
  const type = stage(row.type);
  const { deposit_id, virtual_account_id } = row;
  const account = [...state.accounts.values()].find(item => item.id === virtual_account_id);
  const deposit = state.deposits.get(deposit_id) ?? { virtual_account_id, seen: new Set() };
  function review(reason) {
    deposit.review = reason;
    return { ...event, status: 'MANUAL_REVIEW', reason };
  }

  if (!stages.includes(type) && !['funds_below_threshold', 'funds_fully_consumed_by_fee'].includes(type)) {
    return { ...event, status: 'IGNORED' };
  }
  if (typeof deposit_id !== 'string' || !deposit_id.trim()) return review('MISSING_DEPOSIT');
  state.deposits.set(deposit_id, deposit);
  if (deposit.review) return review(deposit.review);
  if (!account?.routeConfirmed || deposit.virtual_account_id !== virtual_account_id ||
      (row.customer_id != null && row.customer_id !== account.customer_id) ||
      (row.merchant_id != null && row.merchant_id !== account.merchant_id)) return review('ACCOUNT_MISMATCH');
  event.merchant_id = account.merchant_id;
  if (!correctRoute(row, account.destination) || account.destination.address.toUpperCase() === feeAccount.trim().toUpperCase()) {
    return review('DESTINATION_MISMATCH');
  }
  if (!stages.includes(type) || row.combined_from?.length || row.combined_subtotal_amount != null) {
    return review('NON_INDIVIDUAL_PAYMENT');
  }

  if (type !== 'funds_received' && !deposit.seen.has('funds_received')) return review('MISSING_FUNDS_RECEIVED');

  const ids = [row.transfer_id, row.bridge_transfer_id, row.transfer?.id, row.receipt?.transfer_id, deposit.transfer];
  const transfer = ids.find(id => id != null);
  if (transfer != null) {
    if (typeof transfer !== 'string' || !transfer.trim() || ids.some(id => id != null && id !== transfer) ||
        (state.transfers.has(transfer) && state.transfers.get(transfer) !== deposit_id)) return review('TRANSFER_MISMATCH');
    state.transfers.set(transfer, deposit_id);
    deposit.transfer = transfer;
  }
  event.bridge_transfer_id = deposit.transfer ?? null;
  if (deposit.seen.has(type)) return { ...event, status: 'DUPLICATE' };
  if (deposit.terminal || (deposit.seen.has('refund_in_flight') && type.startsWith('payment_'))) {
    return review('CONFLICTING_STATE');
  }

  let amounts;
  try { amounts = readAmounts(row, deposit.intent?.amount); } catch { return review('INVALID_AMOUNTS'); }
  event.amount = amounts.amount;
  const time = now();
  const occurred = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
  if (!deposit.intent) {
    const matches = intents.list().filter(intent => intent.merchant_id === account.merchant_id &&
      intent.amount === amounts.amount && isOpen(intent, time) && inWindow(intent, occurred));
    if (matches.length !== 1) return review(matches.length ? 'AMBIGUOUS_INTENT' : 'NO_INTENT');
    const [intent] = matches;
    if (state.claims.has(intent.id)) return review('INTENT_ALREADY_CLAIMED');
    if (intent.merchant_wallet !== account.destination.address) return review('DESTINATION_MISMATCH');
    if (!validSplit(intent)) return review('INVALID_SPLIT');
    state.claims.set(intent.id, { deposit_id });
    deposit.intent = structuredClone(intent);
    deposit.receivedAt = occurred;
  } else if (['refund_in_flight', 'refunded', 'error'].includes(type)) {
    // Expiry closes the payment window, not the obligation to clear a known deposit.
    if (!(occurred >= deposit.receivedAt && occurred <= time)) return review('INVALID_RETURN_TIME');
  } else if (!inWindow(deposit.intent, occurred) || !inWindow(deposit.intent, time)) {
    return review('OUTSIDE_INTENT_WINDOW');
  }
  const intent = deposit.intent;
  if (intent.merchant_wallet !== account.destination.address) return review('DESTINATION_MISMATCH');
  deposit.seen.add(type);
  deposit.terminal = terminal.has(type);
  const details = { ...amounts, deposit_id, bridge_transfer_id: event.bridge_transfer_id, merchant_wallet: intent.merchant_wallet };
  if (type === 'funds_received' || deposit.terminal) {
    const effect = { type, ...details, confirmed: true, environment: simulation.environment, simulated: true };
    state.pending.set(event.activity_id + ':' + type, { intent, effect });
  }
  return { ...event, ...details, intent_id: intent.id, status: 'MATCHED' };
}

export function activityProcessor(options) {
  const { store, ledger, webhookPublicKey, now } = options;

  // Commit dedup, the intent claim and the outbox together before calling the separate ledger.
  function retryPending() {
    for (const [key, { intent, effect }] of store.read().pending) {
      ledger.recordBridge(intent, effect);
      store.update(draft => { draft.pending.delete(key); });
    }
  }

  function ingest(row, event_id = null) {
    const outcome = store.update(state => {
      if (event_id) {
        if (state.webhooks.has(event_id)) return { ...simulation, status: 'DUPLICATE' };
        state.webhooks.add(event_id);
      }
      if (!row) return { ...simulation, status: 'IGNORED' };
      const activity_id = identifier(row.id);
      const type = identifier(row.type);
      // An updated activity can advance to another stage without a new activity ID.
      const key = JSON.stringify([activity_id, type]);
      if (state.events.has(key)) return { ...simulation, status: 'DUPLICATE' };
      const event = { ...simulation, event_id, activity_id, type, deposit_id: row.deposit_id ?? null };
      const result = attribute(state, row, event, options);
      state.events.set(key, result);
      return result;
    });
    retryPending();
    return outcome;
  }

  function handleWebhook(rawBody, signature) {
    const envelope = readWebhook(rawBody, signature, webhookPublicKey, now());
    const event_id = identifier(envelope.event_id);
    if (envelope.event_category !== 'virtual_account.activity') return ingest(null, event_id);
    const row = envelope.event_object;
    if (!row || (envelope.api_version != null && envelope.api_version !== 'v0') ||
        (envelope.event_object_id != null && envelope.event_object_id !== row.id) ||
        (envelope.event_type && !['virtual_account.activity.created', 'virtual_account.activity.updated'].includes(envelope.event_type))) {
      throw new Error('Invalid Bridge activity envelope');
    }
    return ingest(row, event_id);
  }

  function processHistory(page) {
    const rows = Array.isArray(page) ? page : page.data;
    // Bridge returns newest first; some lifecycle steps have identical timestamps.
    return [...rows].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) ||
      stages.indexOf(stage(a.type)) - stages.indexOf(stage(b.type))).map(row => ingest(row));
  }

  return { handleWebhook, processHistory, processActivity: row => ingest(row), retryPending,
    pendingCount: () => store.read().pending.size, listEvents: () => [...store.read().events.values()] };
}
