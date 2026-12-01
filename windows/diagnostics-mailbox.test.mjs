import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeRequest } from './diagnostics-controller.mjs';
import { createExecutor } from './diagnostics-executor.mjs';
import { collect, decryptReply } from './diagnostics-mailbox.mjs';

test('mailbox accepts one fresh signed readiness and binds the sealed reply to it', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'nikitin-mailbox-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = randomBytes(32);
  const now = Date.now();
  const readiness = makeRequest('owner', 'inferit', 'readiness', privateKey, now);
  const issue = {
    title: '[INFERIT READINESS V1]', body: JSON.stringify(readiness), state: 'open', user: { id: 7 },
  };
  let calls = 0;
  const execute = createExecutor({
    device: 'inferit', stateDir, clock: () => now,
    controllers: new Map([['owner', { key: publicKey, operations: new Set(['readiness']) }]]),
    run: async operation => {
      assert.equal(operation, 'readiness');
      calls++;
      return { sample: 'private-value' };
    },
  });
  assert.equal(await collect(issue, 8, key, execute), null);
  const health = makeRequest('owner', 'inferit', 'health', privateKey, now);
  assert.equal(await collect({ ...issue, body: JSON.stringify(health) }, 7, key, execute), null);
  const stale = makeRequest('owner', 'inferit', 'readiness', privateKey, now - 60_000);
  assert.equal(await collect({ ...issue, body: JSON.stringify(stale) }, 7, key, execute), null);
  const [first, second] = await Promise.all([collect(issue, 7, key, execute), collect(issue, 7, key, execute)]);
  const replies = [first, second].filter(Boolean);
  assert.equal(replies.length, 1);
  assert.equal(calls, 1);
  assert.ok(!replies[0].includes('private-value'));
  assert.deepEqual(decryptReply(replies[0], key, readiness), { status: 'ok', result: { sample: 'private-value' } });
  assert.throws(() => decryptReply(replies[0], randomBytes(32), readiness));
  assert.throws(() => decryptReply(replies[0], key, stale));
});
