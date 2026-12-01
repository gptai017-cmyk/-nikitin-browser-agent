import { execFile } from 'node:child_process';
import { verify } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  identityPattern, lifetimeMs, maxRequestBytes, operations, readKey, signatureInput, validRequest,
} from './diagnostics-protocol.mjs';

const exec = promisify(execFile);
const scriptFiles = Object.freeze({
  readiness: 'Get-DeviceReadiness.ps1',
  health: 'Get-DeviceHealth.ps1',
});
const wrapper = fileURLToPath(new URL('./Invoke-LocalDiagnostic.ps1', import.meta.url));

export async function runWindowsDiagnostic(operation, { processRemoteSigned = false } = {}) {
  if (process.platform !== 'win32' || !operations.includes(operation)) {
    throw new Error('Unsupported diagnostic');
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('SystemRoot unavailable');
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await exec(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive',
    ...(processRemoteSigned ? ['-ExecutionPolicy', 'RemoteSigned'] : []),
    '-File', wrapper, scriptFiles[operation],
  ], { timeout: 30_000, maxBuffer: 128 * 1024, windowsHide: true });
  const result = JSON.parse(stdout);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid diagnostic result');
  return result;
}

export function createExecutor({ device, controllers, stateDir, run = runWindowsDiagnostic, clock = Date.now }) {
  if (!identityPattern.test(device ?? '') || !isAbsolute(stateDir)) throw new Error('Invalid local configuration');
  const replayDir = join(stateDir, 'requests');
  const auditPath = join(stateDir, 'audit.jsonl');

  return async function execute(raw) {
    await mkdir(replayDir, { recursive: true, mode: 0o700 });
    const report = async (status, acceptedRequest) => {
      const row = { at: new Date(clock()).toISOString(), status };
      if (acceptedRequest) {
        row.id = acceptedRequest.id;
        row.controller = acceptedRequest.controller;
        row.operation = acceptedRequest.operation;
      }
      await appendFile(auditPath, JSON.stringify(row) + '\n', { mode: 0o600 });
      return { status };
    };

    let request;
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxRequestBytes) {
      return report('invalid_request');
    }
    try {
      request = JSON.parse(raw);
    } catch {
      return report('invalid_request');
    }
    if (!validRequest(request)) return report('invalid_request');
    const policy = controllers.get(request.controller);
    if (!policy || request.device !== device ||
        !verify(null, signatureInput(request), policy.key, Buffer.from(request.signature, 'base64url'))) {
      return report('unauthorized');
    }
    const now = clock();
    if (request.expiresAt !== request.issuedAt + lifetimeMs ||
        request.issuedAt > now + 5_000 || request.expiresAt <= now) {
      return report('invalid_time', request);
    }
    if (!operations.includes(request.operation)) return report('unknown_operation');
    if (!policy.operations.has(request.operation)) return report('forbidden', request);
    try {
      // An exclusive directory creation is atomic across processes and survives restart.
      await mkdir(join(replayDir, request.id), { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') return report('replay', request);
      throw error;
    }

    await report('started', request);
    let result;
    try {
      result = await run(request.operation);
    } catch {
      return report('diagnostic_failed', request);
    }
    return { ...await report('ok', request), result };
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [device, stateDir, controller, publicKeyPath, ...allowed] = process.argv.slice(2);
    if (!identityPattern.test(controller ?? '') || !allowed.length ||
        allowed.some((operation) => !operations.includes(operation))) {
      throw new Error('Expected device absolute-state-directory controller public-key-path allowed-operation [...]');
    }
    const controllers = new Map([[controller, {
      key: await readKey(publicKeyPath, 'public'), operations: new Set(allowed),
    }]]);
    const execute = createExecutor({ device, controllers, stateDir });
    let count = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
      count += chunk.length;
      if (count > maxRequestBytes) break;
      chunks.push(chunk);
    }
    const raw = count <= maxRequestBytes ? Buffer.concat(chunks).toString('utf8') : null;
    const response = await execute(raw);
    console.log(JSON.stringify(response));
    if (response.status !== 'ok') process.exitCode = 1;
  } catch {
    console.error('Executor could not complete the request');
    process.exitCode = 1;
  }
}
