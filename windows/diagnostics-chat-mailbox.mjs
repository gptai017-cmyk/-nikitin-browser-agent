// Read-only Inferit diagnostics via private GitHub Issues.
// This channel trusts GitHub's authenticated owner/app metadata, not a chat-specific signature.
import { mkdir, appendFile, access, writeFile, rename, rm, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runWindowsDiagnostic } from './diagnostics-executor.mjs';

import { audioJobId, audioJobStatus, audioStatus } from './diagnostics-audio-status.mjs';
import { aggregate, collect, recordHealth } from './diagnostics-chat-aggregates.mjs';

const repository = 'gptai017-cmyk/inferit-readiness-mailbox';
const repositoryId = 1479733203;
const ownerId = 336834795;
const appId = 1144995;
const title = '[INFERIT CHAT READINESS V1]';
const healthTitle = '[INFERIT CHAT HEALTH V1]';
const operations = new Map([
  [title, 'readiness'],
  [healthTitle, 'health'],
  ['[INFERIT CHAT AUDIO STATUS V1]', 'audio_status'],
  ['[INFERIT CHAT STORAGE V1]', 'storage'],
  ['[INFERIT CHAT SECURITY STATUS V1]', 'security_status'],
  ['[INFERIT CHAT SOFTWARE STATUS V1]', 'software_status'],
]);
const resultPrefix = 'INFERIT_CHAT_READINESS_RESULT_V1\n';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function candidateIssue(issue) {
  return Boolean(issue && Number.isSafeInteger(issue.number) && issue.number > 0 &&
    !issue.pull_request && issue.state === 'open' && operations.has(issue.title) && (issue.body === operations.get(issue.title) ||
      (operations.get(issue.title) === 'audio_status' && audioJobId(issue.body))));
}

export function rejectionReasons(issue, started, now, continuous = false) {
  const created = Date.parse(issue?.created_at);
  const checks = {
    candidate: candidateIssue(issue) && (continuous || issue.title === title || issue.title === healthTitle),
    unlocked: issue?.locked === false,
    owner: issue?.user?.id === ownerId,
    association: issue?.author_association === 'OWNER',
    app: issue?.performed_via_github_app?.id === appId,
    no_comments: issue?.comments === 0,
    unedited: issue?.created_at === issue?.updated_at,
    valid_timestamp: Number.isFinite(created),
    after_start: continuous ? created > started : created >= started - 1000,
    not_future: created <= now + 5000,
    fresh: now - created <= (continuous ? 120_000 : 60_000),
  };
  return Object.keys(checks).filter(key => !checks[key]);
}

export function eligible(issue, started, now) {
  return rejectionReasons(issue, started, now).length === 0;
}

export function summarize(report) {
  const safeVersion = value => typeof value === 'string' && /^[0-9A-Za-z.]{1,24}$/.test(value) ? value : null;
  const service = value => ['Running', 'Stopped', 'Paused', 'Unavailable'].includes(value) ? value : null;
  return {
    release: safeVersion(report?.release),
    build: safeVersion(report?.build),
    defender_realtime: typeof report?.defender_realtime === 'boolean' ? report.defender_realtime : null,
    tailscale_service: service(report?.services?.Tailscale),
  };
}

export function summarizeHealth(report) {
  const values = (rows, key) => Array.isArray(rows)
    ? rows.map(row => row?.[key]).filter(value => Number.isFinite(value) && value >= 0)
    : [];
  const memory = values(report?.os, 'free_ram_gib');
  const storage = values(report?.volumes, 'free_gib');
  return {
    low_memory: memory.length ? memory.some(value => value < 1) : null,
    low_disk_space: storage.length ? storage.some(value => value < 5) : null,
  };
}


