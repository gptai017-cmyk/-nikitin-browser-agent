$ErrorActionPreference = 'Stop'
$name = 'Inferit Chat Readiness Listener'
$state = Join-Path $env:LOCALAPPDATA 'NikitinAgent\chat-readiness-state'
$credential = Join-Path $state 'pat.dpapi'
if (Test-Path -LiteralPath (Join-Path $state 'STOP')) { throw 'Existing STOP marker is active.' }
$secret = (Get-Content -LiteralPath $credential -Raw).Trim() | ConvertTo-SecureString
$secret.Dispose()
$runtime = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' |
    Sort-Object Version -Descending | Select-Object -First 1
if (!$runtime -or !(Test-Path -LiteralPath (Join-Path $runtime.InstallLocation 'dependencies\node\bin\node.exe'))) {
    throw 'Codex Node runtime unavailable.'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$launcher = Join-Path $PSScriptRoot 'Start-ChatReadiness.ps1'
$action = New-ScheduledTaskAction -Execute $powershell -WorkingDirectory $PSScriptRoot -Argument ('-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}"' -f $launcher)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([timespan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Polls the private GitHub mailbox for the fixed Inferit readiness check.' | Out-Null
Start-ScheduledTask -TaskName $name
