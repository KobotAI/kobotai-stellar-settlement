import { randomBytes } from 'node:crypto';
import { Account, BASE_FEE, Keypair, Operation, StrKey, TransactionBuilder } from '@stellar/stellar-base';
import { HORIZON_URL, NETWORK_PASSPHRASE, USDC_ISSUER } from '../../../lib/testnet.mjs';
import { openStore } from '../../../lib/store.mjs';

const DAY = 24 * 60 * 60 * 1000;
const CHALLENGE_SECONDS = 300;
const authName = 'kobotai wallet auth';
const validKey = key => typeof key === 'string' && StrKey.isValidEd25519PublicKey(key);

async function horizonAccount(address) {
  const res = await fetch(`${HORIZON_URL}/accounts/${address}`, {
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`[TESTNET] Horizon account lookup failed (${res.status})`);
  return res.json();
}

function trustline(account, address) {
  return account?.account_id === address && account.balances?.some(line =>
    line.asset_type === 'credit_alphanum4' && line.asset_code === 'USDC' &&
    line.asset_issuer === USDC_ISSUER && line.is_authorized === true) === true;
}

function serviceKey() {
  try { return Keypair.fromSecret(process.env.WALLET_SIGNER_SECRET); }
  catch { throw new Error('[TESTNET] Configure a dedicated WALLET_SIGNER_SECRET'); }
}

function validProof(tx, challenge, signer) {
  const hash = tx.hash();
  const [op] = tx.operations;
  const signedBy = key => tx.signatures.some(signature => key.verify(hash, signature.signature()));
  // Binding the entire transaction body also binds time bounds, fees and any extensions.
  return hash.toString('hex') === challenge.hash && tx.source === signer.publicKey() &&
    tx.sequence === '0' && tx.operations.length === 1 && op.type === 'manageData' &&
    op.source === challenge.wallet.address && op.name === authName &&
    op.value?.toString() === challenge.nonce && tx.signatures.length === 2 &&
    signedBy(signer) && signedBy(Keypair.fromPublicKey(challenge.wallet.address));
}

export function createWalletRegistry({
  signer = serviceKey(), feeAccount = process.env.FEE_ACCOUNT,
  denylist = (process.env.WALLET_DENYLIST || '').split(',').map(x => x.trim()).filter(Boolean),
  loadAccount = horizonAccount, reauthenticate = () => false, now = Date.now, stateFile,
} = {}) {
  if (!validKey(feeAccount) || feeAccount === signer.publicKey() || feeAccount === USDC_ISSUER) {
    throw new Error('[TESTNET] A separate public FEE_ACCOUNT is required');
  }
  if (!Array.isArray(denylist) || !denylist.every(validKey)) throw new Error('Invalid wallet denylist');
  const denied = new Set([feeAccount, signer.publicKey(), USDC_ISSUER, ...denylist]);
  const state = openStore(stateFile, { wallets: new Map(), challenges: new Map() });
  const getWallets = id => state.read().wallets.get(id) ?? [];
  const seconds = () => Math.floor(now() / 1000);

  async function hasTrustline(address) {
    return validKey(address) && trustline(await loadAccount(address), address);
  }

  async function eligible(address) {
    if (denied.has(address)) return false;
    const account = await loadAccount(address);
    if (!trustline(account, address)) return false;
    // One address signature cannot establish control of a multisig or disabled-master account.
    const signers = account.signers?.filter(s => s.weight > 0) ?? [];
    return signers.length === 1 && signers[0].key === address &&
      signers[0].weight >= account.thresholds?.med_threshold;
  }

  async function getActiveWallet(merchantId) {
    const due = getWallets(merchantId).find(w => w.status === 'COOLING_OFF' && Date.parse(w.cooling_off_until) <= now());
    if (due) {
      const ok = await eligible(due.address);
      state.update(({ wallets }) => {
        const rows = wallets.get(merchantId);
        const replacement = rows.find(w => w.status === 'COOLING_OFF' && w.address === due.address &&
          w.cooling_off_until === due.cooling_off_until);
        if (!replacement) return;
        if (ok) for (const w of rows) if (w.status === 'ACTIVE') w.status = 'SUSPENDED';
        replacement.status = ok ? 'ACTIVE' : 'SUSPENDED';
      });
    }
    return getWallets(merchantId).find(w => w.status === 'ACTIVE' && !denied.has(w.address))?.address ?? null;
  }

  async function registerWallet(merchantId, address, credential) {
    if (typeof merchantId !== 'string' || !merchantId.trim() || !validKey(address)) {
      throw new Error('A merchant and Stellar public G-address are required');
    }
    if (denied.has(address)) throw new Error('Wallet address denied');
    const active = await getActiveWallet(merchantId);
    if (active === address) throw new Error('Wallet already active');
    const replacing = getWallets(merchantId).length > 0;
    if (replacing && await reauthenticate(merchantId, address, credential) !== true) {
      throw new Error('Replacement requires re-authentication');
    }
    const start = seconds();
    const nonce = randomBytes(48).toString('base64');
    // TransactionBuilder increments the source sequence: -1 produces a non-submittable 0.
    const tx = new TransactionBuilder(new Account(signer.publicKey(), '-1'), {
      networkPassphrase: NETWORK_PASSPHRASE, fee: BASE_FEE,
      timebounds: { minTime: start, maxTime: start + CHALLENGE_SECONDS },
    }).addOperation(Operation.manageData({ name: authName, source: address, value: nonce })).build();
    tx.sign(signer);
    state.update(({ wallets, challenges }) => {
      const rows = wallets.get(merchantId) ?? [];
      if (rows.some(w => w.status === 'COOLING_OFF') || (!replacing && rows.length)) {
        throw new Error('Wallet replacement already in progress');
      }
      challenges.set(merchantId, {
        hash: tx.hash().toString('hex'), nonce,
        wallet: { merchant_id: merchantId, address, status: 'REGISTERED', verified_at: null, cooling_off_until: null },
      });
    });
    return tx.toXDR();
  }

  async function verifyWallet(merchantId, signedChallengeXdr) {
    const challenge = state.read().challenges.get(merchantId);
    if (challenge?.wallet.status !== 'REGISTERED') throw new Error('Unknown or used challenge');
    let tx;
    try { tx = TransactionBuilder.fromXDR(signedChallengeXdr, NETWORK_PASSPHRASE); }
    catch { throw new Error('Invalid challenge envelope'); }
    if (!validProof(tx, challenge, signer)) throw new Error('Invalid challenge or signature');
    const expired = () => seconds() < Number(tx.timeBounds.minTime) || seconds() >= Number(tx.timeBounds.maxTime);
    if (expired()) throw new Error('Expired challenge');
    // Claim the nonce before the first await. A failed lookup needs a fresh proof.
    state.update(({ challenges }) => { challenges.get(merchantId).wallet.status = 'VERIFIED'; });
    if (!await eligible(challenge.wallet.address)) {
      throw new Error('[TESTNET] A single-signer account with an authorized USDC trustline is required');
    }
    return state.update(({ wallets, challenges }) => {
      const current = challenges.get(merchantId);
      if (current?.hash !== challenge.hash || expired()) throw new Error('Superseded or expired challenge');
      const wallet = current.wallet;
      const rows = wallets.get(merchantId) ?? [];
      const time = now();
      wallet.verified_at = new Date(time).toISOString();
      wallet.status = rows.length ? 'COOLING_OFF' : 'ACTIVE';
      if (rows.length) wallet.cooling_off_until = new Date(time + DAY).toISOString();
      wallets.set(merchantId, [...rows, wallet]);
      challenges.delete(merchantId);
      return wallet;
    });
  }

  function suspendWallet(merchantId) {
    state.update(({ wallets, challenges }) => {
      challenges.delete(merchantId);
      for (const wallet of wallets.get(merchantId) ?? []) wallet.status = 'SUSPENDED';
    });
  }

  async function listActiveWallets() {
    const addresses = await Promise.all([...state.read().wallets.keys()].map(getActiveWallet));
    return [...new Set(addresses.filter(Boolean))];
  }

  return { registerWallet, verifyWallet, hasTrustline, getActiveWallet, listActiveWallets, getWallets, suspendWallet };
}