// Fixed-schema local telemetry; never serializes errors, requests, or credentials.
export function createListenerTelemetry(stateDir, { clock = Date.now, limit = 65536 } = {}) {
  const path = join(stateDir, 'listener-status.json');
  const log = join(stateDir, 'listener-errors.jsonl');
  const startedUtc = new Date(clock()).toISOString();
  let lastGithubUtc = null;
  let lastPollUtc = null;
  const states = new Set(['starting', 'polling', 'waiting', 'processing', 'retrying', 'stopped', 'failed']);
  return {
    github() { lastGithubUtc = new Date(clock()).toISOString(); },
    poll() { lastPollUtc = new Date(clock()).toISOString(); },
    async status(state) {
      if (!states.has(state)) throw new Error('Invalid listener state');
      const tmp = path + '.' + process.pid + '.tmp';
      try {
        await writeFile(tmp, JSON.stringify({version: 2, pid: process.pid, startedUtc,
          updatedUtc: new Date(clock()).toISOString(), lastGithubUtc, lastPollUtc, state}));
        await rename(tmp, path);
      } finally { await rm(tmp, {force: true}); }
    },
    async error(code) {
      if (!['network_retry', 'local_health_failed', 'diagnostic_failed', 'fatal'].includes(code))
        throw new Error('Invalid error category');
      const row = JSON.stringify({at: new Date(clock()).toISOString(), code}) + '\n';
      try {
        if ((await stat(log)).size + Buffer.byteLength(row) > limit) {
          await rm(log + '.1', {force: true});
          await rename(log, log + '.1');
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await appendFile(log, row);
    }
  };
}

async function watch(token, stateDir, continuous) {
  if (process.platform !== 'win32' || !isAbsolute(stateDir) ||
      !/^github_pat_[A-Za-z0-9_]+$/.test(token)) throw new Error('Invalid local configuration');
  const root = 'https://api.github.com/repos/' + repository;
  const telemetry = continuous ? createListenerTelemetry(stateDir) : null;
  let serverOffset = null;
  let reference;
  const serverNow = () => {
    if (!reference || performance.now() - reference.monotonic > 60_000)
      throw new Error('GitHub time unavailable');
    return reference.utc + performance.now() - reference.monotonic;
  };
  const enabled = async () => {
    try { await access(join(stateDir, 'STOP')); }
    catch (error) { if (error.code === 'ENOENT') return true; throw error; }
    return false;
  };
  const api = async (path, comment) => {
    const before = Date.now();
    const response = await fetch(root + path, {
      method: comment === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(10000),
      ...(comment === undefined ? {} : { body: JSON.stringify({body: comment}) }),
    });
    if (!response.ok) throw new Error('GitHub API status ' + response.status);
    const serverDate = Date.parse(response.headers.get('date'));
    if (!Number.isFinite(serverDate)) throw new Error('GitHub time unavailable');
    reference = {utc: serverDate, monotonic: performance.now()};
    serverOffset = serverDate - (before + Date.now()) / 2;
    const data = await response.json();
    telemetry?.github();
    return data;
  };
  const requirePrivate = async () => {
    const repo = await api('');
    if (repo.id !== repositoryId || repo.full_name !== repository ||
        repo.owner?.id !== ownerId || repo.visibility !== 'private' ||
        repo.private !== true || !repo.has_issues || repo.archived) {
      throw new Error('Mailbox identity or privacy mismatch');
    }
  };
  await mkdir(stateDir, {recursive: true});
  await telemetry?.status('starting');
  let terminal = 'failed';
  try {
  // Initial network failures are retried too; STOP remains responsive.
  while (await enabled()) {
    try { await requirePrivate(); break; }
    catch (error) {
      if (!continuous || error.message === 'Mailbox identity or privacy mismatch') throw error;
      await telemetry.error('network_retry');
      await telemetry.status('retrying');
      for (let i = 0; i < 15 && await enabled(); i++) await delay(4000);
    }
  }
  if (!(await enabled())) { terminal = 'stopped'; return; }
  const started = serverNow();
  const deadline = performance.now() + 300000;
  const logged = new Set();
  console.log(continuous ? 'Inferit Chat diagnostics active.' : 'READY V2: one new ChatGPT request; expires in 5 minutes.');
  console.log('GitHub UTC:', new Date(started).toISOString(),
    'clock offset seconds:', serverOffset === null ? 'unavailable' : Math.round(serverOffset / 1000));
  const readyAfter = continuous ? performance.now() + 60_000 : 0;
  let nextRequest = 0;
  let nextHealth = 0;
  while ((continuous || performance.now() < deadline) && await enabled()) {
    if (continuous && performance.now() >= nextHealth) {
      nextHealth = performance.now() + 300_000;
      try { await recordHealth(stateDir); }
      catch { await telemetry?.error('local_health_failed'); console.error('Local health sample unavailable.'); }
    }
    if (performance.now() < nextRequest) {
      await delay(4000);
      continue;
    }
    try {
      await telemetry?.status('polling');
      await requirePrivate();
      const issues = await api('/issues?state=open&sort=created&direction=desc&per_page=30');
      telemetry?.poll();
      await telemetry?.status('waiting');
      if (continuous) {
        // A restart cannot bypass the one-minute diagnostic limit.
        if (performance.now() < readyAfter) {
          await delay(4000);
          continue;
        }
      }
      for (const candidate of issues) {
        if (!(await enabled())) { terminal = 'stopped'; return; }
        if (!candidateIssue(candidate) || (!continuous && candidate.title !== title && candidate.title !== healthTitle)) continue;
        const path = '/issues/' + candidate.number;
        const issue = await api(path);
        const reasons = rejectionReasons(issue, started, serverNow(), continuous);
        if (issue.id !== candidate.id) reasons.push('id_mismatch');
        if (issue.number !== candidate.number) reasons.push('number_mismatch');
        if (reasons.length) {
          const key = candidate.number + ':' + reasons.join(',');
          if (!logged.has(key)) {
            logged.add(key);
            console.log('SKIP Issue #' + candidate.number + ': ' + reasons.join(', '));
          }
          continue;
        }
        console.log('ACCEPT Issue #' + issue.number);
        // Exclusive directory is a persistent replay guard; one request per invocation.
        try { await mkdir(join(stateDir, 'issue-' + issue.number)); }
        catch (error) { if (error.code === 'EEXIST') {
          if (!logged.has('replay:' + issue.number)) {
            logged.add('replay:' + issue.number);
            console.log('SKIP Issue #' + issue.number + ': replay');
          }
          continue;
        } throw error; }
        const audit = status => appendFile(join(stateDir, 'audit.jsonl'),
          JSON.stringify({at: new Date(serverNow()).toISOString(), issue: issue.number, status}) + '\n');
        nextRequest = performance.now() + 60_000;
        logged.clear();
        await audit('started');
        await telemetry?.status('processing');
        let result;
        try {
          const operation = operations.get(issue.title);
          if (operation === 'audio_status') {
            const id = audioJobId(issue.body);
            result = {status: 'ok', ...(id ? audioJobStatus(stateDir, id) : await audioStatus(stateDir))};
          } else {
            const data = operation === 'readiness' || !continuous
              ? await runWindowsDiagnostic(operation, {processRemoteSigned: true})
              : await collect();
            const summary = operation === 'readiness' ? summarize(data)
              : !continuous ? summarizeHealth(data) : aggregate(operation, data);
            result = {status: 'ok', ...summary};
          }
        } catch {
          result = {status: 'diagnostic_failed'};
          await telemetry?.error('diagnostic_failed');
        }
        await requirePrivate();
        const current = await api(path);
        if (!(await enabled())) return;
        if (rejectionReasons(current, started, serverNow(), continuous).length ||
            current.id !== issue.id || current.number !== issue.number || current.title !== issue.title || current.body !== issue.body) {
          await audit('request_changed_or_expired'); throw new Error('Request changed or expired');
        }
        await api(path + '/comments', (issue.title === title ? resultPrefix : 'INFERIT_CHAT_' + operations.get(issue.title).toUpperCase() + '_RESULT_V1\n') + JSON.stringify({
          device: 'inferit', issue: issue.number, captured_utc: new Date(serverNow()).toISOString(), ...result,
        }));
        await audit(result.status);
        console.log('Diagnostic response posted to Issue #' + issue.number + ': ' + result.status);
        if (!continuous) return;
        await telemetry?.status('waiting');
        break;
      }
    } catch (error) {
      if (!continuous || error.message === 'Mailbox identity or privacy mismatch') throw error;
      await telemetry?.error('network_retry');
      await telemetry?.status('retrying');
      console.error('Mailbox temporarily unavailable; retry in 60 seconds.');
      nextRequest = performance.now() + 60_000;
    }
    if (logged.size > 200) logged.clear();
    await delay(4000);
  }
  if (!continuous && await enabled()) throw new Error('No eligible fresh request within 5 minutes');
  terminal = 'stopped';
  } catch (error) { await telemetry?.error('fatal'); throw error; }
  finally { await telemetry?.status(terminal); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !isAbsolute(process.env.LOCALAPPDATA))
      throw new Error('Run only on Inferit Windows');
    let token;
    const [mode] = process.argv.slice(2);
    if ((mode === '--stdin' || mode === '--watch-stdin') && !process.stdin.isTTY) {
      let raw = '';
      for await (const chunk of process.stdin) {
        raw += chunk.toString();
        if (raw.length > 1024) throw new Error('Invalid credential input');
      }
      token = raw.trim();
    } else {
      throw new Error('Use --stdin from a hidden local prompt');
    }
    await watch(token, join(process.env.LOCALAPPDATA, 'NikitinAgent', 'chat-readiness-state'), mode === '--watch-stdin');
  } catch (error) {
    // Only fixed or sanitized errors are printed; never print request/credential/collector output.
    console.error('Chat readiness failed:', /^GitHub API status [0-9]{3}$/.test(error.message) ? error.message :
      ['No eligible fresh request within 5 minutes','Request changed or expired','Mailbox identity or privacy mismatch'].includes(error.message) ? error.message : 'check local configuration and credential');
    process.exitCode = 1;
  }
}


