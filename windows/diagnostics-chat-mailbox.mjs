// One-shot, explicitly started, read-only Inferit diagnostic via private GitHub Issues.
// This channel trusts GitHub's authenticated owner/app metadata, not a chat-specific signature.
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runWindowsDiagnostic } from './diagnostics-executor.mjs';

const repository = 'gptai017-cmyk/inferit-readiness-mailbox';
const repositoryId = 1479733203;
const ownerId = 336834795;
const appId = 1144995;
const title = '[INFERIT CHAT READINESS V1]';
const body = 'readiness';
const resultPrefix = 'INFERIT_CHAT_READINESS_RESULT_V1\n';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function eligible(issue, started, now) {
  const created = Date.parse(issue?.created_at);
  return Boolean(issue && Number.isSafeInteger(issue.number) && issue.number > 0 &&
    !issue.pull_request && issue.state === 'open' && !issue.locked &&
    issue.user?.id === ownerId && issue.author_association === 'OWNER' &&
    issue.performed_via_github_app?.id === appId &&
    issue.title === title && issue.body === body && issue.comments === 0 &&
    issue.created_at === issue.updated_at && Number.isFinite(created) &&
    created >= started - 1000 && created <= now + 5000 && now - created <= 60000);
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

async function watch(token, stateDir) {
  if (process.platform !== 'win32' || !isAbsolute(stateDir) ||
      !/^github_pat_[A-Za-z0-9_]+$/.test(token)) throw new Error('Invalid local configuration');
  const root = 'https://api.github.com/repos/' + repository;
  const api = async (path, comment) => {
    const response = await fetch(root + path, {
      method: comment === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(10000),
      ...(comment === undefined ? {} : { body: JSON.stringify({body: comment}) }),
    });
    if (!response.ok) throw new Error('GitHub API status ' + response.status);
    return response.json();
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
  await requirePrivate();
  const started = Date.now();
  const deadline = started + 300000;
  console.log('READY: one new ChatGPT readiness request; expires in 5 minutes.');
  while (Date.now() < deadline) {
    await requirePrivate();
    const issues = await api('/issues?state=open&sort=created&direction=desc&per_page=30');
    for (const candidate of issues) {
      if (!eligible(candidate, started, Date.now())) continue;
      const path = '/issues/' + candidate.number;
      const issue = await api(path);
      if (!eligible(issue, started, Date.now()) || issue.id !== candidate.id) continue;
      // Exclusive directory is a persistent replay guard; one request per invocation.
      try { await mkdir(join(stateDir, 'issue-' + issue.number)); }
      catch (error) { if (error.code === 'EEXIST') continue; throw error; }
      const audit = status => appendFile(join(stateDir, 'audit.jsonl'),
        JSON.stringify({at: new Date().toISOString(), issue: issue.number, status}) + '\n');
      await audit('started');
      let result;
      try {
        result = {status: 'ok', ...summarize(await runWindowsDiagnostic('readiness', {processRemoteSigned: true}))};
      } catch {
        result = {status: 'diagnostic_failed'};
      }
      await requirePrivate();
      const current = await api(path);
      if (!eligible(current, started, Date.now()) || current.id !== issue.id) {
        await audit('request_changed_or_expired'); throw new Error('Request changed or expired');
      }
      await api(path + '/comments', resultPrefix + JSON.stringify({
        device: 'inferit', issue: issue.number, captured_utc: new Date().toISOString(), ...result,
      }));
      await audit(result.status);
      console.log('Readiness response posted to Issue #' + issue.number + ': ' + result.status);
      return;
    }
    await delay(4000);
  }
  throw new Error('No eligible fresh request within 5 minutes');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !isAbsolute(process.env.LOCALAPPDATA))
      throw new Error('Run only on Inferit Windows');
    let token;
    const [mode, configPath] = process.argv.slice(2);
    if (mode === '--config' && configPath) {
      const config = JSON.parse(await readFile(configPath, 'utf8'));
      if (config.repository !== repository || config.repositoryId !== repositoryId ||
          config.ownerId !== ownerId || !isAbsolute(config.tokenPath)) throw new Error('Invalid config');
      token = (await readFile(config.tokenPath, 'utf8')).trim();
    } else if (mode === '--stdin' && !process.stdin.isTTY) {
      let raw = '';
      for await (const chunk of process.stdin) {
        raw += chunk.toString();
        if (raw.length > 1024) throw new Error('Invalid credential input');
      }
      token = raw.trim();
    } else {
      throw new Error('Use --config <existing private device config> or --stdin from hidden local prompt');
    }
    await watch(token, join(process.env.LOCALAPPDATA, 'NikitinAgent', 'chat-readiness-state'));
  } catch (error) {
    // Only fixed or sanitized errors are printed; never print request/credential/collector output.
    console.error('Chat readiness failed:', /^GitHub API status [0-9]{3}$/.test(error.message) ? error.message :
      ['No eligible fresh request within 5 minutes','Request changed or expired','Mailbox identity or privacy mismatch'].includes(error.message) ? error.message : 'check local configuration and credential');
    process.exitCode = 1;
  }
}
