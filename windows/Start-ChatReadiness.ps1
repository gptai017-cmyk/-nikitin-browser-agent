$ErrorActionPreference = 'Stop'
$state = Join-Path $env:LOCALAPPDATA 'NikitinAgent\chat-readiness-state'
$credential = Join-Path $state 'pat.dpapi'
if (Test-Path -LiteralPath (Join-Path $state 'STOP')) { exit 0 }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = [Threading.Mutex]::new($false, "Global\NikitinAgent.ChatDiagnostics.$sid")
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { exit 0 }
    $runtime = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' |
        Sort-Object Version -Descending | Select-Object -First 1
    if (!$runtime) { throw 'Codex Node runtime unavailable.' }
    $node = Join-Path $runtime.InstallLocation 'dependencies\node\bin\node.exe'
    $secret = (Get-Content -LiteralPath $credential -Raw).Trim() | ConvertTo-SecureString
    try {
        $mailbox = Join-Path $PSScriptRoot 'diagnostics-chat-mailbox.mjs'
        $stop = Join-Path $state 'STOP'
        for ($attempt = 0; $attempt -le 3; $attempt++) {
            if (Test-Path -LiteralPath $stop) { exit 0 }
            [System.Net.NetworkCredential]::new('', $secret).Password |
                & $node $mailbox --watch-stdin
            $childExit = $LASTEXITCODE
            if (Test-Path -LiteralPath $stop) { exit 0 }
            Add-Content -LiteralPath (Join-Path $state 'listener-errors.log') -Value ('{0:o} Unexpected listener exit, Node exit code {1}.' -f [datetime]::UtcNow, $childExit)
            if ($attempt -lt 3) { Start-Sleep -Seconds 15 }
        }
        exit 1
    } finally { $secret.Dispose() }
} catch {
    Add-Content -LiteralPath (Join-Path $state 'listener-errors.log') -Value ("{0:o} Listener launch failed." -f [datetime]::UtcNow)
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
