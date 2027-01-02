import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTextbeeHealth } from '../server/admin/sms.ts';

test('TextBee health lookup does not attribute another device heartbeat', () => {
  const result = parseTextbeeHealth({ data: [
    { _id: 'device-a', enabled: true, lastHeartbeat: new Date().toISOString() },
  ] }, 'device-b');
  assert.equal(result, null);
});

test('TextBee health lookup matches the configured device ID', () => {
  const result = parseTextbeeHealth({ data: [
    { _id: 'device-a', enabled: true, lastHeartbeat: new Date(Date.now() - 60_000).toISOString() },
    { _id: 'device-b', enabled: true, lastHeartbeat: new Date().toISOString() },
  ] }, 'device-b');
  assert.equal(result?.online, true);
  assert.equal(result?.enabled, true);
});
