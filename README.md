# KobotAI Stellar Settlement

Open-source (Apache-2.0) components that let informal merchants be paid in US dollars and USDC, settled on Stellar. Funded by the Stellar Community Fund, SCF #46 (Integration Track).

> Status: Tranche #1 — Stellar **Testnet** and Bridge **sandbox** only. Nothing here touches Mainnet or real funds yet.

## What it does

Buyers pay a KobotAI merchant in one of two ways:

- **Direct USDC on Stellar** (Path A): the buyer pays USDC to KobotAI's settlement account with the order's memo.
- **US dollars through Bridge** (Path B): the buyer pays into the merchant's Bridge USD virtual account; Bridge delivers USDC on Stellar (`payment_rail: "stellar"`, with a `blockchain_memo`).

Each payment is matched to an order, credited to the merchant's USDC sub-ledger, and the merchant withdraws on-chain to a wallet they control.

## Packages

| Package | Tranche #1 deliverable | Responsibility |
| --- | --- | --- |
| `packages/payment-intents` | 1.1 | Creates payment intents with memo instructions and Bridge references |
| `packages/horizon-detector` | 1.2 | Watches Horizon, attributes payments to intents by memo (funded / underpaid / overpaid / manual review) |
| `packages/bridge-adapter` | 1.3 | Bridge customers, USD virtual accounts, Stellar-destination transfers, signed webhooks, idempotency keys |
| `packages/withdrawals` | 1.4 | Merchant USDC sub-ledger withdrawals with allowlisting, cooling-off, limits, kill switch |
| `packages/ledger` | 1.5 | Double-entry ledger; trial balance must equal zero |
| `proof-kit/` | 1.6 | Scripts that generate the T01–T04 evidence on Testnet / sandbox |

## Getting started

```bash
npm install
npm test
```

Node 20+. Every package uses `node:test`; CI runs on each push (`.github/workflows/ci.yml`).

## Safety rules

- Testnet and sandbox only until Tranche #2. Scripts refuse Mainnet Horizon URLs and non-sandbox Bridge URLs.
- Secrets come from environment variables, never from files in this repository.
- Settlement-account keys are 2-of-3 multisig and never stored in code, CI or logs.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party dependencies are listed in `docs/licence-inventory.md`.
