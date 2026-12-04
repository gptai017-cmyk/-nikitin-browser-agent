import test from 'node:test';
import assert from 'node:assert/strict';
import { eligible, rejectionReasons, summarizeHealth } from './diagnostics-chat-mailbox.mjs';
const date = '2026-12-01T20:08:57.000Z';
const now = Date.parse(date);
const issue = {number: 7, state: 'open', title: '[INFERIT CHAT READINESS V1]', body: 'readiness',
  locked: false, user: {id: 336834795}, author_association: 'OWNER', performed_via_github_app: {id: 1144995},
  comments: 0, created_at: date, updated_at: date};
test('only exact fresh owner/app requests for the fixed operations pass', () => {
  assert.ok(eligible(issue, now, now));
  const health = {...issue, title: '[INFERIT CHAT HEALTH V1]', body: 'health'};
  assert.ok(eligible(health, now, now));
  for (const change of [{body: 'health\n'}, {title: issue.title}, {comments: 1}, {performed_via_github_app: {id: 1}}])
    assert.equal(eligible({...health, ...change}, now, now), false);
  assert.equal(eligible(health, now, now + 60_001), false);
  assert.equal(eligible(health, now + 1001, now + 1001), false);
});
test('health emits just two nullable indicators', () => {
  assert.deepEqual(summarizeHealth({os: [{free_ram_gib: 1}], volumes: [{drive: 'C:', free_gib: 4}], gpu: ['private']}),
    {low_memory: false, low_disk_space: true});
  assert.deepEqual(summarizeHealth({os: [{}], volumes: []}), {low_memory: null, low_disk_space: null});
});

test('the permanent listener accepts only exact fresh diagnostic issues created after startup', () => {
  const check = changes => rejectionReasons({ ...issue, ...changes }, now - 1000, now, true);
  assert.deepEqual(check({}), []);
  for (const [label, body] of [['HEALTH', 'health'], ['STORAGE', 'storage'],
    ['SECURITY STATUS', 'security_status'], ['SOFTWARE STATUS', 'software_status']]) {
    const title = '[INFERIT CHAT ' + label + ' V1]';
    assert.deepEqual(check({ title, body }), []);
    assert.ok(check({ title, body: body + '\n' }).includes('candidate'));
  }
  assert.ok(check({ body: 'powershell' }).includes('candidate'));
  assert.ok(check({ user: { id: 1 } }).includes('owner'));
  assert.ok(check({ performed_via_github_app: { id: 1 } }).includes('app'));
  assert.ok(rejectionReasons(issue, now, now, true).includes('after_start'));
  assert.ok(rejectionReasons(issue, now - 1000, now + 120_001, true).includes('fresh'));
});

test('audio status requires an exact owner/app request in continuous mode', () => {
  const request = {...issue, title: '[INFERIT CHAT AUDIO STATUS V1]', body: 'audio_status'};
  assert.deepEqual(rejectionReasons(request, now - 1000, now, true), []);
  assert.equal(eligible(request, now - 1000, now), false);
  assert.ok(rejectionReasons({...request, body: 'audio_status input.wav'}, now - 1000, now, true).includes('candidate'));
  assert.ok(rejectionReasons({...request, performed_via_github_app: {id: 1}}, now - 1000, now, true).includes('app'));
});

test('audio job status accepts a fixed ID only in an authorized status issue', () => {
  const request = {...issue, title: '[INFERIT CHAT AUDIO STATUS V1]', body: 'audio_status ' + 'a'.repeat(32)};
  assert.deepEqual(rejectionReasons(request, now - 1000, now, true), []);
  for (const body of [request.body + '\n', 'audio_status ../input.wav', 'audio_start ' + 'a'.repeat(32)]) {
    assert.ok(rejectionReasons({...request, body}, now - 1000, now, true).includes('candidate'));
  }
  assert.ok(rejectionReasons({...request, performed_via_github_app: {id: 1}}, now - 1000, now, true).includes('app'));
});
