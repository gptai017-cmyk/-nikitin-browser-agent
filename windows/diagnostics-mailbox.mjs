import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createExecutor, runWindowsDiagnostic } from './diagnostics-executor.mjs';
import { makeRequest } from './diagnostics-controller.mjs';
import { maxRequestBytes, readKey, validRequest } from './diagnostics-protocol.mjs';

const requestTitle = '[INFERIT READINESS V1]';
const replyPrefix = 'INFERIT_READINESS_RESULT_V1\n';

function replyCipher(factory, key, iv, request) {
  const cipher = factory('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([replyPrefix, request.device, request.id])));
  return cipher;
}

export function decryptReply(body, key, request) {
  if (!body.startsWith(replyPrefix)) throw new Error('Invalid reply');
  const reply = JSON.parse(body.slice(replyPrefix.length));
  const cipher = replyCipher(createDecipheriv, key, Buffer.from(reply.iv, 'base64url'), request);
  cipher.setAuthTag(Buffer.from(reply.tag, 'base64url'));
  return JSON.parse(Buffer.concat([
    cipher.update(Buffer.from(reply.data, 'base64url')), cipher.final(),
  ]));
}

export async function collect(issue, ownerId, key, execute) {
  if (issue.pull_request || issue.state !== 'open' || issue.user?.id !== ownerId ||
      issue.title !== requestTitle || typeof issue.body !== 'string' ||
      Buffer.byteLength(issue.body) > maxRequestBytes) return null;
  let request;
  try {
    request = JSON.parse(issue.body);
  } catch {
    return null;
  }
  if (!validRequest(request) || request.operation !== 'readiness') return null;
  const response = await execute(issue.body);
  if (!['ok', 'diagnostic_failed'].includes(response.status)) return null;
  const iv = randomBytes(12);
  const cipher = replyCipher(createCipheriv, key, iv, request);
  const data = Buffer.concat([cipher.update(JSON.stringify(response)), cipher.final()]);
  return replyPrefix + JSON.stringify({
    iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'),
    data: data.toString('base64url'),
  });
}

export async function watch(config, issueNumber, key) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(issueNumber) || issueNumber < 1 ||
      !Number.isSafeInteger(config.ownerId) || config.ownerId < 1 ||
      !Number.isSafeInteger(config.repositoryId) || config.repositoryId < 1 ||
      !/^[\w-]+\/[\w.-]+$/.test(config.repository) ||
      config.repository.split('/')[1].startsWith('.')) throw new Error('Invalid mailbox configuration');

  const token = (await readFile(config.tokenPath, 'utf8')).trim();
  if (!token) throw new Error('Missing mailbox credential');
  const root = 'https://api.github.com/repos/' + config.repository;
  const api = async (path, body) => {
    const response = await fetch(root + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      ...(body === undefined ? {} : { body: JSON.stringify({ body }) }),
    });
    if (!response.ok) throw new Error('Mailbox API failed');
    return response.json();
  };
  const requirePrivateMailbox = async () => {
    const repo = await api('');
    if (repo.id !== config.repositoryId || repo.visibility !== 'private' ||
        repo.owner?.id !== config.ownerId || !repo.has_issues) throw new Error('Invalid private mailbox');
  };

  const execute = createExecutor({
    device: 'inferit', stateDir: config.stateDir,
    run: operation => runWindowsDiagnostic(operation, { processRemoteSigned: true }),
    controllers: new Map([['owner', {
      key: await readKey(config.controllerKey, 'public'), operations: new Set(['readiness']),
    }]]),
  });
  const issuePath = '/issues/' + issueNumber;
  const deadline = Date.now() + 120_000;
  do {
    await requirePrivateMailbox();
    const reply = await collect(await api(issuePath), config.ownerId, key, execute);
    if (reply) {
      await requirePrivateMailbox();
      await api(issuePath + '/comments', reply);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 5_000));
  } while (Date.now() < deadline);
  throw new Error('No eligible fresh request');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, configPath, input, replyPath] = process.argv.slice(2);
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    if (mode === 'request') {
      const key = await readKey(config.controllerKey, 'private');
      console.log(JSON.stringify({
        title: requestTitle, body: JSON.stringify(makeRequest('owner', 'inferit', 'readiness', key)),
      }));
    } else {
      const key = await readFile(config.replyKeyPath);
      if (key.length !== 32) throw new Error('Invalid reply key');
      if (mode === 'watch') {
        await watch(config, Number(input), key);
        console.log('Encrypted readiness reply delivered');
      } else if (mode === 'read') {
        const request = JSON.parse(JSON.parse(await readFile(input, 'utf8')).body);
        const reply = await readFile(replyPath, 'utf8');
        console.log(JSON.stringify(decryptReply(reply, key, request)));
      } else {
        throw new Error('Unknown command');
      }
    }
  } catch {
    console.error('Readiness mailbox failed. Check local configuration, mailbox access and request freshness.');
    process.exitCode = 1;
  }
}
