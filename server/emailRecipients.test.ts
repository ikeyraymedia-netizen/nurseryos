import assert from 'node:assert/strict';
import test from 'node:test';
import { blindCopyRecipients } from './email.ts';

test('quote carriers are hidden and the nursery stays the only visible recipient', () => {
  const routed = blindCopyRecipients('office@nursery.example', [
    'office@nursery.example',
    'one@broker.example',
    'two@broker.example',
    'one@broker.example'
  ]);
  assert.equal(routed.to, 'office@nursery.example');
  assert.deepEqual(routed.bcc, ['one@broker.example', 'two@broker.example']);
});
