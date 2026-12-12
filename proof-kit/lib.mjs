// Shared helpers for the KobotAI SCF #46 proof kit (Stellar TESTNET only).
import * as S from '@stellar/stellar-sdk';
import fs from 'node:fs';
import path from 'node:path';

export const { Horizon, Keypair, TransactionBuilder, Networks, Operation, Asset, Memo, BASE_FEE } = S;
export const HORIZON = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org';
export const FRIENDBOT = process.env.FRIENDBOT_URL || 'https://friendbot.stellar.org';
export const PASSPHRASE = Networks.TESTNET;
export const server = new Horizon.Server(HORIZON);
export const explorer = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const ENV_LABEL = 'STELLAR TESTNET';

if (!HORIZON.includes('testnet')) {
  console.error('Refusing to run: this kit is for Stellar TESTNET only.');
  process.exit(1);
}

export function outDir(id) {
  const d = path.join('output', id);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function logger(dir, file = 'log.jsonl') {
  const p = path.join(dir, file);
  fs.writeFileSync(p, '');
  return (event, data = {}) => {
    const line = { ts: new Date().toISOString(), env: ENV_LABEL, event, ...data };
    fs.appendFileSync(p, JSON.stringify(line) + '\n');
    console.log(`${line.ts}  ${event}`, Object.keys(data).length ? JSON.stringify(data) : '');
  };
}

// Amounts as integer stroops (7 dp) so comparisons are exact.
export function toStroops(a) {
  const [i, f = ''] = String(a).split('.');
  return BigInt(i) * 10_000_000n + BigInt((f + '0000000').slice(0, 7));
}
export function fromStroops(s) {
  const neg = s < 0n; const v = neg ? -s : s;
  return `${neg ? '-' : ''}${v / 10_000_000n}.${(v % 10_000_000n).toString().padStart(7, '0')}`;
}

export async function fund(kp) {
  const r = await fetch(`${FRIENDBOT}?addr=${encodeURIComponent(kp.publicKey())}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`);
}

export async function submit(source, ops, memo, timeoutSec = 60) {
  const acct = await server.loadAccount(source.publicKey());
  let b = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: PASSPHRASE });
  for (const op of ops) b = b.addOperation(op);
  if (memo) b = b.addMemo(memo);
  const tx = b.setTimeout(timeoutSec).build();
  tx.sign(source);
  const res = await server.submitTransaction(tx);
  return res.hash;
}

// Test asset: by default a self-issued "USDC" on Testnet, labelled as such everywhere.
// Set ASSET_ISSUER (+ BUYER_SECRET holding that asset) to use Circle's Testnet USDC instead.
export async function setupAsset(log) {
  if (process.env.ASSET_ISSUER) {
    return { asset: new Asset(process.env.ASSET_CODE || 'USDC', process.env.ASSET_ISSUER), issuer: null,
             label: `${process.env.ASSET_CODE || 'USDC'} (issuer ${process.env.ASSET_ISSUER})` };
  }
  const issuer = Keypair.random();
  await fund(issuer);
  const asset = new Asset('USDC', issuer.publicKey());
  log('asset_created', { code: 'USDC', issuer: issuer.publicKey(), note: 'TEST-ISSUED on Testnet; stands in for Circle USDC' });
  return { asset, issuer, label: `USDC TEST-ISSUED by ${issuer.publicKey()} (not Circle)` };
}

export async function trustAndFund(kp, asset, issuer, amount) {
  await submit(kp, [Operation.changeTrust({ asset })]);
  if (issuer && amount) await submit(issuer, [Operation.payment({ destination: kp.publicKey(), asset, amount })]);
}

export const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
