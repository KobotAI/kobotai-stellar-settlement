param(
  [ValidateSet('wallets', 'buyer', 't01', 't02', 't03', 't04', 't07')]
  [string[]]$Proof = @('t01', 't02', 't03', 't04', 't07')
)
$ErrorActionPreference = 'Stop'
$Scripts = @{
  wallets = 'verify-wallets.mjs'
  buyer = 'setup-buyer.mjs'
  t01 = 't01-attribution.mjs'
  t02 = 't02-bridge.mjs'
  t03 = 't03-idempotency.mjs'
  t04 = 't04-timeout.mjs'
  t07 = 't07-reconcile.mjs'
}
foreach ($Name in $Proof) {
  & node (Join-Path $PSScriptRoot $Scripts[$Name])
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
