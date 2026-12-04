import { createServer, request } from 'node:https';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createExecutor, runWindowsDiagnostic } from './diagnostics-executor.mjs';
import { makeRequest } from './diagnostics-controller.mjs';
import { identityPattern, maxRequestBytes, operations, readKey, validAudioRun } from './diagnostics-protocol.mjs';

const endpoint = '/v1/diagnostics';
const maxResponse = 256 * 1024;
const tailnetIp = (ip) => isIPv4(ip) && ip.startsWith('100.') &&
  Number(ip.split('.')[1]) >= 64 && Number(ip.split('.')[1]) <= 127;

async function readBody(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createDiagnosticServer({ tls, peer, execute, audioRun, now = Date.now }) {
  let active = false;
  let nextRequestAt = 0;
  const server = createServer({
    ...tls, minVersion: 'TLSv1.3', headersTimeout: 5000, requestTimeout: 5000,
    connectionsCheckingInterval: 1000, keepAliveTimeout: 1000, handshakeTimeout: 5000,
    maxHeaderSize: 4096,
  }, async (req, res) => {
    const reply = (code, payload) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(JSON.stringify(payload));
    };
    if (req.socket.remoteAddress !== peer) return reply(403, { status: 'peer_denied' });
    if (req.method !== 'POST' || req.url !== endpoint) return reply(404, { status: 'not_found' });
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' ||
        !Number.isInteger(length) || length < 1 || length > maxRequestBytes) {
      return reply(400, { status: 'invalid_request' });
    }
    if (active || now() < nextRequestAt) return reply(429, { status: 'rate_limited' });
    active = true;
    nextRequestAt = now() + 2000;
    const bodyDeadline = setTimeout(() => req.destroy(), 5000);
    try {
      const raw = await readBody(req, maxRequestBytes);
      clearTimeout(bodyDeadline);
      if (server.stopping) return reply(503, { status: 'stopping' });
      let audioRequest = false;
      if (audioRun) {
        try { audioRequest = validAudioRun(JSON.parse(raw)); } catch {}
      }
      const result = await (audioRequest ? audioRun(raw) : execute(raw));
      return reply(result.status === 'ok' ? 200
        : result.status === 'accepted' ? 202 : result.status === 'rate_limited' ? 429 : 403, result);
    } catch {
      if (!res.destroyed) reply(503, { status: 'unavailable' });
    } finally {
      clearTimeout(bodyDeadline);
      active = false;
    }
  });
  server.maxConnections = 8;
  return server;
}

export function submitDiagnostic({ host, port, ca, signed }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(signed);
    const req = request({
      host, port, ca, method: 'POST', path: endpoint, agent: false, minVersion: 'TLSv1.3',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, async (res) => {
      try { resolve({ code: res.statusCode, payload: JSON.parse(await readBody(res, maxResponse)) }); }
      catch (error) { reject(error); }
    });
    const deadline = setTimeout(() => req.destroy(new Error('Request timed out')), 40_000);
    req.once('close', () => clearTimeout(deadline));
    req.once('error', reject);
    req.end(body);
  });
}

async function main() {
  const [mode, configPath, operation] = process.argv.slice(2);
  const c = JSON.parse(await readFile(configPath, 'utf8'));
  if (!tailnetIp(c.host) || !Number.isInteger(c.port) || c.port < 1024 || c.port > 65535 ||
      !identityPattern.test(c.controller ?? '') || !identityPattern.test(c.device ?? '')) {
    throw new Error('Invalid tailnet configuration');
  }
  if (mode === 'send' && operations.includes(operation)) {
    const signed = makeRequest(c.controller, c.device, operation, await readKey(c.signingKey, 'private'));
    const result = await submitDiagnostic({ ...c, signed, ca: await readFile(c.serverCertificate) });
    console.log(JSON.stringify(result.payload));
    if (result.code !== 200 || result.payload.status !== 'ok') process.exitCode = 1;
    return;
  }
  if (mode !== 'serve' || !tailnetIp(c.peer) || c.peer === c.host ||
      !Array.isArray(c.allowed) || !c.allowed.length || !c.allowed.every((op) => operations.includes(op))) {
    throw new Error('Invalid server configuration');
  }
  const adapter = networkInterfaces()[c.interface ?? 'Tailscale'];
  if (!adapter?.some(({ address }) => address === c.host)) {
    throw new Error('Tailnet address is not assigned to the configured interface');
  }
  const policy = { operations: new Set(c.allowed), key: await readKey(c.controllerKey, 'public') };
  const execute = createExecutor({
    device: c.device, controllers: new Map([[c.controller, policy]]), stateDir: c.stateDir,
    run: (op) => runWindowsDiagnostic(op, { processRemoteSigned: c.processRemoteSigned === true }),
  });
  const server = createDiagnosticServer({
    peer: c.peer, execute, tls: { key: await readFile(c.serverKey), cert: await readFile(c.serverCertificate) },
  });
  const stop = () => {
    server.stopping = true;
    server.close();
    server.closeAllConnections();
  };
  const timer = setTimeout(stop, 10 * 60_000);
  server.once('close', () => clearTimeout(timer));
  server.once('error', () => { console.error('Cannot bind diagnostic listener'); process.exitCode = 1; stop(); });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(c.port, c.host, () => console.error('Supervised diagnostics listening for up to 10 minutes'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch { console.error('Tailnet diagnostics failed'); process.exitCode = 1; }
}
