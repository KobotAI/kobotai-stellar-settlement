// Bridge adapter (sandbox in Tranche #1). Builds the transfer body with a Stellar destination.
export const SANDBOX = 'https://api.sandbox.bridge.xyz/v0';
export function assertSandbox(baseUrl) { if (!String(baseUrl).includes('sandbox')) throw new Error('Tranche #1 uses the Bridge SANDBOX only'); }
export function stellarTransferBody({ amount, onBehalfOf, address, memo }) {
  if (Buffer.byteLength(memo) > 28) throw new Error('memo longer than 28 bytes');
  return {
    amount: String(amount), on_behalf_of: onBehalfOf,
    source: { payment_rail: 'ach', currency: 'usd' },
    destination: { payment_rail: 'stellar', currency: 'usdc', to_address: address, blockchain_memo: memo },
  };
}
// Idempotency: the same intent always uses the same key, so a retry can never create a second transfer.
export const idempotencyKey = (intentRef) => `${intentRef}-transfer`;
