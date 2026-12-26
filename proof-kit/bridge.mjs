import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { BRIDGE_BASE_URL } from '../lib/testnet.mjs';
import { required } from './lib.mjs';
import { redact } from './t02-redact.mjs';

async function customer(adapter, merchant_id) {
  if (process.env.BRIDGE_CUSTOMER_ID) return required('BRIDGE_CUSTOMER_ID');
  const link = await adapter.createKycLink({
    merchant_id, email: required('BRIDGE_KYC_EMAIL'), full_name: required('BRIDGE_KYC_NAME'),
  });
  if (!link.customer_id) throw new Error('KYC has not issued a customer yet');
  await adapter.simulateKycApproval({ customer_id: link.customer_id });
  return link.customer_id;
}

async function collect(adapter, merchant_id, deposit_id, intent, row) {
  for (let poll = 0; poll < 30; poll++) {
    const history = [];
    let starting_after;
    do {
      const { data } = await adapter.fetchHistory({ merchant_id, deposit_id, starting_after });
      if (!data.length) break;
      history.push(...data);
      const last = data.at(-1);
      if (Date.parse(last.created_at) < Date.parse(intent.created_at)) break;
      if (!last.id || last.id === starting_after || history.length > 2000) throw new Error('Incomplete history');
      starting_after = last.id;
    } while (!deposit_id);
    adapter.processHistory(history.filter(event => Date.parse(event.created_at) >= Date.parse(intent.created_at)));
    const events = adapter.listEvents().filter(event => event.intent_id === intent.id);
    row.activity = events.map(event => ({
      ...redact(event), amount: event.amount, merchant_amount: event.merchant_amount,
      fee_amount: event.fee_amount, bridge_fee: event.bridge_fee,
    }));
    const final = events.find(event => event.type === 'payment_processed');
    if (final) {
      return ['funds_received', 'payment_submitted', 'payment_processed'].every(type =>
        events.some(e => e.type === type && e.deposit_id === final.deposit_id && e.status === 'MATCHED')) &&
        final.fee_amount === intent.fee_amount && final.merchant_amount + final.bridge_fee === intent.merchant_amount;
    }
    if (events.some(e => ['refunded', 'error', 'refund_failed'].includes(e.type))) return false;
    if (poll < 29) await sleep(2000);
  }
  return false;
}

export function checkWebhook(adapter, ledger, capture, matched) {
  const { body, headers } = capture;
  const signature = headers['X-Webhook-Signature'] ?? headers['x-webhook-signature'];
  const before = ledger.entries.length;
  adapter.handleWebhook(body, signature);
  // Only inspect the body after the adapter has verified the exact captured bytes.
  const { event_category, event_object } = JSON.parse(body);
  if (event_category !== 'virtual_account.activity' || !matched.some(row =>
    row.activity?.some(e => e.activity_id === event_object.id && e.deposit_id === event_object.deposit_id && e.type === event_object.type))) {
    return false;
  }
  const duplicate = adapter.handleWebhook(body, signature);
  let tamperedRejected = false;
  try { adapter.handleWebhook(body + ' ', signature); } catch { tamperedRejected = true; }
  return duplicate.status === 'DUPLICATE' && tamperedRejected && before === ledger.entries.length;
}

export async function virtualAccountPayments(ctx, orders, report) {
  report.stage = 'sandbox customer and virtual account';
  const adapter = ctx.bridge();
  adapter.retryPending();
  const merchant_id = ctx.merchant_id;
  const customer_id = await customer(adapter, merchant_id);
  const account = await adapter.createVirtualAccount({ merchant_id, customer_id });
  report.virtual_account = redact(account);
  for (const order of orders) {
    report.stage = 'sandbox deposit';
    const intent = await ctx.issue(order);
    const row = { intent_id: intent.id, delivery: 'SIMULATED' };
    report.results.push(row);
    if (intent.merchant_wallet !== account.destination.address || Date.parse(intent.expires_at) <= Date.now()) return false;
    const previous = adapter.listEvents().find(e => e.intent_id === intent.id && e.type === 'funds_received');
    const deposit = previous ?? await adapter.simulateDeposit({ merchant_id, request_id: intent.id, amount: intent.amount });
    if (deposit.success === false) return false;
    report.stage = 'sandbox deposit history and fee verification';
    row.pass = await collect(adapter, merchant_id, deposit.deposit_id, intent, row);
    if (!row.pass) return false;
  }
  report.stage = 'fresh signed webhook, replay and tamper checks';
  report.webhook = 'NOT_RUN';
  if (!process.env.BRIDGE_WEBHOOK_CAPTURE) return false;
  const capture = JSON.parse(readFileSync(required('BRIDGE_WEBHOOK_CAPTURE'), 'utf8'));
  report.webhook = checkWebhook(adapter, ctx.ledger, capture, report.results) ? 'PASS' : 'FAIL';
  return orders.length > 0 && report.webhook === 'PASS';
}

