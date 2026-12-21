import { setTimeout as sleep } from 'node:timers/promises';
import { toStroops } from '../../../lib/amounts.mjs';
import { openStore } from '../../../lib/store.mjs';
import { USDC_ISSUER } from '../../../lib/testnet.mjs';
import { payments, readTransaction } from './horizon.mjs';

const open = ['AWAITING_PAYMENT', 'EXPIRED'];
const review = reason => ({ status: 'MANUAL_REVIEW', action: 'ALERT', reason });

export function classify(intent, tx, operations, feeAccount) {
  if (tx.successful !== true) return { status: 'IGNORED' };
  if (tx.memo_type !== 'text' || !tx.memo || !intent || tx.memo !== intent.id || intent.path !== 'A_DIRECT') {
    return review('NO_OPEN_MEMO');
  }
  // A crash may leave the intent transitioned but its journal or checkpoint unwritten.
  const recovering = intent.stellar_tx_hash === tx.hash;
  if (!open.includes(intent.status) && !recovering) return review('CLOSED_INTENT');
  if (tx.source_account !== intent.buyer_address) return review('UNEXPECTED_BUYER');
  const closed = Date.parse(tx.created_at);
  if (!Number.isFinite(closed) || closed < Math.floor(Date.parse(intent.created_at) / 1000) * 1000 ||
      !(closed <= Date.parse(intent.expires_at))) return review('OUTSIDE_TIME_BOUNDS');
  const problem = reason => ({ ...review(reason), intent_id: intent.id });
  if (operations.length !== 2 || tx.operation_count !== 2) return problem('EXPECTED_TWO_PAYMENTS');
  if (operations.some(op => op.type !== 'payment' || op.transaction_hash !== tx.hash ||
      op.transaction_successful === false || op.from !== intent.buyer_address ||
      op.asset_type !== 'credit_alphanum4' || op.asset_code !== 'USDC' || op.asset_issuer !== USDC_ISSUER)) {
    return problem('WRONG_PAYMENT_SOURCE_OR_ASSET');
  }
  const merchant = operations.find(op => op.to === intent.merchant_wallet);
  const fee = operations.find(op => op.to === feeAccount);
  if (!merchant || !fee || merchant === fee) return problem('WRONG_OR_MISSING_DESTINATION');
  let merchant_amount, fee_amount;
  try {
    merchant_amount = toStroops(merchant.amount);
    fee_amount = toStroops(fee.amount);
  } catch { return problem('INVALID_AMOUNT'); }
  if (fee_amount !== intent.fee_amount || !fee_amount || !merchant_amount) return problem('INVALID_SPLIT');
  const variance = merchant_amount + fee_amount - intent.amount;
  const facts = {
    intent_id: intent.id, merchant_wallet: merchant.to, buyer_address: merchant.from,
    fee_account: fee.to, merchant_amount, fee_amount, variance,
  };
  if (variance < 0n) return { ...facts, status: 'UNDERPAID', action: 'PROMPT_BUYER' };
  if (variance > 0n) return { ...facts, status: 'OVERPAID', action: 'MERCHANT_REFUND' };
  if (merchant_amount !== intent.merchant_amount || tx.hash !== intent.tx_hash) return problem('UNEXPECTED_TRANSACTION');
  return { ...facts, status: 'FUNDED' };
}

