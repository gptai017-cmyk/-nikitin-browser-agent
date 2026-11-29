# Windows device support — phase 1

Status: local diagnostic prototype, not a connected remote agent. Existing cloud browser workflows are unchanged.

## Local collector
`windows/Get-DeviceHealth.ps1` runs as the signed-in standard user with Windows PowerShell 5.1. It writes a new timestamped JSON report to Desktop (Documents fallback). It collects OS build, RAM, fixed-volume free space, GPU drivers, startup entry names, installed desktop app metadata, running service names, registered security product names, and three process I/O samples. Process I/O is not disk-only. Startup entries are not a complete inventory of scheduled tasks or disabled entries.

No network requests, arbitrary commands, scheduled tasks, service changes, software removal, administrative elevation, account credentials, browser data, personal file contents or automatic uploads. Reports may contain app/service names: review before sharing privately. Do not commit reports to this public repository.

Run from a local PowerShell session after reviewing the script. If local execution policy prevents running it, do not weaken the machine policy; ask for a reviewed alternative. No installation required.

## Future connection requirements
Use a private authenticated management channel and per-device authorization, separately from the public repository. Do not register a personal Windows machine as a self-hosted runner for this public repository. No public issue/comment containing diagnostic reports or access credentials. Do not expose RDP/WinRM to the internet. Use existing secure transport only after a threat model and independent verification of local endpoint authorization, revocation, least privilege, strict operation allowlist, rate limits, replay protection and private report delivery. Avoid arbitrary remote shell or automatic code updates. Changes to startup/services/software must be separately reviewed, logged and confirmed locally, with rollback where possible. Do not disable security tools.

RustDesk is a separate owner-controlled interactive access option; its ID/password does not provide ChatGPT with a remote desktop client. Keep credentials private. Telegram/MAX do not need to run on Windows.

## Acceptance checks
Test on a normal-user Windows 10 machine, verify fresh local report and errors, verify no settings changed, and compare disk space and startup entries against Windows UI. End-to-end remote access is NOT implemented or verified. Do not merge/deploy until reviewed.
