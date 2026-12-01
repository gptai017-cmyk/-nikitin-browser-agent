import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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

test('watch starts Windows PowerShell with a process-local RemoteSigned policy', {
  skip: process.platform !== 'win32',
}, async t => {
  const originalExecFile = (await import('node:child_process')).execFile;
  const { promisify } = await import('node:util');
  const { writeFile } = await import('node:fs/promises');
  const stateDir = await mkdtemp(join(tmpdir(), 'nikitin-watch-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const controllerKey = join(stateDir, 'public.pem');
  const tokenPath = join(stateDir, 'token');
  await writeFile(controllerKey, publicKey.export({ type: 'spki', format: 'pem' }));
  await writeFile(tokenPath, 'mock-token');
  const request = makeRequest('owner', 'inferit', 'readiness', privateKey);
  const key = randomBytes(32);
  let reply;
  t.mock.method(globalThis, 'fetch', async (url, options) => ({
    ok: true,
    json: async () => {
      if (options.method === 'POST') {
        reply = JSON.parse(options.body).body;
        return {};
      }
      if (url.endsWith('/issues/1')) {
        return { title: '[INFERIT READINESS V1]', body: JSON.stringify(request), state: 'open', user: { id: 7 } };
      }
      return { id: 8, visibility: 'private', owner: { id: 7 }, has_issues: true };
    },
  }));
  // Load a separate executor module after installing the child process mock.
  const { syncBuiltinESMExports } = await import('node:module');
  const childProcess = (await import('node:child_process')).default;
  childProcess.execFile = () => {};
  childProcess.execFile[promisify.custom] = async (_file, args) => {
    assert.deepEqual(args.slice(3, 6), ['-ExecutionPolicy', 'RemoteSigned', '-File']);
    return { stdout: '{"sample":"local"}' };
  };
  syncBuiltinESMExports();
  try {
    await writeFile(join(stateDir, 'diagnostics-executor.mjs'), await readFile(new URL('./diagnostics-executor.mjs', import.meta.url)));
    await writeFile(join(stateDir, 'diagnostics-protocol.mjs'), await readFile(new URL('./diagnostics-protocol.mjs', import.meta.url)));
    const mailboxSource = await readFile(new URL('./diagnostics-mailbox.mjs', import.meta.url), 'utf8');
    await writeFile(join(stateDir, 'diagnostics-controller.mjs'), await readFile(new URL('./diagnostics-controller.mjs', import.meta.url)));
    await writeFile(join(stateDir, 'diagnostics-mailbox.mjs'), mailboxSource);
    const { watch } = await import(pathToFileURL(join(stateDir, 'diagnostics-mailbox.mjs')));
    await watch({ stateDir, tokenPath, controllerKey, repository: 'owner/test', repositoryId: 8, ownerId: 7 }, 1, key);
    assert.deepEqual(decryptReply(reply, key, request), { status: 'ok', result: { sample: 'local' } });
  } finally {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
  }
});
