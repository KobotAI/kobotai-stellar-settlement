import { randomInt } from 'node:crypto';
import { StrKey } from '@stellar/stellar-base';
import { splitAmount, stroops } from '../../../lib/amounts.mjs';
import { openStore } from '../../../lib/store.mjs';
import { USDC_ISSUER } from '../../../lib/testnet.mjs';
import { buildPayment, loadAccount as horizonAccount } from './stellar.mjs';
import { createSubmitter } from './submission.mjs';

export { registerWalletsKit } from './wallets-kit.mjs';

export function intentReference(date = new Date(), n = randomInt(10_000)) {
  if (!Number.isInteger(n) || n < 0 || n >= 10_000) throw new RangeError('Daily intent range exhausted');
  const day = date.toISOString().slice(0, 10).replaceAll('-', '');
  return `PI-${day}-${String(n).padStart(4, '0')}`;
}

function utc(value, field) {
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
  if (typeof value !== 'string' || !iso.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${field} must be a UTC ISO timestamp`);
  }
  const canonical = new Date(value).toISOString();
  if (canonical.slice(0, 19) !== value.slice(0, 19)) throw new TypeError(`Invalid ${field}`);
  return canonical;
}

function checkAddress(value, field) {
  if (typeof value !== 'string' || !StrKey.isValidEd25519PublicKey(value)) {
    throw new TypeError(`${field} must be a Stellar G-address`);
  }
}

function normalize({ order_id, merchant_id, path, amount, expires_at, buyer_address, ...extra }) {
  if (Object.keys(extra).length) throw new TypeError('Unexpected payment intent field');
  if (typeof order_id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(order_id)) {
    throw new TypeError('order_id must be a UUID');
  }
  if (typeof merchant_id !== 'string' || !merchant_id.trim()) throw new TypeError('merchant_id is required');
  if (path !== 'A_DIRECT' && path !== 'B_BRIDGE') throw new TypeError('Invalid payment path');
  const amounts = splitAmount(stroops(amount));
  if (amounts.amount === 0n) throw new RangeError('Amount must be positive');
  const request = {
    order_id: order_id.toLowerCase(), merchant_id, path, ...amounts, expires_at: utc(expires_at, 'expires_at'),
  };
  if (path === 'A_DIRECT') {
    checkAddress(buyer_address, 'buyer_address');
    if (!amounts.fee_amount) throw new RangeError('Direct payment must yield at least one fee stroop');
    request.buyer_address = buyer_address;
  } else if (buyer_address !== undefined) {
    throw new TypeError('buyer_address is only for direct payments');
  }
  return request;
}

const detected = ['FUNDED', 'UNDERPAID', 'OVERPAID', 'MANUAL_REVIEW'];
const transitions = {
  CREATED: ['AWAITING_PAYMENT'],
  AWAITING_PAYMENT: [...detected, 'EXPIRED'],
  EXPIRED: detected,
  FUNDED: ['SETTLED'],
};

function advance(intent, status, { stellar_tx_hash: hash, confirmed_at }, time) {
  if (!intent) throw new Error('Unknown payment intent');
  if (hash !== undefined && (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) {
    throw new TypeError('Invalid stellar_tx_hash');
  }
  const confirmed = confirmed_at === undefined ? undefined : utc(confirmed_at, 'confirmed_at');
  if (hash && intent.stellar_tx_hash && hash !== intent.stellar_tx_hash) throw new Error('Conflicting transaction hash');
  if (confirmed && intent.confirmed_at && confirmed !== intent.confirmed_at) throw new Error('Conflicting confirmation time');
  if (intent.status === status) return intent;
  if (!transitions[intent.status]?.includes(status)) throw new Error(`Invalid transition ${intent.status} -> ${status}`);

  const expiry = Date.parse(intent.expires_at);
  if (status === 'EXPIRED' && (time <= expiry || hash || confirmed)) throw new Error('Cannot expire this intent');
  if (status === 'FUNDED' && (!hash || (intent.tx_hash && hash !== intent.tx_hash))) {
    throw new Error('Expected the confirmed payment transaction hash');
  }
  // A late detector must use Horizon's close time, not the delivery or journal time.
  const lateDelivery = detected.includes(status) && (time > expiry || intent.status === 'EXPIRED');
  if (status !== 'MANUAL_REVIEW' && (confirmed ? Date.parse(confirmed) > expiry : lateDelivery)) {
    throw new Error('Payment was not confirmed within the intent time bound');
  }
  if (hash) intent.stellar_tx_hash = hash;
  if (confirmed) intent.confirmed_at = confirmed;
  intent.status = status;
  return intent;
}

export function createPaymentIntents({
  registry, feeAccount = process.env.FEE_ACCOUNT, stateFile, now = Date.now, loadAccount = horizonAccount,
}) {
  if (typeof registry?.getActiveWallet !== 'function') throw new TypeError('Expected a wallet registry');
  const store = openStore(stateFile, {
    intents: new Map(), orders: new Map(), daily: new Map(), submissions: new Map(), receipts: new Map(),
  });
  const creating = new Map();

  async function issue(request) {
    const expiry = Date.parse(request.expires_at);
    if (expiry <= now()) throw new RangeError('expires_at must be in the future');
    const wallet = await registry.getActiveWallet(request.merchant_id);
    if (!wallet) throw new Error('Merchant has no ACTIVE wallet');
    checkAddress(wallet, 'ACTIVE wallet');
    let account;
    if (request.path === 'A_DIRECT') {
      checkAddress(feeAccount, 'FEE_ACCOUNT');
      if (new Set([request.buyer_address, wallet, feeAccount]).size !== 3) {
        throw new Error('Buyer, merchant and fee account must be distinct');
      }
      account = await loadAccount(request.buyer_address);
    }
    const time = now();
    if (expiry <= time) throw new RangeError('Intent expired during creation');
    return store.update(draft => {
      const day = Math.floor(time / 86_400_000);
      const n = draft.daily.get(day) ?? 0;
      const id = intentReference(new Date(time), n);
      const intent = {
        ...request, id, merchant_wallet: wallet, asset: 'USDC', asset_issuer: USDC_ISSUER,
        created_at: new Date(time).toISOString(), status: 'CREATED',
      };
      if (request.path === 'A_DIRECT') Object.assign(intent, buildPayment(intent, feeAccount, account));
      draft.daily.set(day, n + 1);
      draft.orders.set(request.order_id, id);
      draft.intents.set(id, intent);
      return advance(intent, 'AWAITING_PAYMENT', {}, time);
    });
  }

  async function createIntent(input) {
    const request = normalize(input);
    const { order_id } = request;
    const pending = creating.get(order_id);
    const { intents, orders } = store.read();
    const original = pending?.request ?? intents.get(orders.get(order_id));
    if (original) {
      if (Object.keys(request).some(key => request[key] !== original[key])) {
        throw new Error('Conflicting payment intent for this order');
      }
      return pending ? structuredClone(await pending.promise) : original;
    }
    const promise = Promise.resolve().then(() => issue(request));
    creating.set(order_id, { request, promise });
    try {
      return await promise;
    } finally {
      creating.delete(order_id);
    }
  }

  function transition(id, status, details = {}) {
    return store.update(draft => {
      const owner = draft.receipts.get(details.stellar_tx_hash);
      if (owner && owner !== id) throw new Error('Transaction hash already attributed to another intent');
      const intent = advance(draft.intents.get(id), status, details, now());
      if (intent.stellar_tx_hash) draft.receipts.set(intent.stellar_tx_hash, id);
      return intent;
    });
  }

  return {
    createIntent,
    get: id => store.read().intents.get(id) ?? null,
    list: () => [...store.read().intents.values()],
    transition,
    submitSigned: createSubmitter(store, now),
  };
}
