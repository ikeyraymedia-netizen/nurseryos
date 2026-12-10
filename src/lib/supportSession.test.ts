import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { shareIsLive } from './supportSession';

const future = new Date(Date.now() + 60_000);
const past = new Date(Date.now() - 60_000);

describe('shareIsLive', () => {
  it('is live only while active and unexpired', () => {
    assert.equal(shareIsLive({ active: true, expiresAt: future }), true);
    assert.equal(shareIsLive({ active: false, expiresAt: future }), false);
    assert.equal(shareIsLive({ active: true, expiresAt: past }), false);
    assert.equal(shareIsLive(null), false);
  });

  it('reads a Firestore timestamp seconds field', () => {
    assert.equal(
      shareIsLive({ active: true, expiresAt: { seconds: Math.floor(future.getTime() / 1000) } }),
      true
    );
  });
});
