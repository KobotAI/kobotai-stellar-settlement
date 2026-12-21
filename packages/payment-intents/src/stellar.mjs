import { Account, Asset, BASE_FEE, Keypair, Memo, Operation, Transaction, TransactionBuilder } from '@stellar/stellar-base';
import { fromStroops } from '../../../lib/amounts.mjs';
import { HORIZON_URL, NETWORK_PASSPHRASE } from '../../../lib/testnet.mjs';

export const maxTime = intent => Math.floor(Date.parse(intent.expires_at) / 1000);

export function buildPayment(intent, feeAccount, account) {
  if (account?.account_id !== intent.buyer_address || typeof account.sequence !== 'string' ||
      !/^\d{1,19}$/.test(account.sequence) || BigInt(account.sequence) >= 9223372036854775807n) {
    throw new Error('Invalid TESTNET buyer account or sequence');
  }
  const source = new Account(intent.buyer_address, account.sequence);
  const asset = new Asset(intent.asset, intent.asset_issuer);
  const payment = (destination, value) => Operation.payment({ destination, asset, amount: fromStroops(value) });
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .setTimebounds(0, maxTime(intent))
    .addMemo(Memo.text(intent.id))
    .addOperation(payment(intent.merchant_wallet, intent.merchant_amount))
    .addOperation(payment(feeAccount, intent.fee_amount))
    .build();
  const xdr = tx.toXDR();
  return {
    xdr,
    tx_hash: tx.hash().toString('hex'),
    sep7: `web+stellar:tx?xdr=${encodeURIComponent(xdr)}&network_passphrase=${encodeURIComponent(NETWORK_PASSPHRASE)}`,
  };
}

export function validateSigned(intent, signedXdr) {
  if (typeof signedXdr !== 'string') throw new TypeError('Expected signed XDR');
  let tx;
  try {
    tx = new Transaction(signedXdr, NETWORK_PASSPHRASE);
  } catch {
    throw new Error('Invalid signed transaction XDR');
  }
  const hash = tx.hash();
  if (tx.toXDR() !== signedXdr || hash.toString('hex') !== intent.tx_hash) {
    throw new Error('Signed transaction body does not match this intent');
  }
  const buyer = Keypair.fromPublicKey(intent.buyer_address);
  const signed = tx.signatures.some(sig => sig.hint().equals(buyer.signatureHint()) &&
    sig.signature().length === 64 && buyer.verify(hash, sig.signature()));
  if (!signed) throw new Error('Missing or invalid buyer signature for TESTNET');
}

function horizon(path, options) {
  return fetch(`${HORIZON_URL}${path}`, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) });
}

function json(response) {
  if (!response.ok) throw new Error(`TESTNET Horizon HTTP ${response.status}`);
  return response.json();
}

export async function loadAccount(address) {
  return json(await horizon(`/accounts/${address}`));
}

export async function submit(signedXdr, hash) {
  const response = await horizon('/transactions', { method: 'POST', body: new URLSearchParams({ tx: signedXdr }) });
  if (response.status === 400) {
    const problem = await response.json();
    if (problem.extras?.result_codes?.transaction) return { hash, successful: false };
  }
  return json(response);
}

export async function lookup(hash) {
  const response = await horizon(`/transactions/${hash}`);
  return response.status === 404 ? null : json(response);
}
