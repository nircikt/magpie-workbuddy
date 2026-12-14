param(
  [Parameter(Mandatory=$true)][string]$Sha,
  [switch]$Rollback
)

$ErrorActionPreference = 'Stop'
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

Write-Host "Switching WorkBuddy provider plugin to $newSpec"
magpie plugin rm $oldSpec
magpie plugin add $newSpec
Start-Sleep -Seconds 3
magpie provider on workbuddy
magpie provider on workbuddy-ai

Write-Host "Post-switch verification:"
magpie plugin list
magpie provider test workbuddy
magpie provider test workbuddy-ai
magpie models
