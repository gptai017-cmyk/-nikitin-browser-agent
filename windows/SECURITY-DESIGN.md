# Windows management: security design and release gates

Status: proposal only; no network service, unattended remote control or production deployment enabled. Applies to the existing Nikitin Browser Agent Windows extension.

## Decision
Use an established encrypted private network (evaluate Tailscale/WireGuard) rather than custom network crypto. Evaluate osquery for fixed read-only diagnostics; keep the existing local collector as the first test. MeshCentral and PowerShell JEA are alternatives for later reviewed management, not permissions granted today. RustDesk remains separate owner-controlled interactive access. Cloud browser workflows and Telegram/MAX remain unchanged. Verify actual availability, platform support, licensing and private connectivity before choosing a deployment.

References:
- https://tailscale.com/docs/reference/best-practices/security
- https://tailscale.com/docs/features/access-control
- https://tailscale.com/docs/features/access-control/device-management/device-approval
- https://tailscale.com/docs/concepts/tailscale-encryption
- https://docs.meshcentral.com/design/
- https://github.com/osquery/osquery/blob/master/ASSURANCE.md
- https://learn.microsoft.com/en-us/powershell/scripting/security/remoting/jea/security-considerations
- https://docs.github.com/en/actions/reference/security/secure-use
- https://learn.microsoft.com/en-us/lifecycle/announcements/windows-10-20h2-end-of-servicing

## Threats and mandatory controls
- Network interception / impersonation: established authenticated encryption; validate peers and certificate chains; no disabled certificate verification. No internet-exposed RDP/WinRM or inbound router port forwarding.
- Unauthorized enrollment: owner MFA, explicit per-device approval, unique device credentials, expiration and revocation; never paste credentials into chat or public GitHub. No shared administrator password.
- Compromised cloud account or public repo: deny by default; separate private management identity and infrastructure. No personal device as a runner of the public repository. Cloud browser agent must not obtain unrestricted access. No arbitrary shell, dynamic scripts, unattended code download or automatic execution of repository/issue content.
- Lateral movement: explicit device-specific network rules; no access from ASUS to the other computers by default; no broad subnet routes or exit nodes. First test read-only and normal-user only.
- Unsafe operations: fixed diagnostic operation set; reject unknown operations and parameters; no access to arbitrary files, browser profiles, password stores, microphone, camera or screen capture. Changes require separate explicit local approval and rollback plan. Security controls and authentication remain protected.
- Replay / overload: authenticated requests, short expiration, unique IDs, deduplication and bounded execution; minimal data collection; private encrypted report delivery, limited retention and operation audit (no secrets in logs).
- Compromised endpoint / supply chain: supported patched OS and active protection are prerequisites for unattended access; trusted official releases, reviewed pinned dependencies, integrity checks, no silent updates. A VPN is not endpoint protection. Windows 10 Pro 20H2 is end-of-servicing; check actual build after updates and supported OS/ESU eligibility before deployment.
- Emergency stop: owner can disable local module, revoke device/session and network permission, and inspect audit log. No persistence that bypasses owner controls.

## Release gates
1. Local collector test and no configuration changes, report content review.
2. Verify Windows patch status, protection, backup, storage and supported management software. Block unattended remote deployment on unsupported/unpatched OS.
3. Review private transport and device authorization design; owner-controlled enrollment and MFA; verify deny-by-default and isolation.
4. Test on isolated nonproduction device: invalid identity, expired/replayed request, unknown operation, unauthorized device, revoked session, malformed input, timeout, service stop, no secret or private data in public logs.
5. Confirm a real read-only diagnostic round trip and owner-visible audit; only then consider separate approval for limited maintenance. No generic remote execution.
6. Record version, evidence, open risks and rollback; no claim of security guarantee or successful deployment without test evidence.
