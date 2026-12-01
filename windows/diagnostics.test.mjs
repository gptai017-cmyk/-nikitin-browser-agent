import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeRequest } from './diagnostics-controller.mjs';
import { createExecutor } from './diagnostics-executor.mjs';
import { signatureInput } from './diagnostics-protocol.mjs';

const now = 1_800_000_000_000;
const owner = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const device = 'inferit';
const controller = 'owner';
const request = (operation = 'readiness', key = owner.privateKey, time = now, target = device) =>
  makeRequest(controller, target, operation, key, time);

function signedChanges(original, changes) {
  const updated = { ...original, ...changes };
  updated.signature = sign(null, signatureInput(updated), owner.privateKey).toString('base64url');
  return updated;
}

async function setup(t, allowed = ['readiness', 'health']) {
  const stateDir = await mkdtemp(join(tmpdir(), 'nikitin-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const controllers = new Map([[controller, { key: owner.publicKey, operations: new Set(allowed) }]]);
  const calls = [];
  const config = {
    device, controllers, stateDir, clock: () => now,
    run(operation) {
      calls.push(operation);
      return { privateValue: 'test-result-not-for-audit' };
    },
  };
  return {
    calls, config, execute: createExecutor(config),
    audit: () => readFile(join(stateDir, 'audit.jsonl'), 'utf8'),
  };
}

test('both authorized operations are dispatched and audit excludes results and signatures', async (t) => {
  const f = await setup(t);
  for (const operation of ['readiness', 'health']) {
    assert.equal((await f.execute(JSON.stringify(request(operation)))).status, 'ok');
  }
  assert.deepEqual(f.calls, ['readiness', 'health']);
  const audit = await f.audit();
  assert.doesNotMatch(audit, /privateValue|test-result-not-for-audit|signature/);
  assert.deepEqual(audit.trim().split('\n').map((line) => JSON.parse(line).status), ['started', 'ok', 'started', 'ok']);
});

test('wrong key, changed signed data, unknown controller and wrong device are denied', async (t) => {
  const f = await setup(t);
  for (const item of [
    request('readiness', stranger.privateKey),
    { ...request(), operation: 'health' },
    signedChanges(request(), { controller: 'stranger' }),
    request('readiness', owner.privateKey, now, 'asus'),
  ]) assert.equal((await f.execute(JSON.stringify(item))).status, 'unauthorized');
  assert.deepEqual(f.calls, []);
});

test('restricted or revoked controllers cannot run diagnostics', async (t) => {
  const f = await setup(t, ['readiness']);
  assert.equal((await f.execute(JSON.stringify(request('health')))).status, 'forbidden');
  f.config.controllers.delete(controller);
  assert.equal((await f.execute(JSON.stringify(request()))).status, 'unauthorized');
  assert.deepEqual(f.calls, []);
});

test('unknown signed operations and malformed requests cannot run diagnostics', async (t) => {
  const f = await setup(t);
  assert.throws(() => request('shell'));
  const unknown = signedChanges(request(), { operation: 'shell' });
  assert.equal((await f.execute(JSON.stringify(unknown))).status, 'unknown_operation');
  for (const raw of ['{', 'null', 'x'.repeat(4097), JSON.stringify({ ...request(), args: ['whoami'] })]) {
    assert.equal((await f.execute(raw)).status, 'invalid_request');
  }
  assert.deepEqual(f.calls, []);
});

test('expired, future and overlong requests are denied', async (t) => {
  const f = await setup(t);
  for (const item of [
    request('health', owner.privateKey, now - 60_000),
    request('health', owner.privateKey, now + 5_001),
    signedChanges(request(), { expiresAt: now + 60_001 }),
  ]) assert.equal((await f.execute(JSON.stringify(item))).status, 'invalid_time');
  assert.deepEqual(f.calls, []);
});

test('concurrent attempts and executor recreation do not replay requests', async (t) => {
  const f = await setup(t);
  const raw = JSON.stringify(request());
  const attempts = await Promise.all([f.execute(raw), createExecutor(f.config)(raw)]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), ['ok', 'replay']);
  assert.equal((await createExecutor(f.config)(raw)).status, 'replay');
  assert.deepEqual(f.calls, ['readiness']);
});

test('failed diagnostics consume their request and do not leak the exception', async (t) => {
  const f = await setup(t);
  const execute = createExecutor({ ...f.config, run() { throw new Error('test-private-error'); } });
  const raw = JSON.stringify(request());
  assert.deepEqual(await execute(raw), { status: 'diagnostic_failed' });
  assert.deepEqual(await execute(raw), { status: 'replay' });
  assert.doesNotMatch(await f.audit(), /test-private-error/);
});
