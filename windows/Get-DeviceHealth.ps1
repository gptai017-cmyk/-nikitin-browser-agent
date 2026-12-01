# Windows diagnostics v1. Local read-only collection; no network calls.
# Compatible with Windows PowerShell 5.1; run as a normal user.
[CmdletBinding()]
param([switch]$AsJson)
$ErrorActionPreference = 'Stop'
$errors = New-Object 'System.Collections.Generic.List[string]'
function Read-Section {
    param([string]$Name,[scriptblock]$Action)
    try { & $Action } catch { $errors.Add($Name) }
}
function GiB([double]$n) { [math]::Round($n / 1GB,2) }

$report = [ordered]@{
    schema = 'windows-diagnostics-v1'
    captured_at = (Get-Date).ToString('o')
    os = @(Read-Section 'os' {
        Get-CimInstance Win32_OperatingSystem | ForEach-Object {
            [ordered]@{ version=$_.Version; build=$_.BuildNumber; free_ram_gib=(GiB ($_.FreePhysicalMemory * 1KB)); total_ram_gib=(GiB ($_.TotalVisibleMemorySize * 1KB)) }
        }
    })
    volumes = @(Read-Section 'volumes' {
        Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
            [ordered]@{ drive=$_.DeviceID; total_gib=(GiB $_.Size); free_gib=(GiB $_.FreeSpace) }
        }
    })
    gpu = @(Read-Section 'gpu' {
        Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,Status
    })
}
if (-not $AsJson) {
    $report['startup_names'] = @(Read-Section 'startup' {
        Get-CimInstance Win32_StartupCommand | Select-Object -ExpandProperty Name | Sort-Object -Unique
    })
    $report['apps'] = @(Read-Section 'apps' {
        $keys=@('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*','HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*')
        Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object DisplayName | Select-Object DisplayName,DisplayVersion,Publisher | Sort-Object DisplayName,DisplayVersion -Unique
    })
    $report['running_services'] = @(Read-Section 'services' {
        Get-CimInstance Win32_Service -Filter "State='Running'" | Select-Object Name,StartMode
    })
    $report['security_products'] = @(Read-Section 'security_products' {
        Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct | Select-Object displayName
    })
    $report['process_io_samples'] = @(Read-Section 'process_io' {
        for ($i=0;$i -lt 3;$i++) {
            [ordered]@{
                at=(Get-Date).ToString('o')
                processes=@(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process |
                    Where-Object { $_.Name -notin @('_Total','Idle') } |
                    Sort-Object IODataBytesPersec -Descending |
                    Select-Object -First 15 Name,IDProcess,PercentProcessorTime,IODataBytesPersec,WorkingSetPrivate)
                disks=@(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk |
                    Select-Object Name,CurrentDiskQueueLength,DiskBytesPersec)
            }
            if ($i -lt 2) { Start-Sleep -Seconds 3 }
        }
    })
}
$report['unavailable_sections'] = @($errors.ToArray())
if ($AsJson) {
    $report | ConvertTo-Json -Depth 8
    return
}
$folder = [Environment]::GetFolderPath('DesktopDirectory')
if (-not (Test-Path -LiteralPath $folder -PathType Container)) { $folder = [Environment]::GetFolderPath('MyDocuments') }
$path = Join-Path $folder ('Windows-health-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.json')
$report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $path -Encoding UTF8
Write-Host ('Saved local report: ' + $path)
