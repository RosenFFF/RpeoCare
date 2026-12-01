import assert from 'node:assert/strict';
import test from 'node:test';
import { limiter } from './subject.mjs';

test('target', async () => {
  const limit = limiter(1);
  const gate = Promise.withResolvers();
  const order = [];
  const first = limit.run(() => gate.promise);
  void limit.run(() => order.push('discarded'));
  limit.clearQueue();
  assert.equal(limit.activeCount, 1, 'PLIMIT_ACTIVE_COUNT');
  const next = limit.run(() => order.push('next'));
  await Promise.resolve();
  assert.deepEqual(order, []);
  gate.resolve();
  await Promise.all([first, next]);
  assert.deepEqual(order, ['next']);
});

test('normal', async () => {
  const limit = limiter(1);
  const order = [];
  await Promise.all([limit.run(() => order.push(1)), limit.run(() => order.push(2))]);
  assert.deepEqual(order, [1, 2]);
});
