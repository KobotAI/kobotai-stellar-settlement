// The only network settings this repository supports. Overrides exist so a wrong
// environment fails loudly; they can never select another network.
const allowed = {
  HORIZON_URL: 'https://horizon-testnet.stellar.org',
  FRIENDBOT_URL: 'https://friendbot.stellar.org',
  BRIDGE_BASE_URL: 'https://api.sandbox.bridge.xyz/v0',
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  ASSET_ISSUER: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
};

// Exact matches only: a prefix, alias, credential or trailing path is another endpoint.
// The rejected value is never echoed, so a mistyped secret cannot reach a log.
export function assertTestEnvironment(env = process.env) {
  for (const [name, value] of Object.entries(allowed)) {
    if (env[name] != null && env[name] !== '' && env[name] !== value) {
      throw new Error(`[TESTNET] Refusing unsupported ${name}`);
    }
  }
}

assertTestEnvironment();

export const HORIZON_URL = allowed.HORIZON_URL;
export const FRIENDBOT_URL = allowed.FRIENDBOT_URL;
export const NETWORK_PASSPHRASE = allowed.NETWORK_PASSPHRASE;
export const USDC_ISSUER = allowed.ASSET_ISSUER;

// Bridge has no Testnet of its own: its sandbox is the only allowed environment.
export const BRIDGE_BASE_URL = allowed.BRIDGE_BASE_URL;
