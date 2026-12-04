import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createDiagnosticServer, submitDiagnostic } from './diagnostics-tailnet.mjs';
import { signAudioRun } from './diagnostics-controller.mjs';
import { createAudioRunDispatch, openAudioRunRegistry, registerAudioController, revokeAudioController } from './diagnostics-audio-dispatch.mjs';
import { audioJobStatus } from './diagnostics-audio-status.mjs';

const fixture = process.env.NIKITIN_AUDIO_TEST_ROOT;
test('loopback HTTPS dispatches one signed job and enforces registration, rate and revocation', {
  skip: !fixture || process.platform !== 'win32', timeout: 45_000,
}, async (t) => {
  const job = process.env.NIKITIN_AUDIO_TEST_JOB;
  const other = process.env.NIKITIN_AUDIO_TEST_OTHER;
  const python = process.env.NIKITIN_AUDIO_TEST_PYTHON;
  const stateDir = join(fixture, 'NikitinAgent', 'chat-readiness-state');
  process.env.LOCALAPPDATA = fixture;
  const registry = openAudioRunRegistry(stateDir);
  t.after(() => registry.close());
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'pem' });
  assert.throws(() => registerAudioController(registry, 'test', privateKey.export({ type: 'pkcs8', format: 'pem' }), [job]));
  registerAudioController(registry, 'test', key, [job, other]);
  assert.throws(() => registerAudioController(registry, 'test', key, [job]));
  const supervisor = join(import.meta.dirname, 'supervise-audio-run.py');
  let dispatch = createAudioRunDispatch({ stateDir, device: 'inferit', python, supervisor });
  t.after(() => dispatch.close());
  let transportClock = 0;
  const tls = { key: await readFile(process.env.NIKITIN_TEST_KEY), cert: await readFile(process.env.NIKITIN_TEST_CERT) };
  const server = createDiagnosticServer({ tls, peer: '127.0.0.1', now: () => transportClock,
    execute: async () => ({ status: 'invalid_request' }), audioRun: (raw) => dispatch.dispatch(raw) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const send = (signed) => {
    transportClock += 2100;
    return submitDiagnostic({ host: '127.0.0.1', port: server.address().port, ca: tls.cert, signed });
  };
  const signed = (id) => signAudioRun('test', 'inferit', id, privateKey);
  const first = signed(job);
  const stop = join(stateDir, 'STOP');
  await writeFile(stop, '');
  assert.deepEqual(await send(first), { code: 403, payload: { status: 'stopped' } });
  await rm(stop);
  assert.deepEqual(await send({ ...first, jobId: other }), { code: 403, payload: { status: 'unauthorized' } });
  assert.deepEqual(await send(first), { code: 202, payload: { status: 'accepted', jobId: job } });
  assert.deepEqual(await send(first), { code: 403, payload: { status: 'replay' } });

  dispatch.close();
  dispatch = createAudioRunDispatch({ stateDir, device: 'inferit', python, supervisor });
  assert.deepEqual(await send(signed(other)), { code: 429, payload: { status: 'rate_limited' } });
  const deadline = Date.now() + 30_000;
  while (audioJobStatus(stateDir, job).audio_status !== 'completed' && Date.now() < deadline) await delay(100);
  assert.equal(audioJobStatus(stateDir, job).audio_status, 'completed');
  assert.equal(audioJobStatus(stateDir, other).audio_status, 'queued');
  assert.equal(revokeAudioController(registry, 'test'), true);
  assert.equal(revokeAudioController(registry, 'test'), false);
  assert.deepEqual(await send(signed(other)), { code: 403, payload: { status: 'unauthorized' } });

  // Revocation denies the next launch. A worker already started may finish.
  for (const name of ['transcript.txt', 'transcript.srt']) {
    assert.ok((await stat(join(fixture, 'NikitinAgent', 'chat-diagnostics', 'audio', 'queue', job, 'result', name))).size > 0);
  }
});
