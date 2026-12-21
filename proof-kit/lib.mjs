import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletRegistry } from '@kobotai/wallet-registry';
import { stroops } from '../lib/amounts.mjs';
import '../lib/testnet.mjs';

export const TESTNET = 'TESTNET';
export const SANDBOX = 'BRIDGE-SANDBOX';
const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'proof-kit', 'output');

export function required(name) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing ${name}`);
  return value.trim();
}

export function stateFile(name) {
  const dir = required('SETTLEMENT_STATE_DIR');
  if (!isAbsolute(dir)) throw new Error('Use an absolute state directory');
  const resolved = realpathSync(dir);
  if ((resolved + sep).startsWith(realpathSync(root) + sep)) throw new Error('Keep state outside the repository');
  return join(resolved, `${name}.state`);
}

export function walletRegistry() {
  const denylist = (process.env.WALLET_DENYLIST || '').split(',').map(s => s.trim()).filter(Boolean);
  if (process.env.BUYER_ADDRESS) denylist.push(process.env.BUYER_ADDRESS);
  return createWalletRegistry({ stateFile: stateFile('wallets'), denylist });
}

export function readOrders(name, cases) {
  const rows = JSON.parse(required(name));
  if (!Array.isArray(rows) || !rows.length) throw new Error('Expected a non-empty order array');
  const used = new Set();
  return rows.map(({ order_id, amount, scenario, ...extra }) => {
    if (typeof order_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(order_id) ||
        used.has(order_id.toLowerCase()) || !cases.includes(scenario) || Object.keys(extra).length) {
      throw new Error('Invalid or repeated order');
    }
    used.add(order_id.toLowerCase());
    const value = stroops(amount);
    if (value < 25n) throw new Error('Both payments must be positive');
    return { order_id: order_id.toLowerCase(), amount: value, scenario };
  });
}

function metadata(environment) {
  const operator = required('PROOF_OPERATOR');
  if (!/^[a-z][a-z0-9_.-]{0,31}$/i.test(operator) || /^sk-/i.test(operator)) throw new Error('Use an operator alias');
  const git = (...args) => execFileSync('git', ['--no-pager', '--no-optional-locks', ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  return {
    environment, ...(environment === SANDBOX && { delivery: 'SIMULATED' }),
    utc: new Date().toISOString(), commit: git('rev-parse', 'HEAD'),
    dirty: Boolean(git('status', '--porcelain')), operator,
  };
}

// Only explicit public fields go into a run. Never log exceptions, response
// bodies, signed envelopes, request headers, operator paths or merchant IDs.
export async function runProof(name, environment, work) {
  let report;
  try {
    report = { ...metadata(environment), name, stage: 'inputs', results: [] };
    report.pass = await work(report) === true;
  } catch {
    if (!report) {
      console.error(`[${environment}] ${name}: supply PROOF_OPERATOR and run from a Git checkout`);
      process.exitCode = 1;
      return;
    }
    report.pass = false;
  }
  try {
    const dir = join(output, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filename = `${report.utc.replaceAll(':', '-')}-${randomUUID()}.json`;
    const body = JSON.stringify(report, (key, v) => typeof v === 'bigint' ? String(v) : v, 2);
    writeFileSync(join(dir, filename), body + '\n', { flag: 'wx', mode: 0o600 });
    const label = environment === SANDBOX ? `${environment} SIMULATED` : environment;
    console.log(`[${label}] ${name}: ${report.pass ? 'PASS' : 'FAIL'} (${report.stage}) output/${name}/${filename}`);
    if (!report.pass) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
    console.error(`[${environment}] ${name}: failed to write private output`);
  }
}
