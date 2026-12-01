[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Get-DeviceHealth.ps1', 'Get-DeviceReadiness.ps1')]
    [string]$ScriptName
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$principal = New-Object Security.Principal.WindowsPrincipal(
    [Security.Principal.WindowsIdentity]::GetCurrent()
)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'The executor must run without elevation.'
}

if ($ScriptName -eq 'Get-DeviceReadiness.ps1') {
    & (Join-Path $PSScriptRoot 'Get-DeviceReadiness.ps1')
    return
}

$report = & (Join-Path $PSScriptRoot 'Get-DeviceHealth.ps1') -AsJson | ConvertFrom-Json
[ordered]@{
    schema = $report.schema
    captured_at = $report.captured_at
    os = $report.os
    volumes = $report.volumes
    gpu = $report.gpu
    unavailable_sections = $report.unavailable_sections
} | ConvertTo-Json -Depth 6
