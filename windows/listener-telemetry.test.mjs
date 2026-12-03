import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createListenerTelemetry } from './diagnostics-chat-mailbox.mjs';
test('status is valid JSON, tracks successful calls separately, and rotates fixed error records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nikitin-test-'));
  try {
    let now = 1000;
    const s = createListenerTelemetry(dir, {clock: () => now, limit: 100});
    const read = async () => JSON.parse(await readFile(join(dir, 'listener-status.json'), 'utf8'));
    await s.status('starting');
    assert.equal((await read()).pid, process.pid);
    assert.equal((await read()).lastGithubUtc, null);
    now += 1000; s.github(); s.poll(); await s.status('waiting');
    const good = await read();
    now += 1000; await s.status('retrying');
    assert.equal((await read()).lastGithubUtc, good.lastGithubUtc);
    await s.error('network_retry'); await s.error('network_retry'); await s.error('network_retry');
    assert.match(await readFile(join(dir, 'listener-errors.jsonl.1'), 'utf8'), /network_retry/);
    await assert.rejects(s.error('secret'));
    now += 1000; s.github(); s.poll(); await s.status('waiting');
    assert.notEqual((await read()).lastGithubUtc, good.lastGithubUtc);
    await s.status('stopped'); assert.equal((await read()).state, 'stopped');
  } finally {await rm(dir, {recursive:true, force:true});}
});
