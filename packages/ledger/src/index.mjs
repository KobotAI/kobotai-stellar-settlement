import { isDeepStrictEqual } from 'node:util';
import { stroops, toStroops } from '../../../lib/amounts.mjs';
import { openStore } from '../../../lib/store.mjs';
import { USDC_ISSUER } from '../../../lib/testnet.mjs';
import { reconcile } from './reconcile.mjs';

const line = (account, amount) => ({ account, amount });
const hashRef = hash => {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid Stellar hash');
  return `stellar:${hash}`;
};
const sum = lines => lines.reduce((total, l) => total + l.amount, 0n);

function post(book, reference, intent, facts, lines) {
  if (book.has(reference)) throw new Error('Duplicate posting reference');
  if (lines.length < 2 || sum(lines) !== 0n) throw new Error('Unbalanced posting');
  const { id: intent_id, order_id, path } = intent;
  if (!intent_id || !order_id) throw new Error('Missing intent or order reference');
  book.set(reference, { reference, intent_id, order_id, path, ...facts, lines });
  return true;
}

// Positive = debit, negative = credit. These are receipt categories, never
// spendable accounts for individual merchants. External effects have unique refs.
export class Ledger {
  #store;
  #feeAccount;
  constructor({ stateFile, feeAccount = process.env.FEE_ACCOUNT } = {}) {
    this.#store = openStore(stateFile, new Map());
    this.#feeAccount = feeAccount;
  }
  get entries() { return [...this.#store.read().values()]; }
  has(reference) { return this.#store.read().has(reference); }
  trialBalance() { return this.entries.reduce((n, entry) => n + sum(entry.lines), 0n); }
  reconcile(intents) { return reconcile(intents, this.entries, this.trialBalance()); }

  recordDirect(intent, receipt) {
    const { stellar_tx_hash, buyer_address, fee_account, merchant_wallet } = receipt;
    const reference = hashRef(stellar_tx_hash);
    if (intent.path !== 'A_DIRECT' || receipt.confirmed !== true || intent.stellar_tx_hash !== stellar_tx_hash ||
        !['FUNDED', 'SETTLED', 'UNDERPAID', 'OVERPAID'].includes(intent.status) ||
        !this.#feeAccount || this.#feeAccount !== fee_account || fee_account === merchant_wallet ||
        merchant_wallet !== intent.merchant_wallet || buyer_address !== intent.buyer_address) {
      throw new Error('Expected an attributed Horizon payment');
    }
    const merchant_amount = stroops(receipt.merchant_amount), fee_amount = stroops(receipt.fee_amount);
    const amount = stroops(merchant_amount + fee_amount);
    if (!merchant_amount || !fee_amount) throw new Error('Missing payment leg');
    return this.#store.update(book => {
      if ([...book.values()].some(row => row.intent_id === intent.id)) throw new Error('Duplicate direct payment');
      return post(book, reference, intent, {
        type: 'payment', environment: 'TESTNET', stellar_tx_hash, merchant_wallet,
        buyer_address, fee_account, amount, merchant_amount, fee_amount, bridge_fee: 0n,
      }, [line('buyer_payment', amount), line('wallet_delivery', -merchant_amount), line('stellar_fee', -fee_amount)]);
    });
  }

  recordBridge(intent, event) {
    const { type, deposit_id, bridge_transfer_id = null, merchant_wallet } = event;
    if (intent.path !== 'B_BRIDGE' || event.confirmed !== true || event.environment !== 'BRIDGE-SANDBOX' ||
        event.simulated !== true || typeof deposit_id !== 'string' || !deposit_id ||
        merchant_wallet !== intent.merchant_wallet || !['funds_received', 'payment_processed', 'refunded', 'error'].includes(type)) {
      throw new Error('Unconfirmed Bridge event or invalid destination');
    }
    const reference = `bridge:${deposit_id}:${type}`;
    const amount = stroops(event.amount);
    if (!amount) throw new Error('Missing deposit amount');
    const facts = { type, environment: 'BRIDGE-SANDBOX', delivery: 'SIMULATED', deposit_id, bridge_transfer_id, amount, merchant_wallet };
    let lines;
    if (type === 'funds_received') {
      lines = [line('bridge_deposit', amount), line('bridge_in_transit', -amount)];
    } else if (type === 'payment_processed') {
      const merchant_amount = stroops(event.merchant_amount), fee_amount = stroops(event.fee_amount);
      const bridge_fee = stroops(event.bridge_fee);
      if (!merchant_amount) throw new Error('Missing delivery');
      Object.assign(facts, { merchant_amount, fee_amount, bridge_fee });
      lines = [line('bridge_in_transit', amount), line('wallet_delivery', -merchant_amount),
        line('developer_fee', -fee_amount), line('bridge_fee', -bridge_fee)];
    } else {
      // A confirmed error is not evidence that the payer received a refund.
      lines = [line('bridge_in_transit', amount), line(type === 'refunded' ? 'bridge_deposit' : 'bridge_exception', -amount)];
    }
    return this.#store.update(book => {
      const prior = book.get(reference);
      if (prior) {
        // An outbox retry after a crash can repeat an already committed effect.
        if (prior.intent_id === intent.id && prior.order_id === intent.order_id &&
            Object.entries(facts).every(([key, value]) => isDeepStrictEqual(value, prior[key]))) return false;
        throw new Error('Conflicting Bridge replay');
      }
      const deposit = book.get(`bridge:${deposit_id}:funds_received`);
      if (type !== 'funds_received' && (!deposit || deposit.intent_id !== intent.id || deposit.order_id !== intent.order_id ||
          deposit.merchant_wallet !== merchant_wallet || deposit.amount !== amount ||
          (deposit.bridge_transfer_id && bridge_transfer_id && deposit.bridge_transfer_id !== bridge_transfer_id))) {
        throw new Error('Missing or mismatched deposit');
      }
      for (const row of book.values()) {
        if (bridge_transfer_id && row.bridge_transfer_id === bridge_transfer_id && row.deposit_id !== deposit_id) {
          throw new Error('Duplicate transfer');
        }
        if (row.intent_id === intent.id && (type === 'funds_received' || row.type !== 'funds_received')) {
          throw new Error('Intent already has this leg');
        }
      }
      return post(book, reference, intent, facts, lines);
    });
  }

  recordRefund(intent, tx, operation) {
    const reference = hashRef(tx.hash);
    if (tx.successful !== true || tx.operation_count !== 1 || tx.source_account !== intent.merchant_wallet ||
        operation.transaction_hash !== tx.hash || operation.type !== 'payment' || operation.transaction_successful === false ||
        operation.from !== intent.merchant_wallet || operation.to !== intent.buyer_address ||
        operation.asset_code !== 'USDC' || operation.asset_issuer !== USDC_ISSUER) {
      throw new Error('Expected a confirmed merchant refund on Horizon');
    }
    const amount = toStroops(operation.amount);
    return this.#store.update(book => {
      const delivery = book.get(hashRef(intent.stellar_tx_hash));
      const returned = [...book.values()].filter(row => row.intent_id === intent.id && row.type === 'refund')
        .reduce((total, row) => total + row.amount, 0n);
      if (!amount || delivery?.type !== 'payment' || delivery.intent_id !== intent.id || delivery.order_id !== intent.order_id ||
          delivery.buyer_address !== operation.to || delivery.merchant_wallet !== operation.from || returned + amount > delivery.merchant_amount) {
        throw new Error('Refund exceeds or does not match original delivery');
      }
      return post(book, reference, intent, {
        type: 'refund', environment: 'TESTNET', stellar_tx_hash: tx.hash, amount, merchant_wallet: operation.from,
      }, [line('merchant_refund', amount), line('buyer_refund', -amount)]);
    });
  }
}
