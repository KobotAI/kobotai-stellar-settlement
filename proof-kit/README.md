# KobotAI — SCF #46 proof kit (T01–T04)

Generates the real artefacts for the T01–T04 proof documents. **Stellar TESTNET and Bridge SANDBOX only** — the scripts refuse to run against Mainnet or a non-sandbox Bridge URL. Secrets are read from environment variables and never written to output.

## Setup (5 minutes)

```bash
npm install
```

Node 18+ required. Every run writes to `output/<ID>/` — attach that folder's files behind the matching proof document.

## T01 — Testnet payment attribution (~3 minutes, no keys needed)

```bash
ORDERS=ORD-2026-1187,ORD-2026-1188,ORD-2026-1189,ORD-2026-1190,ORD-2026-1191,ORD-2026-1192,ORD-2026-1193 \
MERCHANT_ID=M-0412 npm run t01
```

`ORDERS` must list 7 real KobotAI order IDs (the script creates one intent per order). Produces `intents.json`, `hashes.txt` (with stellar.expert links), `reconciliation.csv`, `log.jsonl`, `accounts.json`, `summary.md`. Pass = 5 funded, 1 underpaid, 1 overpaid, 2 manual_review.

The asset is a **test-issued "USDC" on Testnet** (labelled as such in every file). To use Circle's Testnet USDC instead, set `ASSET_ISSUER` to Circle's Testnet issuer and `BUYER_SECRET` to a Testnet account already holding it.

If your own payment-intent service and detector already run on Testnet, run this against them instead: create the 7 intents in your system, pay them from `buyer`, and attach your detector's log and reconciliation export. The document wording covers either case — say which.

## T02 — Bridge sandbox (redaction only)

Save the raw sandbox responses and webhook bodies you captured into `captures/*.json`, then:

```bash
npm run t02:redact -- captures
```

Writes `output/T02/*.redacted.json`: IDs, states, timestamps, amounts, rails and Stellar addresses/memos kept; keys, signatures and personal data removed; bank account numbers masked to the last four.

## T03 — Idempotency (~2 minutes; Parts B and C optional)

```bash
npm run t03                                          # Part A only
BRIDGE_API_KEY=sk-test-... npm run t03               # + Part B (needs bridge-transfer.json)
KOBOT_WEBHOOK_URL=https://staging.../webhooks/bridge npm run t03   # + Part C (needs webhook-capture.json)
```

- `bridge-transfer.json` — the exact sandbox transfer request body your adapter sends (Stellar destination with `blockchain_memo`). Copy it from your adapter's logs so it matches the Bridge API version you use.
- `webhook-capture.json` — `{ "headers": { ...as received, incl. signature header... }, "body": "<raw body string>" }` from one real sandbox webhook.

## T04 — Ambiguous timeout (~1 minute; Part B optional)

```bash
npm run t04
BRIDGE_API_KEY=sk-test-... npm run t04               # + Part B
```

Part A aborts a withdrawal submit client-side after 1 ms, queries Horizon by hash, waits out the 30-second time bound if the transaction is unseen, and only then resubmits — with the same sequence number, so at most one transaction can ever apply. Pass = exactly one on-chain payment with the withdrawal memo.

## Rules

Never edit an output file by hand. Never rename TESTNET or SANDBOX artefacts to suggest production. If a part fails, attach the failing summary and fix — or leave that proof out of the application.
