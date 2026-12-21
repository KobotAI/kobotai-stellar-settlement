import { createPaymentIntents } from '@kobotai/payment-intents';
import { createHorizonDetector } from '@kobotai/horizon-detector';
import { Ledger } from '@kobotai/ledger';
import { createBridgeAdapter } from '@kobotai/bridge-adapter';
import { required, stateFile, walletRegistry } from './lib.mjs';

export function services() {
  const merchant_id = required('MERCHANT_ID');
  const registry = walletRegistry();
  const intents = createPaymentIntents({ registry, stateFile: stateFile('intents') });
  const ledger = new Ledger({ stateFile: stateFile('ledger') });
  const detector = createHorizonDetector({ registry, intents, ledger, stateFile: stateFile('horizon') });
  function bridge(fetchImpl) {
    return createBridgeAdapter({ registry, intents, ledger, fetchImpl, stateFile: stateFile('bridge') });
  }
  function issue(order, buyer_address) {
    const { order_id, amount } = order;
    const previous = intents.list().find(row => row.order_id === order_id);
    const path = buyer_address ? 'A_DIRECT' : 'B_BRIDGE';
    const ttl = buyer_address ? 120_000 : 3_600_000;
    const expires_at = previous?.expires_at ?? new Date(Date.now() + ttl).toISOString();
    return intents.createIntent({ order_id, amount, merchant_id, path, buyer_address, expires_at });
  }
  return { registry, merchant_id, intents, issue, ledger, detector, bridge };
}

export function reconciliation(ctx) {
  const bridge = ctx.bridge();
  const journal = ctx.ledger.reconcile(ctx.intents.list());
  const observations = [...ctx.detector.observations(), ...bridge.listEvents()];
  const review = observations.filter(e => e.status === 'MANUAL_REVIEW').length;
  const pending = bridge.pendingCount();
  return { ...journal, review, pending, pass: journal.pass && !review && !pending };
}
