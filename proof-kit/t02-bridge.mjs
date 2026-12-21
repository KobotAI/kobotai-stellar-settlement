import { readOrders, runProof, SANDBOX } from './lib.mjs';

await runProof('T02', SANDBOX, async report => {
  const orders = readOrders('T02_ORDERS', ['bridge']);
  if (new Set(orders.map(order => order.amount)).size !== orders.length) return false;
  const { services } = await import('./services.mjs');
  const { virtualAccountPayments } = await import('./bridge.mjs');
  return virtualAccountPayments(services(), orders, report);
});
