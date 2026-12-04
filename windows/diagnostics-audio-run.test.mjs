import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { signAudioRun } from './diagnostics-controller.mjs';
import { createAudioRunAuthorizer } from './diagnostics-audio-run.mjs';
import { lifetimeMs, validRequest } from './diagnostics-protocol.mjs';

test('signed audio_run is bound to an authorized queued job, controller and device', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'nikitin-audio-run-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(stateDir, 'audio-queue.sqlite'));
  const jobId = 'a'.repeat(32);
  const completed = 'b'.repeat(32);
  db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT)');
  const insert = db.prepare('INSERT INTO jobs VALUES (?, ?)');
  insert.run(jobId, 'queued');
  insert.run(completed, 'completed');
  db.close();

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  const now = 1_800_000_000_000;
  const config = {
    stateDir, device: 'inferit', clock: () => now,
    controllers: new Map([['operator', {
      key: publicKey, operations: new Set(['audio_run']), jobIds: new Set([jobId, completed]),
    }]]),
  };
  const authorized = createAudioRunAuthorizer(config);
  const signed = (overrides = {}) => signAudioRun(overrides.controller ?? 'operator',
    overrides.device ?? 'inferit', overrides.jobId ?? jobId, overrides.key ?? privateKey, overrides.now ?? now);
  const verify = (request) => authorized(JSON.stringify(request));
  const valid = signed();
  assert.equal(validRequest(valid), false);
  assert.equal((await verify({ ...valid, extra: true })).status, 'invalid_request');
  assert.equal((await verify({ ...valid, jobId: completed })).status, 'unauthorized');
  assert.equal((await verify(signed({ key: otherKey }))).status, 'unauthorized');
  assert.equal((await verify(signed({ controller: 'unknown' }))).status, 'unauthorized');
  assert.equal((await verify(signed({ device: 'other' }))).status, 'unauthorized');
  assert.equal((await verify(signed({ now: now - lifetimeMs }))).status, 'invalid_time');
  assert.equal((await verify(signed({ now: now + 5_001 }))).status, 'invalid_time');
  assert.equal((await verify(signed({ jobId: 'c'.repeat(32) }))).status, 'forbidden');
  assert.equal((await verify(signed({ jobId: completed }))).status, 'not_queued');

  const stop = join(stateDir, 'STOP');
  await writeFile(stop, '');
  assert.equal((await verify(valid)).status, 'stopped');
  await rm(stop);
  const results = await Promise.all([verify(valid), verify(valid)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['authorized', 'replay']);
  assert.deepEqual(results.find(({ status }) => status === 'authorized'), { status: 'authorized', jobId });
  assert.equal((await createAudioRunAuthorizer(config)(JSON.stringify(valid))).status, 'replay');
  const audit = await readFile(join(stateDir, 'audio-run-audit.jsonl'), 'utf8');
  assert.ok(audit.includes('"status":"authorized"'));
  assert.ok(!audit.includes(valid.signature));
});
