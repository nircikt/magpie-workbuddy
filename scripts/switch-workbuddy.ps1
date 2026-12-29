param(
  [string]$Sha = "",
  [switch]$Rollback
)

$ErrorActionPreference = 'Stop'
if (-not $Sha) {
  $pkgPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'package.json'
  $version = (Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json).version
  if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Cannot read a semver version from $pkgPath" }
  $Sha = "v$version"
}
$newSpec = "github:nircikt/magpie-workbuddy#$Sha"
$oldSpec = "@magpie-community/opencode-workbuddy-auth"

if ($Rollback) {
  Write-Host "Rollback requested: restore config backups manually, then:"
  Write-Host "  magpie plugin off $newSpec"
  Write-Host "  magpie plugin add $oldSpec"
  Write-Host "  magpie provider on workbuddy"
  Write-Host "  magpie provider on workbuddy-ai"
  exit 0
}

& powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'backup-magpie-config.ps1')

Write-Host "Baseline before switch:"
magpie plugin list
magpie providers
magpie models

# Remove whichever WorkBuddy plugin spec is installed, not just the upstream
# one: the current plugin may already be a pinned tag or commit of this fork.
$lines = @(magpie plugin list)
$installed = @($lines | ForEach-Object {
  if ($_ -match 'github:nircikt/magpie-workbuddy#[^\s]+') { $matches[0] }
  elseif ($_ -match [regex]::Escape($oldSpec)) { $matches[0] }
} | Select-Object -Unique)
foreach ($spec in $installed) {
  if ($spec -ne $newSpec) {
    Write-Host "Removing installed plugin: $spec"
    magpie plugin rm $spec
  }
}

Write-Host "Switching WorkBuddy provider plugin to $newSpec"
magpie plugin add $newSpec
Start-Sleep -Seconds 3
magpie provider on workbuddy
magpie provider on workbuddy-ai

Write-Host "Post-switch verification:"
magpie plugin list
magpie provider test workbuddy
magpie provider test workbuddy-ai
magpie models
