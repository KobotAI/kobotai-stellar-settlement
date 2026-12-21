const DEFAULT_HORIZON_URL = 'https://horizon-testnet.stellar.org';

function testnetHorizon(value = DEFAULT_HORIZON_URL) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'horizon-testnet.stellar.org' ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('[TESTNET] Only the Stellar Testnet Horizon endpoint is allowed');
  }
  return url.origin;
}

export const HORIZON_URL = testnetHorizon(process.env.HORIZON_URL);
export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
export const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

// Bridge has no Testnet of its own: its sandbox is the only allowed environment.
export const BRIDGE_BASE_URL = 'https://api.sandbox.bridge.xyz/v0';
