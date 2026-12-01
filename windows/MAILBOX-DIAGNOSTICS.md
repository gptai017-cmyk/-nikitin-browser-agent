# One-shot Inferit readiness through private GitHub Issues

Use a separate private personal GitHub repository with Issues enabled and no
automation or collaborators. Run this client from the diagnostic checkout.
The device connects outbound to api.github.com. The mailbox is independent of
the browser bridge, its credentials, and the Tailscale listener.

The device config JSON, stored outside Git, contains repository (owner/name),
repositoryId and ownerId (numeric GitHub IDs), stateDir (absolute persistent
path), controllerKey (path to a pinned Ed25519 public PEM), replyKeyPath (path
to a raw random 32-byte key), and tokenPath (path to a fine-grained GitHub
token restricted to this repository with Issues read/write). Restrict access
to these files to the local account. Share the reply key with the controller
privately. Use a dedicated Ed25519 key pair. Keep the private PEM on the
controller. Its config needs controllerKey (private PEM) and replyKeyPath.

Create an open placeholder issue as the repository owner, titled
[INFERIT READINESS V1]. Enter the following on Inferit from the checkout.
The command waits approximately two minutes for a fresh signed request on that
issue, runs the existing collector once, and posts an authenticated encrypted
reply. It opens no listener.

    node windows/diagnostics-mailbox.mjs watch <device-config.json> <issue-number>

While it is waiting, run node windows/diagnostics-mailbox.mjs request
<controller-config.json> and save the complete JSON output to request.json.
Set the placeholder issue body to the decoded body string from that file
within 60 seconds. Save the entire result comment as reply.txt. Run node
windows/diagnostics-mailbox.mjs read <controller-config.json> request.json
reply.txt in a private terminal. Only an authenticated response with status
ok and a current result confirms readiness. For a retry, generate a fresh
request and use a new issue. Never put key files or decrypted output in GitHub.
