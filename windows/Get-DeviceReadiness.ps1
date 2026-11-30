# Local readiness check. Writes one JSON object to stdout.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$os = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$bios = Get-ItemProperty 'HKLM:\HARDWARE\DESCRIPTION\System\BIOS'
$report = [ordered]@{
    captured_utc = [DateTime]::UtcNow.ToString('o')
    manufacturer = $bios.SystemManufacturer
    model = $bios.SystemProductName
    release = $os.DisplayVersion
    build = "$($os.CurrentBuild).$($os.UBR)"
    defender_realtime = $null
    signature_updated_utc = $null
    services = @{}
}
foreach ($name in 'WinDefend','wuauserv','Tailscale') {
    $service = Get-Service -Name $name -ErrorAction SilentlyContinue
    $report.services[$name] = if ($service) { $service.Status.ToString() } else { 'Unavailable' }
}
try {
    $status = Get-MpComputerStatus
    $report.defender_realtime = $status.RealTimeProtectionEnabled
    if ($status.AntivirusSignatureLastUpdated) {
        $report.signature_updated_utc = $status.AntivirusSignatureLastUpdated.ToUniversalTime().ToString('o')
    }
} catch {
    Write-Verbose 'Defender status unavailable in current session.'
}
[pscustomobject]$report | ConvertTo-Json
