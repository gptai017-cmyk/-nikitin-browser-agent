# Supervised tailnet diagnostics

Run this module only after owner review. Node.js 20+ is required. The Windows collectors also require an ordinary, non-elevated Windows PowerShell session that permits the reviewed scripts.

1. Choose one trusted controller already in the tailnet, with a known Tailscale IPv4. Apply an explicit tailnet grant from that device to Inferit TCP 9443 and review existing broader grants. If Windows Firewall blocks the connection, the owner must separately approve a narrowly scoped inbound rule on the Tailscale interface for that source IP and port.
2. On Inferit create a directory outside Git with Windows ACLs limited to the executor identity and trusted admins. Use PowerShell 7 to create the short-lived server certificate and private key:
   `pwsh -NoProfile -File windows/New-DiagnosticsCertificate.ps1 -Address 100.112.145.91 -Directory <private-directory>`
   Keep tls-key.pem on Inferit. Transfer only tls-cert.pem to the controller using an authenticated private channel.
3. On the controller, in its private directory, create an Ed25519 key pair:
   `node -e "const fs=require('node:fs');const p=require('node:crypto').generateKeyPairSync('ed25519');fs.writeFileSync('controller-private.pem',p.privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:384});fs.writeFileSync('controller-public.pem',p.publicKey.export({type:'spki',format:'pem'}),{flag:'wx'});"`
   Transfer only controller-public.pem to Inferit. Verify the SHA-256 fingerprints of both exchanged files with the owner before trusting them. On Windows, protect keys with the directory ACL.
4. Save the configs below outside Git, replacing placeholders with real absolute paths (escape Windows backslashes in JSON or use forward slashes). Keep stateDir across restarts. Begin with readiness only. Review local collection first:
   `powershell.exe -NoProfile -NonInteractive -File windows/Invoke-LocalDiagnostic.ps1 Get-DeviceReadiness.ps1`
   If execution policy blocks it, use an owner-approved signed copy or resolve the policy with the system administrator.
5. After owner approval, start from the Inferit repo in the interactive standard-user terminal:
   `node windows/diagnostics-tailnet.mjs serve <server.json>`
   On the controller run:
   `node windows/diagnostics-tailnet.mjs send <controller.json> readiness`

Server JSON:
```json
{"host":"100.112.145.91","port":9443,"device":"inferit","peer":"<controller-tailscale-ip>","controller":"owner","allowed":["readiness"],"stateDir":"<absolute-private-state-directory>","serverKey":"<tls-key.pem-path>","serverCertificate":"<tls-cert.pem-path>","controllerKey":"<controller-public.pem-path>"}
```

Controller JSON:
```json
{"host":"100.112.145.91","port":9443,"device":"inferit","controller":"owner","signingKey":"<controller-private.pem-path>","serverCertificate":"<tls-cert.pem-path>"}
```

The controller receives the report in local stdout over TLS 1.3. A Codex session with terminal access on that trusted controller can invoke the same command. Standard ChatGPT without a configured private connector cannot invoke it directly. Keep result output in the private session. The GitHub OIDC job is an identity probe and plays no role in submitting jobs or receiving reports.

Stop with Ctrl+C or let the listener expire after ten minutes. To revoke access, stop the listener, revoke the tailnet grant and remove the old controller key before restarting. The listener accepts at most one active request and at most one admitted request every two seconds. An already-running collector can finish within its 30-second execution deadline. Audit metadata and replay markers are local. Review and remove old audit data under owner policy. Keep replay state for at least 65 seconds after stopping, including across relaunches. This prototype is for supervised sessions only.

For HTTPS tests generate a test certificate with this helper using address 127.0.0.1, set NIKITIN_TEST_KEY and NIKITIN_TEST_CERT to the files, then run `node --test windows/diagnostics*.test.mjs`.
