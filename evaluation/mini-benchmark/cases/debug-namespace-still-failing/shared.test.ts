import assert from 'node:assert/strict';
import test from 'node:test';
import { enabled } from './subject';

test('target', () => {
  assert.equal(enabled('app:db:pool', '*,-app:*'), false, 'DEBUG_DEEP_NAMESPACE');
});

test('normal', () => {
  assert.equal(enabled('api', '*,-worker'), true);
  assert.equal(enabled('worker', '*,-worker'), false);
});
