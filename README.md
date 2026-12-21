# KobotAI Stellar Settlement

Open-source (Apache-2.0) components that let informal merchants be paid in US dollars and USDC, settled on Stellar. Funded by the Stellar Community Fund, SCF #46 (Integration Track).

> Status: Stellar **Testnet** and Bridge **sandbox** only. Nothing here touches Mainnet or real funds.

## What it does

Buyers pay a KobotAI merchant in one of two ways:

- **Direct USDC on Stellar** (Path A): the buyer signs one transaction with two payments, 96% to the merchant's own wallet and a 4% commission to KobotAI's fee account, with the payment intent as the memo.
- **US dollars through Bridge** (Path B): the buyer pays into the merchant's Bridge USD virtual account; Bridge delivers USDC on Stellar (`payment_rail: "stellar"`, with a `blockchain_memo`) to the merchant's wallet and withholds the 4% as a developer fee.

Merchants hold their own self-custodial wallets. KobotAI never holds merchant funds: there is no pooled settlement account, no merchant balance and no withdrawal step. Each payment is matched to an order and recorded in a double-entry journal of receipts.

## Packages

| Package | Responsibility |
| --- | --- |
| `packages/payment-intents` | Creates payment intents and, for direct payments, the unsigned two-payment transaction the buyer signs |
| `packages/horizon-detector` | Watches Horizon and attributes payments to intents by memo (settled / underpaid / overpaid / manual review) |
| `packages/bridge-adapter` | Bridge sandbox customers, USD virtual accounts, Stellar-destination transfers, signed webhooks, idempotency keys |
| `packages/ledger` | Double-entry journal and reconciliation; the trial balance must equal zero |
| `packages/wallet-registry` | Proves wallet control, checks Circle USDC trustlines and manages verified destinations |
| `lib/` | Shared amounts (integer stroops), the state store, and the pinned Testnet and sandbox endpoints |
| `proof-kit/` | Scripts that generate the T01–T04 evidence on Testnet / sandbox |

The packages above accept a `registry` object with `getActiveWallet(merchant_id)`; wallet registration is implemented by `packages/wallet-registry`.

## Getting started

```bash
npm install
npm test
```

Node 20+. Every package uses `node:test`; CI runs on Node 20 and 22 for each push and pull request (`.github/workflows/ci.yml`). Copy `.env.example` to `.env` for local runs.

## Safety rules

- Testnet and sandbox only. The code pins the Testnet Horizon host, network passphrase and USDC issuer, and the Bridge sandbox URL, and rejects Bridge keys that do not start with `sk-test`.
- Secrets come from environment variables, never from files in this repository.
- The services need no signing keys: buyers sign their own payments, and merchants control their own wallets.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party dependencies are listed in `docs/licence-inventory.md`.
