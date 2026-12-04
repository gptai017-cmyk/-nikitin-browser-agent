import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const operations = Object.freeze(['readiness', 'health']);
export const maxRequestBytes = 4096;
export const lifetimeMs = 60_000;
export const identityPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fields = ['version', 'id', 'controller', 'device', 'operation', 'issuedAt', 'expiresAt', 'signature'];

export function validRequest(request) {
  return request !== null && typeof request === 'object' &&
    Object.keys(request).length === fields.length &&
    fields.every((field) => Object.hasOwn(request, field)) &&
    request.version === 1 &&
    typeof request.id === 'string' && requestIdPattern.test(request.id) &&
    typeof request.controller === 'string' && identityPattern.test(request.controller) &&
    typeof request.device === 'string' && identityPattern.test(request.device) &&
    typeof request.operation === 'string' && /^[a-z]{1,32}$/.test(request.operation) &&
    Number.isSafeInteger(request.issuedAt) && Number.isSafeInteger(request.expiresAt) &&
    typeof request.signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(request.signature);
}

export const audioJobIdPattern = /^[a-f0-9]{32}$/;

export function validAudioRun(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const { jobId, ...envelope } = request;
  return typeof jobId === 'string' && jobId.length === 32 && audioJobIdPattern.test(jobId) &&
    envelope.version === 2 && envelope.operation === 'audio_run' &&
    validRequest({ ...envelope, version: 1, operation: 'audiorun' }) &&
    envelope.id.length === 36 && envelope.controller.trim() === envelope.controller &&
    envelope.device.trim() === envelope.device && envelope.signature.length === 86;
}

export function signatureInput(request) {
  if (request.version === 2 && request.operation === 'audio_run') {
    return Buffer.from(JSON.stringify([
      'nikitin-windows-audio-run', ...fields.slice(0, -1).map((field) => request[field]), request.jobId,
    ]));
  }
  return Buffer.from(JSON.stringify([
    'nikitin-windows-diagnostics', ...fields.slice(0, -1).map((field) => request[field]),
  ]));
}

export async function readKey(path, type) {
  const pem = await readFile(path);
  const key = type === 'private' ? createPrivateKey(pem) : createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 key');
  return key;
}