// Each delivery is matched by the intent ID in its Stellar memo, so equal amounts are allowed.
export async function memoDeliveries(ctx, orders, report, { polls = 30, waitMs = 2000 } = {}) {
  const merchant_id = ctx.merchant_id;
  const customer_id = required('BRIDGE_CUSTOMER_ID');
  const adapter = ctx.bridge();
  adapter.retryPending();
  for (const order of orders) {
    report.stage = 'sandbox transfer with the intent ID as memo';
    const intent = await ctx.issue(order);
    const row = { intent_id: intent.id, delivery: 'SIMULATED' };
    report.results.push(row);
    const seen = () => adapter.listEvents().filter(event => event.intent_id === intent.id);
    if (!seen().some(event => event.type === 'payment_processed')) {
      await adapter.createTransfer({ merchant_id, customer_id, intent_id: intent.id });
    }
    report.stage = 'sandbox transfer states and memo match';
    let final;
    for (let poll = 0; poll < polls && !final; poll++) {
      if (poll) await sleep(waitMs);
      const transfer = await adapter.fetchTransfer({ intent_id: intent.id });
      row.transfer = redact(transfer);
      const outcome = adapter.processTransfer(transfer);
      row.status = outcome.status;
      if (outcome.status === 'MANUAL_REVIEW') { row.reason = outcome.reason; break; }
      if (['refunded', 'refund_failed', 'error', 'canceled'].includes(transfer.state)) break;
      final = seen().find(event => event.type === 'payment_processed');
    }
    // Polling can miss a short-lived state. List only what was observed.
    row.states_observed = seen().map(event => event.type);
    row.matched_by = final?.matched_by ?? null;
    row.pass = final?.status === 'MATCHED' && final.matched_by === 'blockchain_memo' &&
      row.transfer.destination?.blockchain_memo === intent.id && final.fee_amount === intent.fee_amount &&
      final.merchant_amount + final.bridge_fee === intent.merchant_amount;
    if (!row.pass) return false;
  }
  return orders.length > 0;
}

export async function retryTransfer(ctx, orders, scenario, report) {
  const merchant_id = ctx.merchant_id;
  for (const order of orders) {
    const row = { delivery: 'SIMULATED', response_loss_injected: false, attempts: 0 };
    report.results.push(row);
    let original, firstKey, sameKey = true;
    const adapter = ctx.bridge(async (url, options) => {
      const response = await fetch(url, options);
      if (url !== `${BRIDGE_BASE_URL}/transfers` || options.method !== 'POST') return response;
      row.attempts++;
      const key = options.headers['Idempotency-Key'];
      firstKey ??= key;
      sameKey &&= Boolean(key) && firstKey === key;
      if (scenario === 'timeout' && !row.response_loss_injected && response.ok) {
        original = (await response.json()).id;
        row.response_loss_injected = true;
        throw new DOMException('Injected response loss', 'TimeoutError');
      }
      return response;
    });
    report.stage = 'sandbox transfer creation and retry';
    const customer_id = required('BRIDGE_CUSTOMER_ID');
    const intent = await ctx.issue(order);
    const request = { merchant_id, customer_id, intent_id: intent.id };
    const first = await adapter.createTransfer(request);
    const retry = await adapter.createTransfer(request);
    row.intent_id = intent.id;
    row.transfer = redact(first);
    row.same_key = sameKey;
    row.pass = sameKey && Boolean(first.id) && first.id === retry.id &&
      (scenario !== 'timeout' || (row.response_loss_injected && original === first.id));
    if (!row.pass) return false;
  }
  return orders.length > 0;
}
