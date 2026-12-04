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
