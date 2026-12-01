$ErrorActionPreference = 'Stop'
$result = [ordered]@{
  low_memory = $null
  low_disk_space = $null
  high_cpu = $null
  unhealthy_disk = $null
  defender_realtime = $null
  defender_enabled = $null
  wsl_available = $null
  docker_installed = $null
}
try {
    $os = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 4
    if ($os.TotalVisibleMemorySize -gt 0) {
        $result.low_memory = ($os.FreePhysicalMemory / $os.TotalVisibleMemorySize -lt 0.1)
    }
} catch {}
try {
    $volumes = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -OperationTimeoutSec 4 |
        Where-Object Size -GT 0)
    if ($volumes.Count) {
        $result.low_disk_space = [bool]($volumes | Where-Object {
            $_.FreeSpace -lt 10GB -or $_.FreeSpace / $_.Size -lt 0.1
        } | Select-Object -First 1)
    }
} catch {}
try {
    $load = @(Get-CimInstance Win32_Processor -OperationTimeoutSec 4 |
        Where-Object { $null -ne $_.LoadPercentage } | Select-Object -ExpandProperty LoadPercentage)
    if ($load.Count) { $result.high_cpu = (($load | Measure-Object -Average).Average -ge 90) }
} catch {}
try {
    $disks = @(Get-PhysicalDisk | Where-Object HealthStatus -In @('Healthy','Warning','Unhealthy'))
    if ($disks.Count) {
        $result.unhealthy_disk = [bool]($disks | Where-Object HealthStatus -NE Healthy | Select-Object -First 1)
    }
} catch {}
try {
    $defender = Get-MpComputerStatus
    $result.defender_realtime = $defender.RealTimeProtectionEnabled
    $result.defender_enabled = $defender.AntivirusEnabled
} catch {}
try {
    $result.wsl_available = [bool](Get-Command wsl.exe -ErrorAction SilentlyContinue)
    $result.docker_installed = (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'))
} catch {}
$result | ConvertTo-Json -Compress

