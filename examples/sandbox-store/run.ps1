param([ValidateSet("migrate","seed","start","checkout")][string] $Action = "start")
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot
foreach ($name in 'YOCO_SECRET_KEY','YOCO_WEBHOOK_SECRET') {
    $value = [Environment]::GetEnvironmentVariable($name,'User')
    if ($value) { [Environment]::SetEnvironmentVariable($name,$value,'Process') }
}
if ($env:YOCO_SECRET_KEY -cnotlike 'sk_test_*') { throw 'A Yoco sandbox key is required.' }
$env:MEDUSA_TELEMETRY_DISABLED = 'true'
if ($Action -eq 'checkout') {
    & .\node_modules\.bin\medusa.cmd exec ./src/scripts/checkout.ts
} else {
    npm.cmd run $Action
}
exit $LASTEXITCODE
