$ErrorActionPreference = 'Stop'
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$dst = Join-Path $env:USERPROFILE "magpie-config-backups"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
$cfg = "$env:USERPROFILE\.config\magpie"
foreach ($f in @('plugin-auth.json','providers.json','plugins.json','limit-notices.json')) {
  $src = Join-Path $cfg $f
  if (-not (Test-Path -LiteralPath $src)) {
    Write-Host "skip (not present): $f"
    continue
  }
  Copy-Item -LiteralPath $src -Destination (Join-Path $dst "$f.bak-$ts") -Force
  Write-Host "$f -> $dst\$f.bak-$ts"
}
