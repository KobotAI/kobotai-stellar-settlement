import { createHash } from 'node:crypto';
import { fromStroops, stroops } from '../../../lib/amounts.mjs';
import { openStore } from '../../../lib/store.mjs';
import { assertSandbox, createClient, idempotencyKey, identifier, SANDBOX, simulation } from './client.mjs';
import { activityProcessor, correctRoute, isOpen, validSplit } from './activity.mjs';

export { assertSandbox, idempotencyKey, SANDBOX };

function usd(value) {
  if (value <= 0n || value % 100_000n !== 0n) throw new RangeError('USD amount and fee must be positive whole cents');
  const [whole, fraction = ''] = fromStroops(value).split('.');
  return `${whole}.${fraction.padEnd(2, '0').slice(0, 2)}`;
}

function memo(value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 28) {
    throw new RangeError('Stellar memo must be 1–28 bytes');
  }
  return value;
}

function accountPath({ customer_id, id }) {
  return `/customers/${identifier(customer_id)}/virtual_accounts/${identifier(id)}`;
}

// Unlike sparse activity rows, a VA response must positively confirm every destination field.
// Missing fields allow a read-back, but a conflicting value must never be ignored.
function confirmsAccount(response, expected) {
  if (!response) return false;
  const fee = response.developer_fee_percent;
  if ((response.id != null && response.id !== expected.id) ||
      (response.customer_id != null && response.customer_id !== expected.customer_id) ||
      [response.source?.currency, response.source_deposit_instructions?.currency].some(code => code != null && code !== 'usd') ||
      !correctRoute(response, expected.destination) ||
      (fee != null && (typeof fee !== 'string' || !/^4(?:\.0+)?$/.test(fee)))) {
    throw new Error('Bridge returned unexpected virtual account settings');
  }
  return response.id === expected.id && fee != null &&
    Object.entries(expected.destination).every(([field, value]) => response.destination?.[field] === value);
}

function noOverrides(fields) {
  if (Object.keys(fields).length) throw new TypeError('Unsupported fields; destination is registry-only');
}

