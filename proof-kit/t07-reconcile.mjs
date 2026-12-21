import { runProof } from './lib.mjs';

await runProof('T07', 'TESTNET / BRIDGE-SANDBOX (SIMULATED)', async report => {
  report.stage = 'all intents and all journal references';
  const { reconciliation, services } = await import('./services.mjs');
  const { rows, pass, ...summary } = reconciliation(services());
  Object.assign(report, summary, { results: rows });
  return pass;
});
