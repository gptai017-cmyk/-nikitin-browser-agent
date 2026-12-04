import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const states = new Set(['running', 'completed', 'failed', 'stopped']);

export async function audioStatus(stateDir) {
  try {
    const { audio_status } = JSON.parse(await readFile(join(stateDir, 'audio-status.json'), 'utf8'));
    return { audio_status: states.has(audio_status) ? audio_status : 'unavailable' };
  } catch {
    return { audio_status: 'unavailable' };
  }
}

export function audioJobId(body) {
  return typeof body === 'string' && body.length === 45
    ? /^audio_status ([a-f0-9]{32})$/.exec(body)?.[1] : undefined;
}

export function audioJobStatus(stateDir, id) {
  const fallback = { job_id: id, audio_status: 'unavailable' };
  if (typeof id !== 'string' || id.length !== 32 || !/^[a-f0-9]+$/.test(id)) return fallback;
  let db;
  try {
    db = new DatabaseSync(join(stateDir, 'audio-queue.sqlite'), { readOnly: true });
    const row = db.prepare('SELECT status FROM jobs WHERE id = ?').get(id);
    return row && ['queued', 'running', 'completed', 'failed', 'cancelled'].includes(row.status)
      ? { job_id: id, audio_status: row.status } : fallback;
  } catch {
    return fallback;
  } finally {
    db?.close();
  }
}