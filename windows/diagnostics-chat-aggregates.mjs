import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const collector = fileURLToPath(new URL('./Get-ChatDiagnostics.ps1', import.meta.url));
const fields = Object.freeze({
  health: ['low_memory', 'high_cpu', 'unhealthy_disk'],
  storage: ['low_disk_space', 'unhealthy_disk'],
  security_status: ['defender_enabled', 'defender_realtime'],
  software_status: ['wsl_available', 'docker_installed'],
});

export function aggregate(operation, data) {
  return Object.fromEntries(fields[operation].map(key => [
    key, typeof data?.[key] === 'boolean' ? data[key] : null,
  ]));
}

export async function collect() {
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execute(executable, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', collector,
  ], { windowsHide: true, timeout: 25000, maxBuffer: 8192 });
  return JSON.parse(stdout);
}

export async function recordHealth(stateDir) {
  const data = await collect();
  const path = join(stateDir, 'health.jsonl');
  try {
    if ((await stat(path)).size >= 256 * 1024) await rename(path, path + '.1');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await appendFile(path, JSON.stringify({
    at: new Date().toISOString(),
    ...aggregate('health', data),
    ...aggregate('storage', data),
    ...aggregate('security_status', data),
  }) + '\n');
}

