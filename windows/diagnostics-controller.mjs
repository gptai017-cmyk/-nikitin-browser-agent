import { randomUUID, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { identityPattern, lifetimeMs, operations, readKey, signatureInput } from './diagnostics-protocol.mjs';

export function makeRequest(controller, device, operation, privateKey, now = Date.now()) {
  if (!identityPattern.test(controller ?? '') || !identityPattern.test(device ?? '') ||
      !operations.includes(operation)) {
    throw new Error('Invalid controller, device or operation');
  }
  const request = {
    version: 1, id: randomUUID(), controller, device, operation,
    issuedAt: now, expiresAt: now + lifetimeMs,
  };
  return { ...request, signature: sign(null, signatureInput(request), privateKey).toString('base64url') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [controller, device, operation, privateKeyPath] = process.argv.slice(2);
    if (process.argv.length !== 6) throw new Error('Expected controller device operation private-key-path');
    console.log(JSON.stringify(makeRequest(controller, device, operation, await readKey(privateKeyPath, 'private'))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
