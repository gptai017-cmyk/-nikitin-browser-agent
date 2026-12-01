import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createDiagnosticServer, submitDiagnostic } from './diagnostics-tailnet.mjs';

const tls = {
  key: await readFile(process.env.NIKITIN_TEST_KEY),
  cert: await readFile(process.env.NIKITIN_TEST_CERT),
};

async function setup(t, peer = '127.0.0.1') {
  let time = 0;
  let calls = 0;
  const server = createDiagnosticServer({
    tls, peer, now: () => time,
    execute: async () => ({ status: 'ok', result: { count: ++calls } }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const send = (options = {}) => submitDiagnostic({
    host: '127.0.0.1', port: server.address().port, ca: tls.cert, signed: { sample: true }, ...options,
  });
  return { send, advance: () => { time += 2000; }, calls: () => calls };
}

test('trusted TLS returns privately, with request throttling and size limit', async (t) => {
  const f = await setup(t);
  assert.deepEqual(await f.send(), { code: 200, payload: { status: 'ok', result: { count: 1 } } });
  assert.equal((await f.send()).code, 429);
  assert.equal((await f.send({ signed: 'x'.repeat(4096) })).code, 400);
  f.advance();
  assert.equal((await f.send()).code, 200);
  assert.equal(f.calls(), 2);
});

test('wrong peer and untrusted certificate do not invoke the executor', async (t) => {
  const f = await setup(t, '127.0.0.2');
  assert.equal((await f.send()).code, 403);
  await assert.rejects(() => f.send({ ca: undefined }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal(f.calls(), 0);
});
