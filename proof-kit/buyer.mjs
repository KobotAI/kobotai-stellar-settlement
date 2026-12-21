
import { Account, Asset, BASE_FEE, Operation, StrKey, TransactionBuilder } from '@stellar/stellar-base';
import { FRIENDBOT_URL, HORIZON_URL, NETWORK_PASSPHRASE, USDC_ISSUER } from '../lib/testnet.mjs';
import { fromStroops, toStroops } from '../lib/amounts.mjs';

const TRUST_LIMIT = '1000';
const TIMEOUT_SECONDS = 300;
const MAX_INT64 = (1n << 63n) - 1n;

function funds(entry) {
  const total = toStroops(entry.balance);
  const selling = toStroops(entry.selling_liabilities ?? '0');
  if (selling > total) throw new Error('Invalid selling liabilities');
  return { total, net: total - selling };
}

function readAccount(account, address) {
  if (account?.account_id !== address || !Array.isArray(account.balances) ||
      typeof account.sequence !== 'string' || !/^\d{1,19}$/.test(account.sequence) ||
      BigInt(account.sequence) >= MAX_INT64) {
    throw new Error('Invalid Horizon account');
  }
  const native = account.balances.find(b => b.asset_type === 'native');
  const line = account.balances.find(b => b.asset_type === 'credit_alphanum4' &&
    b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER);
  return {
    sequence: account.sequence,
    xlm: funds(native),
    usdc: line && { ...funds(line), authorized: line.is_authorized === true },
  };
}

function unsignedTrust(address, sequence) {
  const tx = new TransactionBuilder(new Account(address, sequence), {
    fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE,
  }).addOperation(Operation.changeTrust({
    asset: new Asset('USDC', USDC_ISSUER), limit: TRUST_LIMIT,
  })).setTimeout(TIMEOUT_SECONDS).build();
  const xdr = tx.toXDR();
  // XDR alone does not identify the network. SEP-7 defaults to public without this parameter.
  const sep7 = `web+stellar:tx?xdr=${encodeURIComponent(xdr)}&network_passphrase=${encodeURIComponent(NETWORK_PASSPHRASE)}`;
  return { xdr, sep7 };
}

export async function setupBuyer({ address, fetchImpl = fetch, log = console.log } = {}) {
  const say = message => log(`[TESTNET] ${message}`);
  const fail = message => {
    say(`Error: ${message}`);
    return 1;
  };
  const pending = message => {
    say(message);
    say('After confirmation, recheck with: npm run buyer --workspace proof-kit');
    return 2;
  };

  if (typeof address !== 'string' || !StrKey.isValidEd25519PublicKey(address) || address === USDC_ISSUER) {
    return fail('Set BUYER_ADDRESS to your public G-address from Freighter or xBull, never a secret or the issuer.');
  }

  let response;
  try {
    response = await fetchImpl(new URL(`/accounts/${address}`, HORIZON_URL).href, {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return fail('Could not reach Horizon. No balance verified; retry the check.');
  }
  if (response.status === 404) {
    const friendbot = new URL(FRIENDBOT_URL);
    friendbot.searchParams.set('addr', address);
    return pending(`Account not found. Confirm your Testnet address, then open Friendbot once to request test XLM: ${friendbot}`);
  }
  if (response.status !== 200) return fail(`Horizon returned HTTP ${response.status}. No balance verified.`);

  let account;
  try {
    account = readAccount(await response.json(), address);
  } catch {
    return fail('Invalid or mismatched Horizon account data. No balance verified.');
  }
  const { xlm, usdc, sequence } = account;
  say(`Buyer: ${address} | XLM balance: ${fromStroops(xlm.total)}`);
  say(`Circle USDC issuer: ${USDC_ISSUER}`);
  if (usdc) {
    say(`USDC balance: ${fromStroops(usdc.total)} | less selling liabilities: ${fromStroops(usdc.net)} | authorized: ${usdc.authorized}`);
    if (!usdc.authorized) return pending('Issuer authorization not confirmed. Check the existing trustline; do not add another.');
  }
  if (xlm.net < BigInt(BASE_FEE)) return pending('Insufficient XLM for the base fee. Add test XLM for fees and reserves.');

  if (!usdc) {
    const { xdr, sep7 } = unsignedTrust(address, sequence);
    say(`Missing trustline. Review one changeTrust: limit ${TRUST_LIMIT} USDC, fee ${BASE_FEE} stroops, expires in ${TIMEOUT_SECONDS}s.`);
    say(`Unsigned XDR: ${xdr}`);
    say(`SEP-7: ${sep7}`);
    return pending('Use one signing route with Freighter or xBull on Stellar Testnet. Review, sign and submit externally.');
  }
  if (usdc.total === 0n) {
    return pending(`Request USDC at https://faucet.circle.com/ — choose Stellar Testnet and paste ${address}.`);
  }
  if (usdc.net === 0n) return pending('All USDC is committed to sell offers. Review them in your wallet.');

  say('Verified a positive, authorized Circle USDC balance after selling liabilities. Check XLM reserves before paying.');
  return 0;
}
