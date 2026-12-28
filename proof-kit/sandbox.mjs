// Guided Bridge sandbox run. Settings live in one private file outside the repository.
// node proof-kit/sandbox.mjs <init|customer|capture|webhook|wallet|memo|t02|t03|t04|t07>
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Keypair } from '@stellar/stellar-base';
import { createClient } from '../packages/bridge-adapter/src/client.mjs';

const kit = fileURLToPath(new URL('.', import.meta.url));
const folder = process.env.KOBOT_BRIDGE_DIR || join(homedir(), 'kobot-bridge');
const settings = join(folder, 'settings.env');
const scripts = { memo: ['t02-memo.mjs', 'T02-memo'], t02: ['t02-bridge.mjs', 'T02'], t03: ['t03-idempotency.mjs', 'T03'],
  t04: ['t04-timeout.mjs', 'T04'], t07: ['t07-reconcile.mjs', 'T07'] };
const PORT = 8787;

const orders = (scenario, ...dollars) => `'${JSON.stringify(dollars.map(usd => (
  { order_id: randomUUID(), amount: String(BigInt(usd) * 10_000_000n), scenario })))}'`;

export function save(text, name, value) {
  if (/[\r\n']/.test(value)) throw new Error(`Invalid ${name}`);
  const line = new RegExp(`^${name}=.*$`, 'm');
  if (!line.test(text)) throw new Error(`${name} is missing from settings.env`);
  return text.replace(line, () => `${name}=${value}`);
}
const store = (name, value) => writeFileSync(settings, save(readFileSync(settings, 'utf8'), name, value), { mode: 0o600 });

function init() {
  if (existsSync(settings)) throw new Error(`Already set up. Open this file: ${settings}`);
  const state = join(folder, 'state');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  // Five equal memo orders show that the memo, not the amount, tells them apart. The other amounts are all different.
  writeFileSync(settings, `# Private. Never share this file or a picture of it.

# 1. Fill in these three. Paste each value straight after the = sign, with no spaces.
BRIDGE_API_KEY=
MERCHANT_ADDRESS=
FEE_ACCOUNT=

# 2. Leave everything below as it is. The commands fill in the blanks.
BRIDGE_CUSTOMER_ID=
BRIDGE_WEBHOOK_PUBLIC_KEY=
BRIDGE_WEBHOOK_CAPTURE='${join(folder, 'webhook.json')}'
PROOF_OPERATOR=kobot-t1
MERCHANT_ID=test-merchant-1
SETTLEMENT_STATE_DIR='${state}'
WALLET_SIGNER_SECRET=${Keypair.random().secret()}
WALLET_DENYLIST=
T02_MEMO_ORDERS=${orders('transfer', 25, 25, 25, 25, 25)}
T02_ORDERS=${orders('bridge', 30, 50, 75, 100, 125)}
T03_ORDERS=${orders('bridge', 40)}
T04_ORDERS=${orders('bridge', 60)}
`, { flag: 'wx', mode: 0o600 });
  console.log(`Created your settings file. Open it and fill in the three blanks at the top:\n${settings}`);
}

function load(...names) {
  if (!existsSync(settings)) throw new Error('Run this first: node proof-kit/sandbox.mjs init');
  process.loadEnvFile(settings);
  for (const name of names) if (!process.env[name]?.trim()) throw new Error(`${name} is still blank in ${settings}`);
}

async function customer(request) {
  const { data } = await request('GET', '/customers?limit=100');
  const active = data.filter(row => row.status === 'active');
  if (!active.length) throw new Error(`No active sandbox customer found (${data.length} in total)`);
  store('BRIDGE_CUSTOMER_ID', active[0].id);
  console.log(`Saved the active sandbox customer ending ${active[0].id.slice(-8)}.`);
}

export async function webhook(request, url, keep = store) {
  if (!/^https:\/\/[\w.-]+(?::\d+)?\/?$/.test(url ?? '')) throw new Error('Add the https address that cloudflared printed');
  const event_categories = ['virtual_account.activity', 'transfer'];
  const { id } = await request('POST', '/webhooks', { url, event_epoch: 'webhook_creation', event_categories }, randomUUID());
  if (!id) throw new Error('Bridge did not return a webhook');
  const { status, public_key } = await request('PUT', `/webhooks/${encodeURIComponent(id)}`, { url, status: 'active', event_categories });
  if (status !== 'active' || !/BEGIN PUBLIC KEY/.test(public_key ?? '')) throw new Error('Bridge did not activate the webhook');
  keep('BRIDGE_WEBHOOK_PUBLIC_KEY', public_key.trim().replaceAll('\r', '').replaceAll('\n', '\\n'));
  console.log('Webhook is active, and its public key is saved.');
}

// Keeps the exact bytes Bridge signed. The proof verifies them; this receiver trusts nothing.
export function receiver(file, log = console.log) {
  return createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > 1_000_000) req.destroy(); else chunks.push(chunk); });
    req.on('end', () => {
      res.end('ok');
      const signature = req.headers['x-webhook-signature'];
      const body = Buffer.concat(chunks).toString('utf8');
      let event;
      try { event = JSON.parse(body); } catch { return; }
      if (req.method !== 'POST' || typeof signature !== 'string') return;
      if (event?.event_category !== 'virtual_account.activity') return log('Received another event. Nothing to do.');
      writeFileSync(file, JSON.stringify({ headers: { 'X-Webhook-Signature': signature }, body }), { mode: 0o600 });
      log('Saved a virtual account event.');
    });
  });
}

