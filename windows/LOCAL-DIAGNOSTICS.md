# Local Windows diagnostics controller and executor

Requires Node.js 20+ and, for collection, Windows PowerShell with a policy that permits the reviewed scripts. Run the executor in a standard Windows user session. Keep these files together in the repository's `windows` directory.

- `readiness` invokes the existing readiness collector.
- `health` invokes the existing health collector in JSON mode. This mode collects OS, volumes and GPU. Manual invocation retains the existing desktop report behavior.
- The controller signs a request for one device and one operation with Ed25519. The executor checks the signature, destination, local operation permissions and the 60-second lifetime. A request ID is reserved before collection and remains consumed after failure.
- The CLI reads one request from stdin and then exits. Its stdout can contain diagnostic data. The local audit stores request metadata and outcomes only.

Run the protocol tests from the repository root with `node --test windows/diagnostics.test.mjs`.

For a manually supervised local test, use an existing Ed25519 private key in PKCS#8 PEM and its matching public key in SPKI PEM. Keep the private key on the controller. Use a private, persistent state directory with Windows ACLs granting write access only to the executor identity and trusted administrators. Use a separate state directory per device and retain it across restarts. The command-line allowance is supplied by the local operator.

```powershell
node windows/diagnostics-controller.mjs owner inferit readiness $privateKeyPath |
    node windows/diagnostics-executor.mjs inferit $stateDirectory owner $publicKeyPath readiness
```

The example grants the controller only `readiness`. To revoke its access, remove that identity from the launch configuration or stop invoking the CLI with its public key. Reserve the state directory for one device and keep test keys, audit files and results outside Git. A fresh request ID is required for a retry.

This entry point is intended for supervised local testing. Before any network integration, separately review transport identity, rate limits, private Windows ACLs, bounded audit and replay retention, and revocation tests. Keep PowerShell execution policy in effect. If policy blocks the files, review the applicable launch context and use organization-approved code signing where required.