export function createBridgeAdapter({
  registry, intents, ledger, stateFile, now = Date.now, fetchImpl = fetch, baseUrl = SANDBOX,
  feeAccount = process.env.FEE_ACCOUNT, apiKey = process.env.BRIDGE_API_KEY,
  webhookPublicKey = process.env.BRIDGE_WEBHOOK_PUBLIC_KEY,
}) {
  assertSandbox(baseUrl);
  if (typeof feeAccount !== 'string' || !feeAccount.trim()) throw new Error('FEE_ACCOUNT required');
  const request = createClient(apiKey, fetchImpl);
  const store = openStore(stateFile, {
    accounts: new Map(), claims: new Map(), transfers: new Map(), deposits: new Map(),
    webhooks: new Set(), events: new Map(), pending: new Map(),
  });

  async function activeWallet(merchant_id) {
    identifier(merchant_id);
    const wallet = await registry.getActiveWallet(merchant_id);
    const address = typeof wallet === 'string' ? wallet : wallet?.address;
    if (typeof address !== 'string' || !address || /\s/.test(address) ||
        (wallet.status != null && wallet.status !== 'ACTIVE') ||
        (wallet.merchant_id != null && wallet.merchant_id !== merchant_id) ||
        address.toUpperCase() === feeAccount.trim().toUpperCase()) {
      throw new Error('Expected an active, non-fee merchant wallet');
    }
    return address;
  }

  async function createKycLink({ merchant_id, full_name, email, type = 'individual', redirect_uri }) {
    const body = { type, email, full_name, redirect_uri };
    const link = await request('POST', '/kyc_links', body, idempotencyKey(merchant_id, 'kyc'));
    const { id, customer_id, kyc_link, tos_link, kyc_status, tos_status } = link;
    return { id, customer_id, kyc_link, tos_link, kyc_status, tos_status, ...simulation };
  }

  async function simulateKycApproval({ customer_id }) {
    const path = `/customers/${identifier(customer_id)}/simulate_kyc_approval`;
    const result = await request('POST', path, undefined, idempotencyKey(customer_id, 'kyc-approval'));
    return { ...result, ...simulation };
  }

  // Serialize issuance and rotations per merchant so a late PUT cannot undo a newer one.
  const updates = new Map();
  async function updateAccount(merchant_id, customer_id, blockchain_memo) {
    const prior = updates.get(merchant_id);
    const task = Promise.resolve(prior).catch(() => {}).then(async () => {
      const { routeConfirmed, ...current } = store.read().accounts.get(merchant_id) ?? {};
      if (!current.id && !customer_id) throw new Error('Unknown virtual account');
      if (current.id && customer_id && current.customer_id !== customer_id) throw new Error('Customer mismatch');
      const address = await activeWallet(merchant_id);
      if (routeConfirmed && current.destination.address === address) return current;

      const destination = {
        payment_rail: 'stellar', currency: 'usdc', address,
        blockchain_memo: current.destination?.blockchain_memo ?? memo(blockchain_memo),
      };
      const settings = { destination, developer_fee_percent: '4.0' };
      let response;
      if (current.id) {
        // An ambiguous PUT leaves the route uncertain until a successful refresh.
        store.update(draft => { draft.accounts.get(merchant_id).routeConfirmed = false; });
        response = await request('PUT', accountPath(current), settings);
      } else {
        response = await request('POST', `/customers/${customer_id}/virtual_accounts`,
          { source: { currency: 'usd' }, ...settings }, idempotencyKey(merchant_id, 'virtual-account'));
      }
      const id = identifier(current.id ?? response?.id);
      const account = { id, merchant_id, customer_id: current.customer_id ?? customer_id, ...settings, ...simulation };
      if (!confirmsAccount(response, account)) {
        const snapshot = await request('GET', accountPath(account));
        if (!confirmsAccount(snapshot, account)) throw new Error('Bridge did not confirm virtual account settings');
      }
      return store.update(draft => {
        for (const other of draft.accounts.values()) {
          if (other.id === id && other.merchant_id !== merchant_id) throw new Error('Virtual account already assigned');
        }
        draft.accounts.set(merchant_id, { ...account, routeConfirmed: true });
        return account;
      });
    });
    updates.set(merchant_id, task);
    try { return await task; } finally {
      if (updates.get(merchant_id) === task) updates.delete(merchant_id);
    }
  }

  async function createVirtualAccount({ merchant_id, customer_id, blockchain_memo = 'BRIDGE', ...extra }) {
    noOverrides(extra);
    return updateAccount(merchant_id, identifier(customer_id), blockchain_memo);
  }

  async function syncVirtualAccount({ merchant_id, ...extra }) {
    noOverrides(extra);
    return updateAccount(merchant_id);
  }

  function watchVirtualAccounts({ intervalMs = 60_000, onError }) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || typeof onError !== 'function') {
      throw new TypeError('Expected a positive interval and an error handler');
    }
    let stopped = false;
    let timer;
    async function refresh() {
      for (const merchant_id of store.read().accounts.keys()) {
        if (stopped) return;
        try { await syncVirtualAccount({ merchant_id }); } catch (error) { onError(error, merchant_id); }
      }
      if (!stopped) timer = setTimeout(refresh, intervalMs).unref();
    }
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }

  async function simulateDeposit({ merchant_id, amount, request_id, ...extra }) {
    noOverrides(extra);
    const body = { currency: 'usd', amount: usd(stroops(amount)) };
    const key = idempotencyKey(request_id, `simulate-deposit:${identifier(merchant_id)}`);
    const account = await syncVirtualAccount({ merchant_id });
    const result = await request('POST', `${accountPath(account)}/simulate_deposit`, body, key);
    return { ...result, ...simulation };
  }

  async function fetchHistory({ merchant_id, deposit_id, starting_after }) {
    const account = store.read().accounts.get(merchant_id);
    if (!account) throw new Error('Unknown virtual account');
    const query = new URLSearchParams();
    if (deposit_id != null) query.set('deposit_id', identifier(deposit_id));
    if (starting_after != null) query.set('starting_after', identifier(starting_after));
    const page = await request('GET', `${accountPath(account)}/history${query.size ? `?${query}` : ''}`);
    return { ...page, ...simulation };
  }

  // The intent ID is the Stellar memo, and that memo is what matches the delivery back to its intent.
  async function createTransfer({ merchant_id, customer_id, intent_id, ...extra }) {
    noOverrides(extra);
    const key = idempotencyKey(intent_id);
    const address = await activeWallet(merchant_id);
    const intent = intents.list().find(item => item.id === intent_id);
    if (!intent || !isOpen(intent, now()) || intent.merchant_id !== merchant_id ||
        intent.merchant_wallet !== address || !validSplit(intent)) throw new Error('Invalid open Bridge intent');
    const body = {
      client_reference_id: intent_id, on_behalf_of: identifier(customer_id),
      amount: usd(intent.amount), developer_fee: usd(intent.fee_amount),
      source: { payment_rail: 'ach_push', currency: 'usd' },
      destination: { payment_rail: 'stellar', currency: 'usdc', to_address: address,
        blockchain_memo: memo(intent_id) },
    };
    // Reserve before POST: even a lost response must not allow a VA claim or a changed retry.
    const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    store.update(draft => {
      const account = draft.accounts.get(merchant_id);
      if (account && account.customer_id !== customer_id) throw new Error('Customer mismatch');
      const claim = draft.claims.get(intent_id);
      if (claim && claim.fingerprint !== fingerprint) throw new Error('Intent already claimed or transfer changed');
      draft.claims.set(intent_id, { ...claim, fingerprint, customer_id });
    });
    const transfer = await request('POST', '/transfers', body, key);
    identifier(transfer.id);
    if ((transfer.on_behalf_of != null && transfer.on_behalf_of !== customer_id) ||
        !correctRoute(transfer, { address, ...body.destination })) throw new Error('Unexpected transfer destination');
    store.update(draft => {
      const claim = draft.claims.get(intent_id);
      if (claim.transfer_id && claim.transfer_id !== transfer.id) throw new Error('Bridge returned a second transfer');
      claim.transfer_id = transfer.id;
    });
    return { ...transfer, ...simulation };
  }

  async function fetchTransfer({ intent_id }) {
    const id = store.read().claims.get(intent_id)?.transfer_id;
    if (!id) throw new Error('Unknown transfer');
    const transfer = await request('GET', `/transfers/${identifier(id)}`);
    if (transfer.id !== id) throw new Error('Bridge returned another transfer');
    return { ...transfer, ...simulation };
  }

  return {
    createKycLink, simulateKycApproval, createVirtualAccount, syncVirtualAccount, watchVirtualAccounts,
    simulateDeposit, fetchHistory, createTransfer, fetchTransfer,
    ...activityProcessor({ store, intents, ledger, feeAccount, webhookPublicKey, now }),
  };
}