function script(name, env = {}) {
  return spawnSync(process.execPath, [join(kit, name)], { stdio: 'inherit', env: { ...process.env, ...env } }).status ?? 1;
}

async function wallet() {
  const status = script('verify-wallets.mjs', { SIGNED_CHALLENGE_XDR: '' });
  if (status) return status;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const signed = (await prompt.question('\nPaste the Signed transaction XDR here, then press Enter: ')).trim();
  prompt.close();
  return script('verify-wallets.mjs', { SIGNED_CHALLENGE_XDR: signed });
}

const short = id => id ? `…${id.slice(-8)}` : '-';
const usd = value => value == null ? '-' : (Number(value) / 1e7).toFixed(2);
export function summary(report) {
  return report.results.map(row => {
    const last = row.activity?.at(-1);
    if (row.activity) {
      return { order: row.intent_id, stages: row.activity.map(a => a.type).join(' > '), paid: usd(last?.amount),
        merchant: usd(last?.merchant_amount), fee: usd(last?.fee_amount), pass: row.pass };
    }
    if (row.matched_by !== undefined) {
      return { order: row.intent_id, memo: row.transfer?.destination?.blockchain_memo ?? '-', matched_by: row.matched_by ?? '-',
        state: row.transfer?.state ?? '-', seen: row.states_observed?.join(' > ') || '-', transfer: short(row.transfer?.id), pass: row.pass };
    }
    if (row.attempts !== undefined) {
      return { order: row.intent_id, attempts: row.attempts, lost_response: row.response_loss_injected,
        same_key: row.same_key, transfer: short(row.transfer?.id), pass: row.pass };
    }
    return { order: row.intent_id, path: row.path, merchant: usd(row.merchant_amount), fee: usd(row.fee_amount), status: row.status, pass: row.pass };
  });
}

function prove(name) {
  const [file, label] = scripts[name];
  const dir = join(kit, 'output', label);
  const list = () => existsSync(dir) ? readdirSync(dir) : [];
  const before = new Set(list());
  const status = script(file);
  const added = list().find(entry => !before.has(entry));
  if (added) {
    const report = JSON.parse(readFileSync(join(dir, added), 'utf8'));
    if (report.results.length) console.table(summary(report));
    const { webhook: hook, trial_balance, orphans, review, pending } = report;
    if (name === 't02') console.log(`Webhook signature, repeat and tamper checks: ${hook ?? 'NOT_RUN'}`);
    if (name === 't07') console.log(`Trial balance: ${trial_balance} | orphans: ${orphans} | review: ${review} | pending: ${pending}`);
    console.log(`${label}: ${report.pass ? 'PASS' : 'FAIL'} | ${report.environment} | ${report.utc} | commit ${report.commit.slice(0, 7)}`);
  }
  return status;
}

async function main([command, value]) {
  if (command === 'init') return init();
  if (command === 'capture') {
    load();
    receiver(process.env.BRIDGE_WEBHOOK_CAPTURE).listen(PORT, '127.0.0.1', () => console.log(`Listening on port ${PORT}. Leave this window open.`));
    return;
  }
  if (command === 'customer' || command === 'webhook') {
    load('BRIDGE_API_KEY');
    const request = createClient(process.env.BRIDGE_API_KEY.trim(), fetch);
    return command === 'customer' ? customer(request) : webhook(request, value);
  }
  if (command === 'wallet') {
    load('MERCHANT_ADDRESS', 'FEE_ACCOUNT');
    process.exitCode = await wallet();
    return;
  }
  if (!Object.hasOwn(scripts, command ?? '')) throw new Error('Use one of: init, customer, capture, webhook, wallet, memo, t02, t03, t04, t07');
  load('BRIDGE_API_KEY', 'FEE_ACCOUNT', 'BRIDGE_CUSTOMER_ID');
  process.exitCode = prove(command);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); } catch (error) {
    console.error(`Stopped: ${error.message}`);
    process.exitCode = 1;
  }
}
