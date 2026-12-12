// Payment intents: one per order. The memo ties an on-chain payment to the order.
import { randomInt } from 'node:crypto';
export function intentReference(date = new Date(), n = randomInt(0, 10000)) {
  const d = date.toISOString().slice(0, 10).replace(/-/g, '');
  return `PI-${d}-${String(n).padStart(4, '0')}`; // fits Stellar's 28-byte text memo
}
export function createIntent({ orderId, merchantId, amount, asset = 'USDC', path = 'A' }) {
  if (!orderId || !merchantId) throw new Error('orderId and merchantId are required');
  if (!(Number(amount) > 0)) throw new Error('amount must be positive');
  return { reference: intentReference(), orderId, merchantId, amount: String(amount), asset, path, status: 'awaiting_payment' };
}
