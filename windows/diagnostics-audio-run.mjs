import { verify } from 'node:crypto';
import { appendFile, lstat, mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { identityPattern, lifetimeMs, maxRequestBytes, signatureInput, validAudioRun } from './diagnostics-protocol.mjs';

export function queuedAudioJob(stateDir, jobId) {
  let db;
  try {
    db = new DatabaseSync(join(stateDir, 'audio-queue.sqlite'), { readOnly: true });
    return db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId)?.status === 'queued';
  } finally {
    db?.close();
  }
}

async function stopped(stateDir) {
  try {
    await lstat(join(stateDir, 'STOP'));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Local-only boundary. No listener or transport registers this operation.
export function createAudioRunAuthorizer({ device, controllers, stateDir, clock = Date.now }) {
  if (!identityPattern.test(device ?? '') || !isAbsolute(stateDir)) throw new Error('Invalid local configuration');
  const replayDir = join(stateDir, 'audio-run-requests');

  return async function authorize(raw) {
    let request;
    const report = async (status, authenticated = false) => {
      const row = { at: new Date(clock()).toISOString(), operation: 'audio_run', status };
      if (authenticated) Object.assign(row, { id: request.id, controller: request.controller, jobId: request.jobId });
      await appendFile(join(stateDir, 'audio-run-audit.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
      return status === 'authorized' ? { status, jobId: request.jobId } : { status };
    };

    if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxRequestBytes) return report('invalid_request');
    try {
      request = JSON.parse(raw);
    } catch {
      return report('invalid_request');
    }
    if (!validAudioRun(request)) return report('invalid_request');
    const policy = controllers.get(request.controller);
    if (!policy || request.device !== device || policy.key?.asymmetricKeyType !== 'ed25519' ||
        !verify(null, signatureInput(request), policy.key, Buffer.from(request.signature, 'base64url'))) {
      return report('unauthorized');
    }
    const now = clock();
    if (request.expiresAt !== request.issuedAt + lifetimeMs ||
        request.issuedAt > now + 5_000 || request.expiresAt <= now) return report('invalid_time', true);
    if (!policy.operations?.has('audio_run') || !policy.jobIds?.has(request.jobId)) return report('forbidden', true);
    if (await stopped(stateDir)) return report('stopped', true);

    await mkdir(replayDir, { recursive: true, mode: 0o700 });
    try {
      // Consume authorization before dispatch, including duplicates across processes.
      await mkdir(join(replayDir, request.id), { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') return report('replay', true);
      throw error;
    }
    let queued;
    try {
      queued = queuedAudioJob(stateDir, request.jobId);
    } catch {
      return report('queue_unavailable', true);
    }
    if (!queued) return report('not_queued', true);
    if (clock() >= request.expiresAt) return report('invalid_time', true);
    if (await stopped(stateDir)) return report('stopped', true);
    return report('authorized', true);
  };
}
