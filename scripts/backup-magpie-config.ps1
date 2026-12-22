$ErrorActionPreference = 'Stop'
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$dst = Join-Path $env:USERPROFILE "magpie-config-backups"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
$cfg = "$env:USERPROFILE\.config\magpie"
foreach ($f in @('plugin-auth.json','providers.json','plugins.json','limit-notices.json')) {
  Copy-Item -LiteralPath (Join-Path $cfg $f) -Destination (Join-Path $dst "$f.bak-$ts") -Force
  Write-Host "$f -> $dst\$f.bak-$ts"
}
