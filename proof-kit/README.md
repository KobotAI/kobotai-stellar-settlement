# Local Testnet and sandbox checks

Install from the repository root (`npm install`, Node 20+). Run `npm run <script> --workspace proof-kit` or use `./proof-kit/run-proofs.ps1 -Proof t01` in PowerShell. Without arguments, PowerShell runs `t01`, `t02`, `t03`, `t04`, `t07` in sequence and stops on a nonzero exit. **These commands contact Stellar TESTNET or BRIDGE-SANDBOX.** Only `npm test` is offline.

## Guided Bridge run

`node proof-kit/sandbox.mjs init` creates one private settings file in `kobot-bridge` in your home folder, outside the repository, with generated order IDs and a wallet challenge key. Fill in the three blanks at its top. Then run `customer`, `capture` (leave it open), `webhook <https address>`, `wallet`, `memo`, `t02`, `t07`, `t03` and `t04` with the same command. Run `t07` before `t03` and `t04`, because those leave transfers open on purpose. Each proof prints a short table without wallet addresses or keys. Needs Node 20.12 or later. `webhook` adds a new sandbox endpoint and changes no existing one.

## Prepare the accounts

1. Supply process variables securely. `.env.example` lists names only; scripts don't read credentials from files in this repository. Set `PROOF_OPERATOR` to a short non-personal operator alias and `SETTLEMENT_STATE_DIR` to an existing private absolute directory outside the repository. Run one process at a time. Keep this directory across retries. Don't share it or reuse it across unrelated installations.
2. Set `FEE_ACCOUNT` to the separate 2-of-3 Testnet G-address with an authorized Circle USDC trustline. No fee signer is needed. Use a separate Testnet `WALLET_SIGNER_SECRET` for ownership challenges. Populate `WALLET_DENYLIST` with comma-separated internal addresses. The registry rejects multisig merchant wallets.
3. Use `buyer` to check a public `BUYER_ADDRESS` and set up the [buyer trustline](../docs/buyer-testnet.md). Only direct payment runs also require the corresponding dedicated Testnet `BUYER_SECRET`. Use a different wallet for the merchant.
4. For first registration, set `MERCHANT_ID` and `MERCHANT_ADDRESS` and run `wallets` without `SIGNED_CHALLENGE_XDR`. Have the owner add their Testnet signature in their wallet **without submitting the transaction**. Run `wallets` again with the returned `SIGNED_CHALLENGE_XDR` within five minutes, then unset it. The tool never accepts a merchant secret. For replacements use the [authenticated registry API](../packages/wallet-registry/README.md).

## Run payments

For each command, set the named variable to a JSON array of objects. Each object has exactly three fields: `order_id` (actual UUID string), `amount` (positive digit **string in stroops**, 10,000,000 per USDC), and `scenario` (see table). Use unique order IDs for distinct operations. Run one merchant at a time. Do not change an order to retry a submission or reset the state directory after an ambiguous response.

| Command | Input | Scenarios and effect |
| --- | --- | --- |
| `t01` | `T01_ORDERS` | `exact` sends the original split. `under` or `over` changes only the merchant leg by one stroop. `no_memo` deliberately omits the memo. Every case submits a Testnet payment and checks Horizon. |
| `t02` | `T02_ORDERS` | `bridge` uses a USD virtual account, simulates deposits, reads history through `payment_processed`, checks actual fees, then verifies a signed webhook. Use different gross amounts representable in USD cents. |
| `t02:memo` | `T02_MEMO_ORDERS` | `transfer` creates one fixed-fee transfer per order with the intent ID as its Stellar memo, reads it through `payment_processed` and requires the memo to match. Equal amounts are allowed. |
| `t03` | `T03_ORDERS` | `direct` submits the same signed envelope concurrently and once more; `bridge` repeats a fixed-fee transfer request. |
| `t04` | `T04_ORDERS` | `direct` or `bridge` deliberately drops the first successful response at the client. Checks the Horizon hash lookup or the stable Bridge key and returned object ID. This is fault injection, not a claim of a provider outage. |
| `t07` | Existing stores | Read the entire intent and journal state without posting. Pending writes, missing matches, amount or route discrepancies, orphan legs and unresolved review items fail the command. |

For `t03` and `t04`, only the explicitly selected paths run. Each produces a separate report. A Bridge transfer request ID is **not** a delivery. A run containing intentionally incorrect payments, unresolved orders or transfer creation alone cannot produce a clean reconciliation. Don't remove these rows or edit reports to make a run pass.

## Bridge inputs

Use `BRIDGE_API_KEY` from the sandbox and an existing `BRIDGE_CUSTOMER_ID`. For `t02` only, you can instead supply synthetic `BRIDGE_KYC_NAME` and `BRIDGE_KYC_EMAIL` to request a hosted link and simulate approval. If the link doesn't yet have a customer, complete sandbox onboarding before retrying. Fixed transfers require a gross and 4% fee exactly representable in USD cents. A sandbox delivery is **SIMULATED**, not a Testnet transaction. `t02:memo` waits about a minute per order for the transfer to finish. Bridge's documentation doesn't say how a sandbox transfer gets funded, so confirm that with one order first. If it stays in `awaiting_funds`, the run fails and posts nothing.

For webhook verification, set `BRIDGE_WEBHOOK_PUBLIC_KEY` to the endpoint's RSA public PEM and `BRIDGE_WEBHOOK_CAPTURE` to a private file outside the checkout containing `headers` and the exact raw HTTP `body` string. Use a fresh delivery from this virtual account (within ten minutes). The tool checks the signature, duplicate delivery and a modified body locally; it never forwards captures. If no webhook arrives, the run reports `NOT_RUN` and cannot pass. Rerun with the same orders and state when a signed delivery is available. `t02:redact -- <directory>` extracts only known protocol fields from local JSON captures; review the result before sharing it.

## Output

Run from a Git checkout so metadata identifies the source revision. Each run writes a new private JSON file under the ignored `proof-kit/output/`, with the environment, UTC timestamp, commit, dirty flag and operator. Inspect the last stage and actual results on failure. No signed XDR, headers, names, phone numbers or private keys belong in output. Failed checks return nonzero. Do not commit outputs or captures.
