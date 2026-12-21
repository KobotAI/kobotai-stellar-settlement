# Prepare a Testnet buyer wallet

This guide prepares a buyer wallet for the local Stellar Testnet proof kit. It does not use production endpoints or real funds.

1. Set `BUYER_ADDRESS` to a public Stellar Testnet G-address from a compatible wallet. Never set a secret here.
2. Run `npm run buyer --workspace proof-kit`.
3. If Horizon reports that the account does not exist, open the returned Friendbot URL once to create it and fund it with test XLM.
4. If the account has no Circle USDC trustline, review the returned unsigned XDR or SEP-7 link, sign it in a Stellar Testnet wallet, and submit it externally. Never submit the trustline challenge as a wallet-registry challenge.
5. If required, request test USDC from Circle's Testnet faucet.
6. Re-run the buyer command until it confirms positive, issuer-authorized USDC liquidity and enough XLM for transaction fees.

For direct-payment proofs, set `BUYER_SECRET` separately as the secret for the dedicated Testnet buyer wallet. Keep secrets in process environment variables and never commit them or include them in proof output. Use a different wallet for the merchant and fee account.
