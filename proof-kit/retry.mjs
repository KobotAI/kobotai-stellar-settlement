import { readOrders, runProof, SANDBOX, TESTNET } from './lib.mjs';

export async function retryProof(name, scenario) {
  let orders;
  try {
    orders = readOrders(`${name}_ORDERS`, ['direct', 'bridge']);
  } catch {
    console.error(`[TESTNET / BRIDGE-SANDBOX] ${name}: check ${name}_ORDERS`);
    process.exitCode = 1;
    return;
  }
  for (const path of ['direct', 'bridge']) {
    const group = orders.filter(order => order.scenario === path).map(order => ({ ...order, scenario }));
    if (!group.length) continue;
    await runProof(name, path === 'direct' ? TESTNET : SANDBOX, async report => {
      const { services } = await import('./services.mjs');
      if (path === 'direct') {
        const { directPayments } = await import('./direct.mjs');
        return directPayments(services(), group, report);
      }
      const { retryTransfer } = await import('./bridge.mjs');
      return retryTransfer(services(), group, scenario, report);
    });
  }
}
