# KobotAI SCF #46 - run the T01, T03 and T04 proofs on Stellar TESTNET.
# Usage (from this folder):  powershell -ExecutionPolicy Bypass -File .\run-proofs.ps1
# Results go to .\output\T01, .\output\T03, .\output\T04 (attach those files to the proof documents).

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

# Seven real KobotAI orders (status PAID/COMPLETED), from public."Order", queried 12 Dec 2026.
$env:ORDERS = @(
  "0661699b-bfac-4d30-9cb8-a9338ea6ed62",
  "0f0c87c1-e392-490d-8760-c69a0e841c60",
  "18db4c50-fb84-4e12-8f5e-c921f86b59d9",
  "399b183b-a7af-49a3-a446-caa64b815eb7",
  "3a62ab36-b062-49b7-a2a2-43999e528c42",
  "4c159eb0-29b7-4cdd-85fb-1e3bb47c7cba",
  "5e4416e0-7b94-4015-bc16-3467f8cfce14"
) -join ","

# The orders belong to several merchants; T01 records them under one pilot label.
# Set a real merchant ID here if you want one written into every reconciliation row.
if (-not $env:MERCHANT_ID) { $env:MERCHANT_ID = "PILOT-MERCHANTS" }

Write-Host "Node version:" (node --version)
if (-not (Test-Path node_modules)) { npm install }

Write-Host "`n=== T01: Testnet payment attribution ===" -ForegroundColor Cyan
npm run t01

Write-Host "`n=== T03: Idempotency ===" -ForegroundColor Cyan
npm run t03

Write-Host "`n=== T04: Ambiguous timeout ===" -ForegroundColor Cyan
npm run t04

Write-Host "`nDone. Check the summary.md in each folder under .\output" -ForegroundColor Green
