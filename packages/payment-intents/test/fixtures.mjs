import { randomUUID } from 'node:crypto';
import { beforeEach } from 'node:test';
import { Keypair, Transaction } from '@stellar/stellar-base';
import { NETWORK_PASSPHRASE } from '../../../lib/testnet.mjs';
import { createPaymentIntents } from '../src/index.mjs';

beforeEach(t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request in offline test'); });
});

export const address = () => Keypair.random().publicKey();

export function fixture(overrides = {}) {
  const buyer = Keypair.random();
  const merchant = address();
  let time = Date.UTC(2030, 0, 2, 12, 0, 0, 250);
  const config = {
    registry: { getActiveWallet: async () => merchant },
    feeAccount: address(),
    now: () => time,
    loadAccount: async account_id => ({ account_id, sequence: '9007199254740993' }),
    ...overrides,
  };
  const order = {
    order_id: randomUUID(), merchant_id: 'merchant', path: 'A_DIRECT', amount: 10_000_024n,
    expires_at: new Date(time + 60_000).toISOString(), buyer_address: buyer.publicKey(),
  };
  const wait = async ms => { time += ms; };
  return { service: createPaymentIntents(config), config, order, buyer, merchant, wait };
}

export function bridge({ buyer_address, ...order }) {
  return { ...order, path: 'B_BRIDGE' };
}

export function sign(xdr, buyer, passphrase = NETWORK_PASSPHRASE) {
  const tx = new Transaction(xdr, passphrase);
  tx.sign(buyer);
  return tx.toXDR();
}
