import { readOrders, runProof, SANDBOX } from './lib.mjs';

await runProof('T02-memo', SANDBOX, async report => {
  const orders = readOrders('T02_MEMO_ORDERS', ['transfer']);
  const { services } = await import('./services.mjs');
  const { memoDeliveries } = await import('./bridge.mjs');
  return memoDeliveries(services(), orders, report);
});
