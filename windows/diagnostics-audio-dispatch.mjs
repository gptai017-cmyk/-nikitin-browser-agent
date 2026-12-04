import { createHash, createPublicKey, verify } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAudioRunAuthorizer, queuedAudioJob } from './diagnostics-audio-run.mjs';
import { audioJobIdPattern, identityPattern, maxRequestBytes, signatureInput, validAudioRun } from './diagnostics-protocol.mjs';

export function openAudioRunRegistry(stateDir) {
  if (!isAbsolute(stateDir)) throw new Error('Expected absolute state directory');
  const db = new DatabaseSync(join(stateDir, 'audio-run-policy.sqlite'), { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS controllers (id TEXT PRIMARY KEY, key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS allowed_jobs (controller TEXT NOT NULL REFERENCES controllers(id) ON DELETE CASCADE,
      job TEXT NOT NULL, PRIMARY KEY (controller, job));
    CREATE TABLE IF NOT EXISTS dispatch_rate (slot INTEGER PRIMARY KEY CHECK (slot = 1), last_ms INTEGER NOT NULL);
  `);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

export function registerAudioController(db, controller, publicPem, jobs) {
  if (!identityPattern.test(controller) || controller !== controller.trim() || !jobs.length ||
      jobs.some((job) => typeof job !== 'string' || job.length !== 32 || !audioJobIdPattern.test(job)) ||
      typeof publicPem !== 'string' || !publicPem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('Invalid controller registration');
  }
  const key = createPublicKey(publicPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 public key');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO controllers VALUES (?, ?)').run(controller, key.export({ type: 'spki', format: 'pem' }));
    const allow = db.prepare('INSERT INTO allowed_jobs VALUES (?, ?)');
    for (const job of new Set(jobs)) allow.run(controller, job);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function revokeAudioController(db, controller) {
  return db.prepare('DELETE FROM controllers WHERE id = ?').run(controller).changes === 1;
}

function stopped(stateDir) {
  try {
    lstatSync(join(stateDir, 'STOP'));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function readPolicy(db, controller) {
  const row = db.prepare('SELECT key FROM controllers WHERE id = ?').get(controller);
  if (!row) return undefined;
  const jobs = db.prepare('SELECT job FROM allowed_jobs WHERE controller = ?').all(controller);
  return { key: createPublicKey(row.key), operations: new Set(['audio_run']), jobIds: new Set(jobs.map(({ job }) => job)) };
}

export function createAudioRunDispatch({ stateDir, device, python, supervisor, clock = Date.now }) {
  if (![stateDir, python, supervisor].every(isAbsolute)) throw new Error('Expected local absolute paths');
  const db = openAudioRunRegistry(stateDir);
  const audit = (status, request) => appendFile(join(stateDir, 'audio-run-audit.jsonl'),
    JSON.stringify({ at: new Date(clock()).toISOString(), operation: 'audio_run', status,
      id: request.id, controller: request.controller, jobId: request.jobId }) + '\n');

  async function dispatch(raw) {
    let request;
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxRequestBytes) return { status: 'invalid_request' };
    try { request = JSON.parse(raw); } catch { return { status: 'invalid_request' }; }
    if (!validAudioRun(request)) return { status: 'invalid_request' };
    const policy = readPolicy(db, request.controller);
    const authorize = createAudioRunAuthorizer({ stateDir, device, clock,
      controllers: new Map([[request.controller, policy]]) });
    const admission = await authorize(raw);
    if (admission.status !== 'authorized') return admission;

    let status;
    db.exec('BEGIN IMMEDIATE');
    try {
      // Registration/revocation and the final dispatch decision share this write lock.
      const current = readPolicy(db, request.controller);
      const now = clock();
      const last = db.prepare('SELECT last_ms FROM dispatch_rate WHERE slot = 1').get();
      if (!current?.jobIds.has(request.jobId) ||
          !verify(null, signatureInput(request), current.key, Buffer.from(request.signature, 'base64url'))) {
        status = 'forbidden';
      } else if (now >= request.expiresAt || request.issuedAt > now + 5000) {
        status = 'invalid_time';
      } else if (stopped(stateDir)) {
        status = 'stopped';
      } else if (!queuedAudioJob(stateDir, request.jobId)) {
        status = 'not_queued';
      } else if (last && now - last.last_ms < 60_000) {
        status = 'rate_limited';
      } else {
        db.prepare('INSERT OR REPLACE INTO dispatch_rate VALUES (1, ?)').run(now);
        const fingerprint = createHash('sha256').update(current.key.export({ type: 'spki', format: 'der' })).digest('hex');
        const child = spawn(python, [supervisor, request.jobId, stateDir, request.controller, fingerprint,
          String(request.expiresAt)], { windowsHide: true, stdio: 'ignore' });
        child.once('error', () => void audit('launch_failed', request).catch(() => {}));
        child.once('exit', (code) => void audit(
          code === 124 ? 'timed_out' : code === 125 ? 'stopped' : code === 0 ? 'worker_exited' : 'worker_failed', request).catch(() => {}));
        status = 'accepted';
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    await audit(status, request);
    return status === 'accepted' ? { status, jobId: request.jobId } : { status };
  }

  return { dispatch, close: () => db.close() };
}