export function createHorizonDetector({ registry, feeAccount = process.env.FEE_ACCOUNT, intents, ledger, stateFile, fetchImpl = fetch }) {
  if (!/^G[A-Z2-7]{55}$/.test(feeAccount)) throw new Error('[TESTNET] Public FEE_ACCOUNT required');
  const store = openStore(stateFile, { cursors: new Map(), observations: new Map() });
  const inFlight = new Map();

  async function process(hash) {
    const { tx, operations } = await readTransaction(hash, fetchImpl);
    const intent = tx.memo_type === 'text' ? intents.get(tx.memo) : null;
    const result = classify(intent, tx, operations, feeAccount);
    const evidence = { stellar_tx_hash: hash, confirmed_at: tx.created_at };
    if (result.intent_id) {
      const current = intent.stellar_tx_hash === hash ? intent : intents.transition(intent.id, result.status, evidence);
      if (result.merchant_amount != null && !ledger.has(`stellar:${hash}`)) {
        ledger.recordDirect(current, { ...result, ...evidence, confirmed: true });
      }
      if (result.status === 'FUNDED') {
        intents.transition(intent.id, 'SETTLED');
        result.status = 'SETTLED';
      }
    }
    const observation = { environment: 'TESTNET', ...evidence, ...result };
    store.update(draft => { draft.observations.set(hash, observation); });
    return observation;
  }

  function checkHash(hash) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid Stellar hash');
  }

  async function processRefund(intentId, hash) {
    checkHash(hash);
    const intent = intents.get(intentId);
    if (intent?.path !== 'A_DIRECT' || !intent.stellar_tx_hash) throw new Error('No original direct payment');
    const { tx, operations } = await readTransaction(hash, fetchImpl);
    if (tx.memo_type !== 'text' || tx.memo !== intent.id || !tx.successful || operations.length !== 1 ||
        !(Date.parse(tx.created_at) >= Date.parse(intent.confirmed_at))) {
      throw new Error('Refund not confirmed for this order');
    }
    return ledger.recordRefund(intent, tx, operations[0]);
  }

  async function processTransaction(hash) {
    checkHash(hash);
    const existing = store.read().observations.get(hash);
    if (existing) return { ...existing, duplicate: true };
    if (inFlight.has(hash)) return { ...await inFlight.get(hash), duplicate: true };
    const work = process(hash);
    inFlight.set(hash, work);
    try { return await work; } finally { inFlight.delete(hash); }
  }

  const cursorFor = address => store.read().cursors.get(address) ?? '0';
  async function follow(address, signal, retryMs, onError) {
    while (!signal.aborted) {
      try {
        let cursor = cursorFor(address);
        for await (const p of payments(address, cursor, signal, fetchImpl)) {
          if (signal.aborted) return;
          if (typeof p.paging_token !== 'string' || !/^\d+$/.test(p.paging_token)) throw new Error('Invalid cursor');
          if (BigInt(p.paging_token) <= BigInt(cursor)) continue;
          if (p.type === 'payment' && p.to === address && p.asset_code === 'USDC') {
            await processTransaction(p.transaction_hash);
          }
          cursor = p.paging_token;
          store.update(draft => { draft.cursors.set(address, cursor); });
        }
      } catch {
        if (!signal.aborted) onError({ environment: 'TESTNET', event: 'RECONNECT', address, cursor: cursorFor(address) });
      }
      if (!signal.aborted) await sleep(retryMs, null, { signal }).catch(() => {});
    }
  }

  // A removed wallet may still be the pinned destination of an outstanding request.
  async function run({ signal, refreshMs = 60_000, retryMs = 2_000, onError = () => {} }) {
    if (!stateFile || !signal) throw new Error('Streaming requires a durable stateFile and AbortSignal');
    const watchers = new Map();
    try {
      while (!signal.aborted) {
        const addresses = new Set([feeAccount, ...await registry.listActiveWallets()]);
        for (const intent of intents.list()) {
          if (intent.path === 'A_DIRECT' && ['AWAITING_PAYMENT', 'FUNDED'].includes(intent.status)) {
            addresses.add(intent.merchant_wallet);
          }
        }
        for (const [address, watcher] of watchers) {
          if (addresses.has(address)) continue;
          watcher.controller.abort();
          await watcher.done;
          watchers.delete(address);
        }
        for (const address of addresses) {
          if (watchers.has(address)) continue;
          const controller = new AbortController();
          const done = follow(address, controller.signal, retryMs, onError);
          watchers.set(address, { controller, done });
        }
        await sleep(refreshMs, null, { signal }).catch(() => {});
      }
    } finally {
      for (const watcher of watchers.values()) watcher.controller.abort();
      await Promise.all([...watchers.values()].map(w => w.done));
    }
  }

  return { run, processTransaction, processRefund, cursorFor, observations: () => [...store.read().observations.values()] };
}
