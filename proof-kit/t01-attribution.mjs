import { readOrders, runProof, TESTNET } from './lib.mjs';

await runProof('T01', TESTNET, async report => {
  const orders = readOrders('T01_ORDERS', ['exact', 'under', 'over', 'no_memo']);
  const { services } = await import('./services.mjs');
  const { directPayments } = await import('./direct.mjs');
  return directPayments(services(), orders, report);
});
