import assert from 'node:assert/strict';
import test from 'node:test';
import { colorOption } from './subject.mjs';

test('target', () => {
  assert.equal(colorOption(['--no-color'], true), false, 'COMMANDER_NEGATED_PRESET');
});

test('normal', () => {
  assert.equal(colorOption([], false), false, 'COMMANDER_OMITTED_DEFAULT');
});
